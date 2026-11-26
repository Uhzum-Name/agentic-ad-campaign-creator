import { AppError } from "@adengine/core";
import { type Db, designDocuments, projectFonts, projectImages, projects } from "@adengine/db";
import type { PostgresStorage, Storage } from "@adengine/storage";
import { eq } from "drizzle-orm";

/*
 * Deleting things also deletes their stored files. Design files live under
 * designs/<designId>/, a project's uploads under projects/<projectId>/.
 */

export async function deleteProjectAndFiles({ db, storage }: { db: Db; storage: Storage }, projectId: string): Promise<{ filesDeleted: number }> {
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
  if (!project) throw AppError.notFound("Project", projectId);
  const designs = await db.select({ id: designDocuments.id }).from(designDocuments).where(eq(designDocuments.projectId, projectId));
  // Rows first (cascades to everything in the project); files after, so a failure never leaves rows pointing at missing files.
  await db.delete(projects).where(eq(projects.id, projectId));
  let filesDeleted = await storage.deletePrefix(`projects/${projectId}/`);
  for (const d of designs) filesDeleted += await storage.deletePrefix(`designs/${d.id}/`);
  return { filesDeleted };
}

export async function deleteDesignFiles(storage: Storage, designId: string): Promise<number> {
  return storage.deletePrefix(`designs/${designId}/`);
}

/**
 * Finds stored objects nothing refers to any more (left by deletions before
 * files were cleaned up with their owners) and, unless `dryRun`, deletes them.
 */
export async function pruneOrphanedFiles({ db, storage }: { db: Db; storage: PostgresStorage }, opts: { dryRun?: boolean } = {}): Promise<{ orphaned: string[]; deleted: number }> {
  const [keys, designs, images, fonts] = await Promise.all([
    storage.listKeys(),
    db.select({ id: designDocuments.id }).from(designDocuments),
    db.select({ key: projectImages.assetKey }).from(projectImages),
    db.select({ key: projectFonts.assetKey }).from(projectFonts),
  ]);
  const liveDesigns = new Set(designs.map((d) => d.id));
  const referenced = new Set([...images.map((i) => i.key), ...fonts.map((f) => f.key)]);
  const orphaned = keys.filter((k) => {
    const design = /^designs\/([^/]+)\//.exec(k)?.[1];
    if (design) return !liveDesigns.has(design);
    return !referenced.has(k);
  });
  if (!opts.dryRun) for (const k of orphaned) await storage.delete(k);
  return { orphaned, deleted: opts.dryRun ? 0 : orphaned.length };
}
