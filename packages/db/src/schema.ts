import {
  type AssetKind,
  type CampaignStatus,
  type DesignDocument,
  type DesignSource,
  type DirectionStatus,
  type ErrorBody,
  type FormatStatus,
  type JobStatus,
  type MessageKind,
  type MessageRole,
  type AnimationSpec,
  type BriefAnalysis,
  type ClarifyingQuestion,
  type CreativePlan,
  type PlanEstimate,
  type PlanStatus,
  type VariationStatus,
  newId,
} from "@adengine/core";
import { sql } from "drizzle-orm";
import { customType, index, integer, jsonb, pgTable, real, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/*
 * Hierarchy: Project → Campaign → Creative Direction → Variation → Format → Rendered Asset.
 * Design documents, animation specs and recipes belong to a project and are
 * referenced by the production hierarchy. Jobs are the async execution record.
 *
 * Layers are not a table: they live inside `design_documents.document` (one
 * atomic JSON tree) and are addressed by their stable layer id.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () => ts("updated_at").notNull().defaultNow().$onUpdate(() => new Date());

export const projects = pgTable("projects", {
  id: text("id").primaryKey().$defaultFn(() => newId("project")),
  name: text("name").notNull(),
  description: text("description"),
  archivedAt: ts("archived_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const campaigns = pgTable(
  "campaigns",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("campaign")),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    objective: text("objective"),
    status: text("status").$type<CampaignStatus>().notNull().default("draft"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("campaigns_project_idx").on(t.projectId)],
);

/** Append-only: the highest `version` per campaign is the current brief. */
export const briefs = pgTable(
  "briefs",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("brief")),
    campaignId: text("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    text: text("text").notNull(),
    /** Structured interpretation submitted by the agent. */
    analysis: jsonb("analysis").$type<BriefAnalysis>(),
    analyzedAt: ts("analyzed_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("briefs_campaign_version_idx").on(t.campaignId, t.version)],
);

export const designDocuments = pgTable(
  "design_documents",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("designDocument")),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    source: jsonb("source").$type<DesignSource>().notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    document: jsonb("document").$type<DesignDocument>().notNull(),
    /** The source tool's own render of the design, kept to check our rendering against. */
    referenceAssetKey: text("reference_asset_key"),
    /** What the importer did: counts, rasterised nodes, warnings. */
    importReport: jsonb("import_report").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("design_documents_project_idx").on(t.projectId)],
);

export const creativeDirections = pgTable(
  "creative_directions",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("creativeDirection")),
    campaignId: text("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    concept: text("concept"),
    messagingAngle: text("messaging_angle"),
    visualTreatment: text("visual_treatment"),
    status: text("status").$type<DirectionStatus>().notNull().default("proposed"),
    position: integer("position").notNull().default(0),
    /** The approved plan this direction came from, and what that plan asked of it. */
    planId: text("plan_id"),
    plannedVariations: integer("planned_variations"),
    varyElements: jsonb("vary_elements").$type<string[]>(),
    sourceDesignId: text("source_design_id"),
    sampleHeadlines: jsonb("sample_headlines").$type<string[]>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("creative_directions_campaign_idx").on(t.campaignId)],
);

/**
 * A variation never copies its source design. It stores `overrides`: patches
 * keyed by layer id that are applied on top of the source document at render
 * time. That keeps the original intact, makes "what changed" a direct read,
 * and lets one element be edited without regenerating the ad.
 */
export const variations = pgTable(
  "variations",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("variation")),
    campaignId: text("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
    directionId: text("direction_id").notNull().references(() => creativeDirections.id, { onDelete: "cascade" }),
    sourceDesignId: text("source_design_id").references(() => designDocuments.id, { onDelete: "restrict" }),
    animationSpecId: text("animation_spec_id"),
    name: text("name").notNull(),
    overrides: jsonb("overrides").$type<Record<string, Record<string, unknown>>>().notNull().default({}),
    /** Increments on every saved edit; edits must name the revision they started from. */
    revision: integer("revision").notNull().default(1),
    /** The variation this one was built from, if any (it inherits that variation's overrides). */
    parentVariationId: text("parent_variation_id"),
    /** The changes as the agent described them, and what they touched. */
    changes: jsonb("changes").$type<unknown[]>(),
    dimensions: jsonb("dimensions").$type<string[]>(),
    warnings: jsonb("warnings").$type<string[]>(),
    /** Which controlled dimensions were varied (headline, cta, image, ...) and why. */
    rationale: jsonb("rationale").$type<Record<string, unknown>>(),
    status: text("status").$type<VariationStatus>().notNull().default("draft"),
    position: integer("position").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("variations_direction_idx").on(t.directionId), index("variations_campaign_idx").on(t.campaignId)],
);

/** One size/format of a variation. Layout differences are overrides, like variations. */
export const variationFormats = pgTable(
  "variation_formats",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("variationFormat")),
    variationId: text("variation_id").notNull().references(() => variations.id, { onDelete: "cascade" }),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    label: text("label"),
    layoutOverrides: jsonb("layout_overrides").$type<Record<string, Record<string, unknown>>>().notNull().default({}),
    status: text("status").$type<FormatStatus>().notNull().default("pending"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("variation_formats_size_idx").on(t.variationId, t.width, t.height)],
);

/**
 * A reusable animation (see packages/core/src/animation.ts). Variations point
 * to one with animation_spec_id; editing it changes every variation using it.
 */
