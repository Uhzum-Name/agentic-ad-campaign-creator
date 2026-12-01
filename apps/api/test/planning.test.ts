import { loadConfig } from "@adengine/core/config";
import { type DbHandle, connect, migrate } from "@adengine/db";
import { createEngineRegistry } from "@adengine/engine";
import { JobSystem } from "@adengine/jobs";
import { PostgresStorage } from "@adengine/storage";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";

/*
 * The planning flow as an external agent performs it: through the MCP
 * endpoint over real HTTP, with the person's side (answers, approval) done
 * through the REST API as the web app does it.
 */

const config = loadConfig();
let handle: DbHandle;
let app: FastifyInstance;
let jobs: JobSystem;
let agent: Client;
let baseUrl: string;

async function rest(method: string, url: string, body?: unknown) {
  const res = await app.inject({ method: method as "GET", url: `/v1${url}`, payload: body as object });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

/** Calls a tool and returns its parsed JSON result, or the error object if the tool failed. */
async function tool(name: string, args: Record<string, unknown> = {}) {
  const res = (await agent.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = res.content[0]!.text;
  // Input that fails the tool's schema is rejected by the SDK with a plain-text message.
  if (res.isError && !text.startsWith("{")) return { isError: true, message: text };
  const parsed = JSON.parse(text);
  return res.isError ? { isError: true, ...parsed } : parsed;
}

const plan = (overrides: Record<string, unknown> = {}) => ({
  objective: "Recruit veterans into Bank of America roles",
  audience: "US military veterans in transition, 25–45",
  messaging: ["Military skills are valued here", "10,000 new hires over five years"],
  directions: [
    { name: "Skills translate", concept: "Show how service skills map to banking roles", messagingAngle: "Your skills already fit", variationCount: 5, varyElements: ["headline", "cta"] },
    { name: "Family first", concept: "Stability for the family after service", messagingAngle: "A next chapter that strengthens everyone", variationCount: 3, varyElements: ["headline", "image"] },
  ],
  formats: [{ width: 300, height: 250 }, { width: 728, height: 90 }, { width: 970, height: 250 }],
  outputs: ["html5", "png"],
  workflow: ["Generate variations per direction", "Resize to all formats", "Export HTML5 and PNG"],
  ...overrides,
});

beforeAll(async () => {
  handle = connect(config.testDatabaseUrl!);
  await migrate(handle.db);
  await handle.db.execute(sql`truncate projects, jobs, recipes, stored_objects cascade`);
  const storage = new PostgresStorage(handle.db);
  jobs = new JobSystem({ db: handle.db, databaseUrl: config.testDatabaseUrl!, registry: createEngineRegistry({ db: handle.db, storage, figma: { token: undefined } }), mode: "inline" });
  app = buildApp({ db: handle.db, jobs, storage, config: {} });
  baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  agent = new Client({ name: "test-agent", version: "1.0.0" });
  await agent.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
});

afterAll(async () => {
  await agent?.close();
  await app?.close();
  await jobs?.stop();
  await handle?.close();
});

describe("MCP server", () => {
  it("describes itself and its tools", async () => {
    expect(agent.getInstructions()).toContain("get_campaign_context");
    const { tools } = await agent.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of [
      "list_projects", "create_project", "get_project", "update_project", "list_project_assets", "create_campaign", "get_campaign_context", "save_brief",
      "analyze_brief", "ask_clarifying_questions", "get_pending_input", "post_update", "generate_creative_plan", "approve_creative_plan",
      "import_figma_design", "add_sample_design", "inspect_design", "list_design_layers", "get_job_status", "cancel_job",
    ]) expect(names).toContain(expected);
    const planTool = tools.find((t) => t.name === "generate_creative_plan")!;
    expect(JSON.stringify(planTool.inputSchema)).toContain("varyElements");
    expect(tools.find((t) => t.name === "get_campaign_context")!.annotations?.readOnlyHint).toBe(true);
  });

  it("rejects GET with a JSON-RPC error", async () => {
    const res = await fetch(`${baseUrl}/mcp`);
    expect(res.status).toBe(405);
  });

  it("runs brief → analysis → questions → plan → revision → approval", async () => {
    // Set-up, as the agent.
    const project = await tool("create_project", { name: "BoA Workforce" });
    const design = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    const campaign = await tool("create_campaign", { projectId: project.id, name: "Veterans hiring" });
    await tool("save_brief", { campaignId: campaign.id, text: "Recruit veterans. Show that military skills matter at BoA." });

    let context = await tool("get_campaign_context", { campaignId: campaign.id });
    expect(context.brief).toMatchObject({ version: 1, analysis: null });
    expect(context.designs[0]).toMatchObject({ id: design.id, width: 300, height: 250 });
    expect(context.designs[0].roles.cta).toEqual(["cta"]);
    expect(context.designs[0].texts.map((t: { text: string }) => t.text)).toContain("Shop now");

    // Analysis, as structured data.
    const analysis = await tool("analyze_brief", {
      campaignId: campaign.id,
      analysis: { summary: "Recruit veterans by valuing their skills.", objective: "Applications from veterans", keyMessages: ["Your skills matter"], missingInformation: [{ topic: "Formats", why: "Determines layouts" }] },
    });
    expect(analysis.analysis).toMatchObject({ objective: "Applications from veterans", mandatories: [], constraints: [] });
    const badAnalysis = await tool("analyze_brief", { campaignId: campaign.id, analysis: { objective: "no summary" } });
    expect(badAnalysis).toMatchObject({ isError: true });
    expect(badAnalysis.message).toContain("summary");

    // Questions, answered by the person with one click.
    const asked = await tool("ask_clarifying_questions", {
      campaignId: campaign.id,
      questions: [
        { question: "Which sizes do you need?", options: ["Standard IAB set", "970×250 only"], allowOther: true, why: "Sets the layouts" },
        { question: "Is there a hiring page to link to?", options: ["Yes", "No"], allowOther: false },
      ],
    });
    expect(asked).toHaveLength(2);
    expect((await tool("get_pending_input", { campaignId: campaign.id })).length).toBe(0);
    expect((await rest("POST", `/messages/${asked[1].id}/answer`, { answer: "Maybe" })).status).toBe(400); // not an option
    await rest("POST", `/messages/${asked[0].id}/answer`, { answer: "Standard IAB set" });
    await rest("POST", `/messages/${asked[1].id}/answer`, { answer: "Yes" });
    await rest("POST", `/campaigns/${campaign.id}/messages`, { text: "Keep it respectful, no war imagery." });

    const peek = await tool("get_pending_input", { campaignId: campaign.id, markRead: false });
    expect(peek.map((p: { type: string }) => p.type)).toEqual(["answer", "answer", "message"]);
    const input = await tool("get_pending_input", { campaignId: campaign.id });
    expect(input[0]).toMatchObject({ type: "answer", question: "Which sizes do you need?", answer: "Standard IAB set" });
    expect(await tool("get_pending_input", { campaignId: campaign.id })).toEqual([]);

    // Plan v1, with validation on the way in.
    const invalid = await tool("generate_creative_plan", { campaignId: campaign.id, plan: plan({ directions: [] }) });
    expect(invalid).toMatchObject({ isError: true });
    expect(invalid.message).toContain("directions");
    const foreign = await tool("generate_creative_plan", {
      campaignId: campaign.id,
      plan: plan({ directions: [{ name: "X", concept: "c", messagingAngle: "m", variationCount: 1, varyElements: ["headline"], sourceDesignId: "dsn_elsewhere" }] }),
    });
    expect(foreign).toMatchObject({ isError: true, error: { code: "validation_error" } });

    const v1 = await tool("generate_creative_plan", { campaignId: campaign.id, plan: plan({ directions: plan().directions.map((d) => ({ ...d, sourceDesignId: design.id })) }) });
    expect(v1).toMatchObject({ version: 1, status: "proposed", briefVersion: 1, estimate: { directions: 2, variations: 8, sizes: 3, creatives: 24, files: 48 } });
    expect((await rest("GET", `/campaigns/${campaign.id}`)).body.data.status).toBe("planning");

    // The person requests changes; the agent sees it and revises.
    expect((await rest("POST", `/plans/${v1.id}/request-changes`, { feedback: "Add a direction about career growth." })).status).toBe(200);
    const decision = await tool("get_pending_input", { campaignId: campaign.id });
    expect(decision).toEqual([expect.objectContaining({ type: "plan_decision", planId: v1.id, text: "Requested changes to plan v1: Add a direction about career growth." })]);
    expect((await rest("POST", `/plans/${v1.id}/approve`, {})).status).toBe(409); // no longer approvable

    const v2 = await tool("generate_creative_plan", {
      campaignId: campaign.id,
      plan: plan({ directions: [...plan().directions, { name: "Room to grow", concept: "Career paths", messagingAngle: "Lead again", variationCount: 4, varyElements: ["headline", "layout"] }] }),
    });
    expect(v2).toMatchObject({ version: 2, estimate: { variations: 12 } });
    expect((await rest("GET", `/plans/${v1.id}`)).body.data.status).toBe("changes_requested");

    // A newer proposal supersedes an undecided one.
    const v3 = await tool("generate_creative_plan", { campaignId: campaign.id, plan: plan() });
    expect((await rest("GET", `/plans/${v2.id}`)).body.data.status).toBe("superseded");

    // The agent cannot approve without quoting an instruction.
    const noAuth = await rest("POST", `/plans/${v3.id}/approve`, { by: "agent" });
    expect(noAuth.status).toBe(400);

    // The person approves; directions appear.
    const approved = await rest("POST", `/plans/${v3.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body.data.directionIds).toHaveLength(2);
    context = await tool("get_campaign_context", { campaignId: campaign.id });
    expect(context.directions.map((d: { name: string; status: string; plannedVariations: number }) => [d.name, d.status, d.plannedVariations])).toEqual([
      ["Skills translate", "approved", 5],
      ["Family first", "approved", 3],
    ]);
    expect(context.latestPlan).toMatchObject({ version: 3, status: "approved", decidedBy: "user" });
    expect(context.pendingInput).toEqual([expect.objectContaining({ type: "plan_decision", text: "Approved plan v3." })]);

    // A later approved plan replaces earlier plan directions that have no variations.
    const v4 = await tool("generate_creative_plan", { campaignId: campaign.id, plan: plan({ directions: [plan().directions[0]] }) });
    await rest("POST", `/directions/${approved.body.data.directionIds[1]}/variations`, { name: "Kept" });
    const byAgent = await tool("approve_creative_plan", { planId: v4.id, instruction: "Go ahead and approve v4, thanks" });
    expect(byAgent.plan).toMatchObject({ status: "approved", decidedBy: "agent", decisionNote: "Go ahead and approve v4, thanks" });
    context = await tool("get_campaign_context", { campaignId: campaign.id });
    expect(context.directions.map((d: { name: string }) => d.name)).toEqual(["Family first", "Skills translate"]);
    expect(context.plans.map((p: { version: number; status: string }) => `${p.version}:${p.status}`)).toEqual(["4:approved", "3:superseded", "2:superseded", "1:changes_requested"]);

    // The thread tells the story in order.
    const thread = (await rest("GET", `/campaigns/${campaign.id}/messages`)).body.data.map((m: { role: string; kind: string }) => `${m.role}/${m.kind}`);
    expect(thread).toContain("agent/question");
    expect(thread.filter((k: string) => k === "agent/plan")).toHaveLength(4);
  });

  it("reports structured errors for unknown ids", async () => {
    expect(await tool("get_campaign_context", { campaignId: "cmp_missing" })).toMatchObject({ isError: true, error: { code: "not_found" } });
    expect(await tool("analyze_brief", { campaignId: "cmp_missing", analysis: { summary: "x" } })).toMatchObject({ isError: true, error: { code: "not_found" } });
    const project = await tool("create_project", { name: "No brief" });
    const campaign = await tool("create_campaign", { projectId: project.id, name: "C" });
    expect(await tool("analyze_brief", { campaignId: campaign.id, analysis: { summary: "x" } })).toMatchObject({ isError: true, error: { code: "conflict" } });
  });
});

describe("variations over MCP", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  async function approvedDirection() {
    const project = await tool("create_project", { name: "Variations" });
    const design = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    const campaign = await tool("create_campaign", { projectId: project.id, name: "Ridge 2" });
    const proposed = await tool("generate_creative_plan", {
      campaignId: campaign.id,
      plan: plan({ directions: [{ name: "Grip proof", concept: "Grip as proof", messagingAngle: "Wet rock is fine", sourceDesignId: design.id, variationCount: 4, varyElements: ["headline", "cta"] }] }),
    });
    const approved = await rest("POST", `/plans/${proposed.id}/approve`, {});
    return { project, design, campaign, directionId: approved.body.data.directionIds[0] as string };
  }

  it("generates distinct, editable variations within the plan's dimensions", async () => {
    const { campaign, directionId } = await approvedDirection();
    const context = await tool("get_campaign_context", { campaignId: campaign.id });
    const headline = context.designs[0].texts.find((t: { role?: string }) => t.role === "headline");
    expect(headline.approxMaxChars).toBeGreaterThan(10);
    expect(context.directions[0]).toMatchObject({ varyElements: ["headline", "cta"], sourceDesignId: context.designs[0].id });

    const result = await tool("generate_variations", {
      directionId,
      variations: [
        { name: "Wet rock", rationale: "Lead with the hardest surface", changes: [{ op: "set_text", target: { role: "headline" }, text: "Wet rock?\nNo problem." }] },
        { rationale: "Urgency in the CTA", changes: [{ op: "set_text", target: { role: "headline" }, text: "Hold the line." }, { op: "set_text", target: { role: "cta" }, text: "Get grip" }, { op: "set_fill", target: { role: "cta" }, fill: { type: "solid", color: "#ffd23f" } }] },
        { rationale: "Plain promise", changes: [{ op: "set_text", target: { role: "headline" }, text: "Grip that never quits on any trail, in any weather, all year round." }] },
      ],
    });
    expect(result.variations.map((v: { name: string }) => v.name)).toEqual(["Wet rock", "Grip proof 2", "Grip proof 3"]);
    expect(result.variations[1].dimensions.sort()).toEqual(["cta", "headline"]);
    expect(result.variations[2].warnings[0]).toMatch(/may overflow/);
    expect(result.sizes).toEqual([{ width: 300, height: 250 }, { width: 728, height: 90 }, { width: 970, height: 250 }]);

    const ws = (await rest("GET", `/campaigns/${campaign.id}/workspace`)).body.data;
    const cards = ws.directions[0].variations;
    expect(cards.map((v: { status: string; formats: unknown[] }) => [v.status, v.formats.length])).toEqual([["ready", 3], ["ready", 3], ["ready", 3]]);
    expect(cards[0].overrides).toEqual({ headline: { text: "Wet rock?\nNo problem." } });

    const listed = await tool("list_variations", { campaignId: campaign.id });
    expect(listed[0].texts.find((t: { role?: string }) => t.role === "headline").text).toBe("Wet rock?\nNo problem.");
    expect(listed[1].changes.map((c: { field: string; after: string }) => `${c.field}=${c.after}`)).toEqual(["Text=Hold the line.", "Colour=#ffd23f", "Text=Get grip"]);
    expect(listed[0].rationale).toEqual({ summary: "Lead with the hardest surface" });

    const compared = await tool("compare_variations", { variationIds: [listed[0].id, listed[1].id] });
    expect(compared.variations[1].differencesFromFirst.map((d: { field: string; before: string; after: string }) => `${d.field}: ${d.before} → ${d.after}`)).toEqual([
      "Text: Wet rock?\nNo problem. → Hold the line.",
      "Colour: #ff7a3d → #ffd23f",
      "Text: Shop now → Get grip",
    ]);

    // Building on a parent keeps the parent's changes.
    const child = await tool("generate_variations", { directionId, variations: [{ name: "Wet rock, new CTA", basedOnVariationId: listed[0].id, rationale: "Same headline, softer CTA", changes: [{ op: "set_text", target: { role: "cta" }, text: "See the sole" }] }] });
    const [detail] = await tool("list_variations", { campaignId: campaign.id, directionId }).then((all: { id: string }[]) => all.filter((v) => v.id === child.variations[0].id));
    expect(detail).toMatchObject({ parentVariationId: listed[0].id });
    expect(detail.texts.map((t: { text: string }) => t.text)).toEqual(expect.arrayContaining(["Wet rock?\nNo problem.", "See the sole"]));
  });

  it("refuses a batch with any invalid variation, saving nothing, and explains each problem", async () => {
    const { project, campaign, directionId } = await approvedDirection();
    const bad = await tool("generate_variations", {
      directionId,
      variations: [
        { rationale: "fine", changes: [{ op: "set_text", target: { role: "headline" }, text: "OK" }] },
        { rationale: "image swap", changes: [{ op: "replace_image", target: { role: "product" }, assetKey: "designs/dsn_x/shoe.svg" }] },
        { rationale: "no such role", changes: [{ op: "set_text", target: { role: "offer" }, text: "50% off" }] },
      ],
    });
    expect(bad).toMatchObject({ isError: true, error: { code: "validation_error", message: "2 of 3 variations could not be built; nothing was saved. Fix them and send the batch again." } });
    expect(bad.error.details[0]).toMatchObject({ variation: 2 });
    expect(bad.error.details[0].errors.join(" ")).toMatch(/plan does not vary \(headline, cta\)/);
    expect(bad.error.details[0].errors.join(" ")).toMatch(/Unknown image/);
    expect(bad.error.details[1]).toMatchObject({ variation: 3 });
    expect(await tool("list_variations", { campaignId: campaign.id })).toEqual([]);

    // With a project image and a recorded reason, the out-of-plan change is accepted.
    const image = await tool("upload_image", { projectId: project.id, name: "boot.png", base64: PNG });
    expect(image).toMatchObject({ width: 1, height: 1, contentType: "image/png" });
    const assets = await tool("list_project_assets", { projectId: project.id });
    expect(assets.images.map((i: { assetKey: string }) => i.assetKey)).toEqual([image.assetKey]);
    const ok = await tool("generate_variations", {
      directionId,
      variations: [{ rationale: "Show the boot", outOfPlanReason: "The person asked to try the boot image", changes: [{ op: "replace_image", target: { role: "product" }, assetKey: image.assetKey, fit: "contain" }] }],
    });
    expect(ok.variations[0].dimensions).toEqual(["image"]);
    const [v] = await tool("list_variations", { campaignId: campaign.id });
    expect(v.rationale).toMatchObject({ outOfPlanReason: "The person asked to try the boot image", outOfPlan: ["image"] });
    expect(v.changes).toEqual([expect.objectContaining({ field: "Image", before: "shoe.svg", after: "boot.png" })]);

    expect(await tool("upload_image", { projectId: project.id, base64: Buffer.from("not an image").toString("base64") })).toMatchObject({ isError: true, error: { code: "validation_error" } });
  });

  it("proposes extra directions for the person to approve", async () => {
    const { campaign, design } = await approvedDirection();
    const added = await tool("generate_creative_directions", {
      campaignId: campaign.id,
      directions: [{ name: "Night trail", concept: "Head-torch runs", messagingAngle: "Grip in the dark", sourceDesignId: design.id, plannedVariations: 3, varyElements: ["headline"] }],
    });
    expect(added[0]).toMatchObject({ name: "Night trail", status: "proposed", plannedVariations: 3 });
    // No plan behind it, so the variation takes the design's own size.
    const res = await tool("generate_variations", { directionId: added[0].id, variations: [{ rationale: "dark", changes: [{ op: "set_text", target: { role: "headline" }, text: "Own the night." }] }] });
    expect(res.sizes).toEqual([{ width: 300, height: 250 }]);
  });
});

describe("editing a variation", () => {
  it("saves edits as versions, guards against overwriting, and restores", async () => {
    const project = await tool("create_project", { name: "Editing" });
    const design = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    const campaign = await tool("create_campaign", { projectId: project.id, name: "C" });
    const [direction] = await tool("generate_creative_directions", { campaignId: campaign.id, directions: [{ name: "D", concept: "c", messagingAngle: "m", sourceDesignId: design.id }] });
    const gen = await tool("generate_variations", { directionId: direction.id, variations: [{ name: "Wet rock", rationale: "Lead with wet rock", changes: [{ op: "set_text", target: { role: "headline" }, text: "Wet rock?" }] }] });
    const id = gen.variations[0].id;

    let edit = (await rest("GET", `/variations/${id}/edit`)).body.data;
    expect(edit.variation).toMatchObject({ revision: 1, overrides: { headline: { text: "Wet rock?" } } });
    expect(edit.revisions).toEqual([expect.objectContaining({ revision: 1, editedBy: "agent", note: "Lead with wet rock" })]);
    expect(edit.design.id).toBe(design.id);

    // The person's editor saves its whole working state.
    const overrides = { headline: { text: "Wet rock? Sorted.", style: { color: "#ffd23f" } }, logo: { opacity: 0.6 }, $order: { $root: ["background", "logo", "subheadline", "product", "cta", "headline"] } };
    const saved = await rest("PUT", `/variations/${id}/overrides`, { overrides, baseRevision: 1, note: "Brighter headline" });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ revision: 2 });
    expect(saved.body.data.dimensions.sort()).toEqual(["headline", "layout", "visual_treatment"]);

    // A stale save is refused rather than overwriting.
    const stale = await rest("PUT", `/variations/${id}/overrides`, { overrides: {}, baseRevision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: "conflict", details: { currentRevision: 2 } });

    // Invalid edits are refused with reasons.
    const bad = await rest("PUT", `/variations/${id}/overrides`, { overrides: { headline: { assetKey: "x" }, ghost: { x: 1 } }, baseRevision: 2 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual(['"assetKey" cannot be changed on text layer headline', "No layer ghost in the design"]);
    const badType = await rest("PUT", `/variations/${id}/overrides`, { overrides: { headline: { opacity: 3 } }, baseRevision: 2 });
    expect(badType.status).toBe(400);
    const foreignImage = await rest("PUT", `/variations/${id}/overrides`, { overrides: { product: { assetKey: "designs/dsn_other/x.png" } }, baseRevision: 2 });
    expect(foreignImage.body.error.message).toMatch(/Unknown image/);

    // The agent learns of the person's edit.
    const pending = await tool("get_pending_input", { campaignId: campaign.id });
    expect(pending).toEqual([expect.objectContaining({ type: "edit", variationId: id, text: "Edited “Wet rock” (version 2): Brighter headline" })]);

    // The agent edits one element on request, on top of the current state.
    const notAllowed = await tool("edit_creative_element", { variationId: id, changes: [{ op: "set_text", target: { role: "offer" }, text: "x" }] });
    expect(notAllowed).toMatchObject({ isError: true, error: { code: "validation_error" } });
    const agentEdit = await tool("edit_creative_element", { variationId: id, baseRevision: 2, note: "Shorter CTA as asked", changes: [{ op: "set_text", target: { role: "cta" }, text: "Shop" }, { op: "reorder", target: { role: "headline" }, position: "back" }] });
    expect(agentEdit).toMatchObject({ revision: 3 });
    const stalеAgent = await tool("edit_creative_element", { variationId: id, baseRevision: 2, changes: [{ op: "set_text", target: { role: "cta" }, text: "Go" }] });
    expect(stalеAgent).toMatchObject({ isError: true, error: { code: "conflict" } });

    const view = await tool("get_variation", { variationId: id });
    expect(view).toMatchObject({ revision: 3, sourceDesign: { id: design.id, width: 300 } });
    expect(view.history.map((h: { revision: number; editedBy: string }) => `${h.revision}:${h.editedBy}`)).toEqual(["3:agent", "2:user", "1:agent"]);
    expect(view.texts.map((t: { text: string }) => t.text)).toEqual(expect.arrayContaining(["Wet rock? Sorted.", "Shop"]));
    expect(view.changes.map((c: { field: string }) => c.field)).toContain("Stacking order");

    // Restoring version 1 creates version 4 with version 1's state.
    const restored = await rest("POST", `/variations/${id}/revisions/1/restore`, { baseRevision: 3 });
    expect(restored.body.data).toMatchObject({ revision: 4, dimensions: ["headline"] });
    edit = (await rest("GET", `/variations/${id}/edit`)).body.data;
    expect(edit.variation.overrides).toEqual({ headline: { text: "Wet rock?" } });
    expect(edit.revisions[0]).toMatchObject({ revision: 4, note: "Restored version 1" });

    // The source design never changed.
    const source = (await rest("GET", `/designs/${design.id}/layers/headline`)).body.data;
    expect(source.layer.text).toBe("Grip every\ntrail.");

    // A question about one ad carries its id.
    const asked = await rest("POST", `/campaigns/${campaign.id}/messages`, { text: "Can this one be punchier?", variationId: id });
    expect(asked.body.data.variationId).toBe(id);
  });
});

describe("stored files follow their owners", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const assetStatus = async (key: string) => (await app.inject({ method: "GET", url: `/v1/assets/${key}` })).statusCode;

  it("deletes a design's files with the design, and a project's files with the project", async () => {
    const project = await tool("create_project", { name: "Cleanup" });
    const keep = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    const drop = await tool("add_sample_design", { projectId: project.id, fixture: "coffee-728x90" });
    const image = await tool("upload_image", { projectId: project.id, name: "a.png", base64: PNG });
    const keepKey = `designs/${keep.id}/shoe.svg`;
    const dropKey = `designs/${drop.id}/cup.svg`;
    expect(await assetStatus(dropKey)).toBe(200);

    expect((await rest("DELETE", `/designs/${drop.id}`)).status).toBe(204);
    expect(await assetStatus(dropKey)).toBe(404);
    expect(await assetStatus(keepKey)).toBe(200);

    expect((await rest("DELETE", `/projects/${project.id}`)).status).toBe(204);
    expect(await assetStatus(keepKey)).toBe(404);
    expect(await assetStatus(image.assetKey)).toBe(404);
  });

  it("refuses a directly supplied design that uses another project's images", async () => {
    const a = await tool("create_project", { name: "A" });
    const b = await tool("create_project", { name: "B" });
    const image = await tool("upload_image", { projectId: a.id, name: "a.png", base64: PNG });
    const document = { schemaVersion: 1, width: 10, height: 10, layers: [{ id: "i", type: "image", name: "i", x: 0, y: 0, width: 10, height: 10, assetKey: image.assetKey }] };
    const res = await rest("POST", `/projects/${b.id}/designs`, { name: "x", document });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/not in this project/);
    expect((await rest("POST", `/projects/${a.id}/designs`, { name: "x", document })).status).toBe(201);
  });

  it("finds and prunes orphaned files", async () => {
    const { pruneOrphanedFiles } = await import("@adengine/engine");
    const storage = new PostgresStorage(handle.db);
    await storage.put("designs/dsn_gone/old.png", Buffer.from("x"));
    await storage.put("projects/prj_gone/images/img_x.png", Buffer.from("x"));
    const dry = await pruneOrphanedFiles({ db: handle.db, storage }, { dryRun: true });
    expect(dry.orphaned).toEqual(expect.arrayContaining(["designs/dsn_gone/old.png", "projects/prj_gone/images/img_x.png"]));
    expect(await storage.exists("designs/dsn_gone/old.png")).toBe(true);
    const done = await pruneOrphanedFiles({ db: handle.db, storage });
    expect(done.deleted).toBe(dry.orphaned.length);
    expect(await storage.exists("designs/dsn_gone/old.png")).toBe(false);
    // Files still in use are untouched.
    const project = await tool("create_project", { name: "Live" });
    const d = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    expect((await pruneOrphanedFiles({ db: handle.db, storage }, { dryRun: true })).orphaned).not.toContain(`designs/${d.id}/shoe.svg`);
  });
});

describe("animation over MCP", () => {
  async function setup() {
    const project = await tool("create_project", { name: "Animation" });
    const shoe = await tool("add_sample_design", { projectId: project.id, fixture: "trail-shoe-300x250" });
    const coffee = await tool("add_sample_design", { projectId: project.id, fixture: "coffee-728x90" });
    const campaign = await tool("create_campaign", { projectId: project.id, name: "C" });
    const [d1, d2] = await tool("generate_creative_directions", { campaignId: campaign.id, directions: [
      { name: "Shoe", concept: "c", messagingAngle: "m", sourceDesignId: shoe.id },
      { name: "Coffee", concept: "c", messagingAngle: "m", sourceDesignId: coffee.id },
    ] });
    const a = await tool("generate_variations", { directionId: d1.id, variations: [{ name: "Shoe A", rationale: "r", changes: [{ op: "set_text", target: { role: "headline" }, text: "Grip." }] }, { name: "Shoe B", rationale: "r", changes: [{ op: "set_text", target: { role: "headline" }, text: "Hold." }] }] });
    const b = await tool("generate_variations", { directionId: d2.id, variations: [{ name: "Coffee A", rationale: "r", changes: [{ op: "set_text", target: { role: "headline" }, text: "Fresh." }] }] });
    return { project, campaign, shoe: a.variations.map((v: { id: string }) => v.id), coffee: b.variations[0].id as string };
  }

  // "Fade in the headline, move the product image upward, and bring in the CTA after the headline."
  const instruction = {
    clips: [
      { id: "headline", target: { role: "headline" }, effect: { type: "fade_in" }, start: 0, duration: 600 },
      { id: "product", target: { role: "product" }, effect: { type: "move", from: { x: 0, y: 30 }, to: { x: 0, y: 0 } }, start: 0, duration: 800, easing: "ease-in-out" },
      { id: "cta", target: { role: "cta" }, effect: { type: "slide_in", from: "bottom", distance: 20 }, after: { clip: "headline", gap: 100 }, duration: 400, easing: "back-out" },
    ],
  };

  it("animates several variations with one shared animation, reports per-variation timelines, and updates them together", async () => {
    const { project, campaign, shoe, coffee } = await setup();
    const res = await tool("animate_elements", { variationIds: [...shoe, coffee], name: "Intro", animation: instruction });
    expect(res.animationId).toMatch(/^anm_/);
    expect(res.results[0]).toMatchObject({ name: "Shoe A", warnings: [], totalDuration: 1100 });
    expect(res.results[0].timeline).toEqual([
      "0.00s–0.60s  Headline: Fade in (ease-out)",
      "0.00s–0.80s  Product: Move (ease-in-out)",
      "0.70s–1.10s  CTA: Slide in (back-out)",
      "Plays 1 time, 1.10s each; 1.10s in total.",
    ]);
    // The coffee ad has a product and a CTA too, so it animates the same way.
    expect(res.results[2]).toMatchObject({ name: "Coffee A", warnings: [] });

    const ws = (await rest("GET", `/campaigns/${campaign.id}/workspace`)).body.data;
    expect(Object.keys(ws.animations)).toEqual([res.animationId]);
    expect(ws.directions.flatMap((d: { variations: { animationSpecId: string }[] }) => d.variations.map((v) => v.animationSpecId))).toEqual([res.animationId, res.animationId, res.animationId]);

    // Changing the shared animation changes every variation using it.
    const before = await tool("get_animation", { animationId: res.animationId });
    const updated = await tool("update_animation", { animationId: res.animationId, baseRevision: before.revision, animation: { ...instruction, plays: 2, holdBetweenPlays: 1000 } });
    expect(updated.animation.revision).toBe(2);
    expect(updated.results).toHaveLength(3);
    expect(updated.results[0].timeline.at(-1)).toBe("Plays 2 times, 2.10s each; 4.20s in total.");
    const stale = await tool("update_animation", { animationId: res.animationId, baseRevision: 1, animation: instruction });
    expect(stale).toMatchObject({ isError: true, error: { code: "conflict" } });

    const preview = await tool("preview_creative", { variationId: shoe[1] });
    expect(preview).toMatchObject({ animation: { id: res.animationId, name: "Intro", revision: 2 }, totalDuration: 4200 });

    // Remove from one variation; the animation stays for the others.
    await tool("remove_animation", { variationIds: [shoe[1]] });
    expect(await tool("preview_creative", { variationId: shoe[1] })).toMatchObject({ animation: null });
    const listed = (await rest("GET", `/projects/${project.id}/animations`)).body.data;
    expect(listed).toEqual([expect.objectContaining({ id: res.animationId, usageCount: 2 })]);

    // Re-apply.
    const again = await tool("apply_animation", { animationId: res.animationId, variationIds: [shoe[1]] });
    expect(again.results[0].variationId).toBe(shoe[1]);
  });

  it("warns about elements a variation lacks, and rejects invalid animations", async () => {
    const { shoe, coffee } = await setup();
    const res = await tool("animate_elements", { variationIds: [shoe[0], coffee], animation: { clips: [{ id: "offer", target: { role: "offer" }, effect: { type: "pop" }, duration: 400 }, { id: "logo", target: { role: "logo" }, effect: { type: "fade_in" }, duration: 400 }] } });
    expect(res.results[0].warnings).toEqual(['Clip "offer" was skipped: this design has no layer with the role "offer".']);
    expect(res.results[1].warnings).toEqual([]); // the coffee ad has an offer

    const cycle = await tool("animate_elements", { variationIds: [shoe[0]], animation: { clips: [
      { id: "a", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100, after: { clip: "b" } },
      { id: "b", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100, after: { clip: "a" } },
    ] } });
    expect(cycle).toMatchObject({ isError: true, error: { code: "validation_error" } });
    const badEffect = await tool("animate_elements", { variationIds: [shoe[0]], animation: { clips: [{ id: "a", target: { role: "cta" }, effect: { type: "explode" }, duration: 100 }] } });
    expect(badEffect).toMatchObject({ isError: true });
    const other = await tool("create_project", { name: "Elsewhere" });
    const d = await tool("add_sample_design", { projectId: other.id, fixture: "trail-shoe-300x250" });
    const c = await tool("create_campaign", { projectId: other.id, name: "C" });
    const [dir] = await tool("generate_creative_directions", { campaignId: c.id, directions: [{ name: "D", concept: "c", messagingAngle: "m", sourceDesignId: d.id }] });
    const v = await tool("generate_variations", { directionId: dir.id, variations: [{ rationale: "r", changes: [{ op: "set_text", target: { role: "headline" }, text: "x" }] }] });
    const mixed = await tool("animate_elements", { variationIds: [shoe[0], v.variations[0].id], animation: instruction });
    expect(mixed).toMatchObject({ isError: true, error: { message: "All variations must be in the same project" } });
  });
});
