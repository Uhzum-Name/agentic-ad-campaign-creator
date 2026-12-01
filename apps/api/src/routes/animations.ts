import {
  animateVariations,
  applyAnimation,
  deleteAnimation,
  getAnimation,
  listAnimations,
  previewVariationAnimation,
  removeAnimation,
  updateAnimation,
} from "@adengine/engine";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type AppDeps, parse } from "../app.ts";

const By = z.object({ by: z.enum(["user", "agent"]).default("user") });
const Ids = z.object({ variationIds: z.array(z.string()).min(1).max(500) });
const Animate = Ids.extend({ name: z.string().max(200).optional(), animation: z.unknown() });
const Update = z.object({ animation: z.unknown(), name: z.string().max(200).optional(), baseRevision: z.number().int().min(1).optional() });

export function animationRoutes(app: FastifyInstance, { db }: AppDeps): void {
  app.get<{ Params: { id: string } }>("/projects/:id/animations", async (req) => ({ data: await listAnimations(db, req.params.id) }));

  app.get<{ Params: { id: string } }>("/animations/:id", async (req) => ({ data: await getAnimation(db, req.params.id) }));

  /** Create an animation from clips and apply it to variations. */
  app.post<{ Querystring: { by?: string } }>("/variations/animate", async (req, reply) => {
    const body = parse(Animate, req.body);
    const { by } = parse(By, req.query);
    return reply.status(201).send({ data: await animateVariations(db, { variationIds: body.variationIds, animation: body.animation, ...(body.name ? { name: body.name } : {}) }, by) });
  });

  app.put<{ Params: { id: string }; Querystring: { by?: string } }>("/animations/:id", async (req) => {
    const body = parse(Update, req.body);
    const { by } = parse(By, req.query);
    return { data: await updateAnimation(db, req.params.id, { animation: body.animation, ...(body.name ? { name: body.name } : {}), ...(body.baseRevision ? { baseRevision: body.baseRevision } : {}) }, by) };
  });

  app.post<{ Params: { id: string }; Querystring: { by?: string } }>("/animations/:id/apply", async (req) => {
    const { by } = parse(By, req.query);
    return { data: await applyAnimation(db, req.params.id, parse(Ids, req.body).variationIds, by) };
  });

  app.post("/variations/animation/remove", async (req) => ({ data: await removeAnimation(db, parse(Ids, req.body).variationIds) }));

  app.delete<{ Params: { id: string } }>("/animations/:id", async (req, reply) => {
    await deleteAnimation(db, req.params.id);
    return reply.status(204).send();
  });

  app.get<{ Params: { id: string } }>("/variations/:id/animation-preview", async (req) => ({ data: await previewVariationAnimation(db, req.params.id) }));
}