export const animationSpecs = pgTable("animation_specs", {
  id: text("id").primaryKey().$defaultFn(() => newId("animationSpec")),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  spec: jsonb("spec").$type<AnimationSpec>().notNull(),
  /** Increments on every change; updates must name the revision they started from. */
  revision: integer("revision").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const renderedAssets = pgTable(
  "rendered_assets",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("renderedAsset")),
    variationFormatId: text("variation_format_id").notNull().references(() => variationFormats.id, { onDelete: "cascade" }),
    jobId: text("job_id"),
    kind: text("kind").$type<AssetKind>().notNull(),
    storageKey: text("storage_key").notNull(),
    mimeType: text("mime_type").notNull(),
    bytes: integer("bytes").notNull(),
    validation: jsonb("validation").$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index("rendered_assets_format_idx").on(t.variationFormatId)],
);

/**
 * Source of truth for asynchronous work. The queue (pg-boss) only dispatches;
 * status, progress, outputs and errors are read from here.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("job")),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    parentJobId: text("parent_job_id"),
    type: text("type").notNull(),
    status: text("status").$type<JobStatus>().notNull().default("queued"),
    input: jsonb("input").$type<unknown>(),
    output: jsonb("output").$type<unknown>(),
    error: jsonb("error").$type<ErrorBody>(),
    progress: real("progress").notNull().default(0),
    progressMessage: text("progress_message"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(1),
    queueJobId: text("queue_job_id"),
    cancelRequestedAt: ts("cancel_requested_at"),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    updatedAt: updatedAt(),
  },
  (t) => [index("jobs_project_idx").on(t.projectId), index("jobs_status_idx").on(t.status)],
);

/** A saved production workflow. `(name, version)` rows form its version history. */
export const recipes = pgTable(
  "recipes",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("recipe")),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    version: integer("version").notNull().default(1),
    steps: jsonb("steps").$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index("recipes_project_idx").on(t.projectId)],
);

/**
 * The per-campaign thread between people and the connected agent. A user
 * message is "pending" until an agent acknowledges it; agent and system
 * entries have no delivery status.
 */
export const agentMessages = pgTable(
  "agent_messages",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("agentMessage")),
    campaignId: text("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
    role: text("role").$type<MessageRole>().notNull(),
    kind: text("kind").$type<MessageKind>().notNull().default("message"),
    text: text("text").notNull(),
    acknowledgedAt: ts("acknowledged_at"),
    /** kind "question": the question, its options, and the person's answer. */
    question: jsonb("question").$type<ClarifyingQuestion>(),
    answer: text("answer"),
    answeredAt: ts("answered_at"),
    /** kind "plan": the plan this entry announces. */
    planId: text("plan_id"),
    /** The variation an entry is about, e.g. the person asking the agent about one ad. */
    variationId: text("variation_id"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_messages_campaign_idx").on(t.campaignId, t.createdAt)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * Object storage kept in PostgreSQL. It lets the API and the worker share
 * assets without a shared disk and works on hosts with no writable filesystem.
 * Suited to design assets (KBs to a few MB); large rendered video should move
 * to an S3-compatible driver behind the same Storage interface.
 */
export const storedObjects = pgTable("stored_objects", {
  key: text("key").primaryKey(),
  data: bytea("data").notNull(),
  bytes: integer("bytes").notNull(),
  sha256: text("sha256").notNull(),
  contentType: text("content_type").notNull(),
  createdAt: createdAt(),
});

/**
 * A brand font uploaded to a project: one row per face (family + weight +
 * style). Designs refer to fonts by family name, so any design in the project
 * that names this family is drawn with it.
 */
export const projectFonts = pgTable(
  "project_fonts",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("font")),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    family: text("family").notNull(),
    weight: integer("weight").notNull(),
    style: text("style").$type<"normal" | "italic">().notNull(),
    format: text("format").$type<"truetype" | "opentype" | "woff" | "woff2">().notNull(),
    assetKey: text("asset_key").notNull(),
    bytes: integer("bytes").notNull(),
    fileName: text("file_name"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("project_fonts_face_idx").on(t.projectId, sql`lower(${t.family})`, t.weight, t.style)],
);

/**
 * A creative plan for a campaign. Each proposal is a new version; approving
 * one turns its directions into creative directions in the workspace.
 */
export const creativePlans = pgTable(
  "creative_plans",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("creativePlan")),
    campaignId: text("campaign_id").notNull().references(() => campaigns.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    status: text("status").$type<PlanStatus>().notNull().default("proposed"),
    plan: jsonb("plan").$type<CreativePlan>().notNull(),
    estimate: jsonb("estimate").$type<PlanEstimate>().notNull(),
    /** The brief version the plan was written against. */
    briefVersion: integer("brief_version"),
    feedback: text("feedback"),
    decidedBy: text("decided_by").$type<"user" | "agent">(),
    decisionNote: text("decision_note"),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("creative_plans_campaign_version_idx").on(t.campaignId, t.version)],
);

/** Images uploaded to a project, available to swap into variations. */
export const projectImages = pgTable(
  "project_images",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("image")),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    assetKey: text("asset_key").notNull(),
    contentType: text("content_type").notNull(),
    bytes: integer("bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    createdAt: createdAt(),
  },
  (t) => [index("project_images_project_idx").on(t.projectId)],
);

/** Every saved state of a variation's overrides: its version history. */
export const variationRevisions = pgTable(
  "variation_revisions",
  {
    id: text("id").primaryKey().$defaultFn(() => newId("revision")),
    variationId: text("variation_id").notNull().references(() => variations.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    overrides: jsonb("overrides").$type<Record<string, Record<string, unknown>>>().notNull(),
    editedBy: text("edited_by").$type<"user" | "agent">().notNull(),
    note: text("note"),
    dimensions: jsonb("dimensions").$type<string[]>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("variation_revisions_idx").on(t.variationId, t.revision)],
);
