import { AnimationInput, AppError } from "@adengine/core";
import { type Db, agentMessages, animationSpecs, campaigns, designDocuments, variations } from "@adengine/db";
import { applyOverrides, compileAnimation, describeAnimation, expandAnimationInput } from "@adengine/design";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

/*
 * Animations: stored per project, assigned to variations. The agent writes
 * the clips; this module validates them, stores them, and reports how they
 * compile against each variation it is applied to.
 */

export type AnimationRow = typeof animationSpecs.$inferSelect;

function parseInput(input: unknown) {
  const parsed = AnimationInput.safeParse(input);
  if (!parsed.success) {
    throw new AppError("validation_error", "The animation is not valid", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const { spec, errors } = expandAnimationInput(parsed.data);
  if (!spec || errors.length) throw new AppError("validation_error", "The animation is not valid", errors);
  return spec;
}

export async function getAnimation(db: Db, id: string): Promise<AnimationRow> {
  const [row] = await db.select().from(animationSpecs).where(eq(animationSpecs.id, id));
  if (!row) throw AppError.notFound("Animation", id);
  return row;
}

export async function listAnimations(db: Db, projectId: string) {
  const rows = await db.select().from(animationSpecs).where(eq(animationSpecs.projectId, projectId)).orderBy(asc(animationSpecs.createdAt));
  const usage = rows.length
    ? await db
        .select({ id: variations.animationSpecId, n: sql<number>`count(*)::int` })
        .from(variations)
        .where(inArray(variations.animationSpecId, rows.map((r) => r.id)))
        .groupBy(variations.animationSpecId)
    : [];
  return rows.map((r) => ({ ...r, usageCount: usage.find((u) => u.id === r.id)?.n ?? 0 }));
}

/** Variations with their applied documents, all checked to be in one project. */
async function loadVariations(db: Db, variationIds: string[]) {
  const ids = [...new Set(variationIds)];
  if (ids.length === 0) throw new AppError("validation_error", "Give at least one variation");
  const rows = await db
    .select({ variation: variations, design: designDocuments, projectId: campaigns.projectId })
    .from(variations)
    .innerJoin(campaigns, eq(campaigns.id, variations.campaignId))
    .leftJoin(designDocuments, eq(designDocuments.id, variations.sourceDesignId))
    .where(inArray(variations.id, ids));
  const missing = ids.filter((id) => !rows.some((r) => r.variation.id === id));
  if (missing.length) throw AppError.notFound("Variation", missing.join(", "));
  return ids.map((id) => rows.find((r) => r.variation.id === id)!);
}

type Loaded = Awaited<ReturnType<typeof loadVariations>>[number];

/** How an animation plays on one variation: the timeline in words, and anything skipped. */
function preview(row: Loaded, spec: AnimationRow["spec"]) {
  if (!row.design) return { variationId: row.variation.id, name: row.variation.name, timeline: [], warnings: ["This variation has no source design, so nothing can be animated."] };
  const compiled = compileAnimation(applyOverrides(row.design.document, row.variation.overrides), spec);
  return { variationId: row.variation.id, name: row.variation.name, timeline: describeAnimation(compiled), warnings: compiled.warnings, totalDuration: compiled.totalDuration };
}

async function note(db: Db, campaignIds: string[], text: string, by: "agent" | "user") {
  for (const campaignId of new Set(campaignIds)) await db.insert(agentMessages).values({ campaignId, role: by, kind: "activity", text });
}

/** Assigns an existing animation to variations (replacing any they had). */
export async function applyAnimation(db: Db, animationId: string, variationIds: string[], by: "agent" | "user" = "agent") {
  const animation = await getAnimation(db, animationId);
  const rows = await loadVariations(db, variationIds);
  const foreign = rows.filter((r) => r.projectId !== animation.projectId);
  if (foreign.length) throw new AppError("validation_error", `These variations are in a different project from the animation: ${foreign.map((r) => r.variation.id).join(", ")}`);
  await db.update(variations).set({ animationSpecId: animationId, updatedAt: new Date() }).where(inArray(variations.id, rows.map((r) => r.variation.id)));
  await note(db, rows.map((r) => r.variation.campaignId), `Animated ${rows.length} variation${rows.length === 1 ? "" : "s"} with “${animation.name}”`, by);
  return { animationId, results: rows.map((r) => preview(r, animation.spec)) };
}

/** Creates an animation from clips and applies it to the given variations. */
export async function animateVariations(db: Db, input: { variationIds: string[]; name?: string; animation: unknown }, by: "agent" | "user" = "agent") {
  const spec = parseInput(input.animation);
  const rows = await loadVariations(db, input.variationIds);
  const projects = new Set(rows.map((r) => r.projectId));
  if (projects.size > 1) throw new AppError("validation_error", "All variations must be in the same project");
  const [created] = await db
    .insert(animationSpecs)
    .values({ projectId: rows[0]!.projectId, name: input.name?.trim() || `Animation for ${rows[0]!.variation.name}`, spec })
    .returning();
  return applyAnimation(db, created!.id, input.variationIds, by);
}

/**
 * Replaces an animation's clips. Every variation using it changes; the result
 * lists how it now plays on each. `baseRevision` guards against overwriting
 * someone else's change.
 */
export async function updateAnimation(db: Db, id: string, input: { animation: unknown; name?: string; baseRevision?: number }, by: "agent" | "user" = "agent") {
  const current = await getAnimation(db, id);
  const spec = parseInput(input.animation);
  const base = input.baseRevision ?? current.revision;
  const [row] = await db
    .update(animationSpecs)
    .set({ spec, revision: base + 1, ...(input.name?.trim() ? { name: input.name.trim() } : {}), updatedAt: new Date() })
    .where(and(eq(animationSpecs.id, id), eq(animationSpecs.revision, base)))
    .returning();
  if (!row) {
    const now = await getAnimation(db, id);
    throw new AppError("conflict", `“${now.name}” was changed since version ${base} (it is now version ${now.revision}). Reload it and make the change again.`, { currentRevision: now.revision });
  }
  const users = await db.select({ id: variations.id }).from(variations).where(eq(variations.animationSpecId, id));
  const rows = users.length ? await loadVariations(db, users.map((u) => u.id)) : [];
  if (rows.length) await note(db, rows.map((r) => r.variation.campaignId), `Updated animation “${row.name}” (${rows.length} variation${rows.length === 1 ? "" : "s"})`, by);
  return { animation: row, results: rows.map((r) => preview(r, row.spec)) };
}

export async function removeAnimation(db: Db, variationIds: string[]) {
  const rows = await loadVariations(db, variationIds);
  await db.update(variations).set({ animationSpecId: null, updatedAt: new Date() }).where(inArray(variations.id, rows.map((r) => r.variation.id)));
  return { removed: rows.length };
}

/** Deletes an animation after unassigning it from every variation. */
export async function deleteAnimation(db: Db, id: string) {
  await getAnimation(db, id);
  await db.update(variations).set({ animationSpecId: null }).where(eq(variations.animationSpecId, id));
  await db.delete(animationSpecs).where(eq(animationSpecs.id, id));
}

/** How a variation's animation plays, in words: what an agent uses in place of watching it. */
export async function previewVariationAnimation(db: Db, variationId: string) {
  const [row] = await loadVariations(db, [variationId]);
  if (!row!.variation.animationSpecId) return { variationId, animation: null, timeline: [], warnings: [], note: "This variation is not animated; it is a static ad." };
  const animation = await getAnimation(db, row!.variation.animationSpecId);
  return { animation: { id: animation.id, name: animation.name, revision: animation.revision }, ...preview(row!, animation.spec) };
}
