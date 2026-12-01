// Browser-safe: imported by the web app via "@adengine/core/animation".
import { z } from "zod";
import { LayerTarget } from "./variations.ts";

/*
 * An animation is a list of clips. Each clip applies one effect to one layer
 * over a time window. The agent writes clips from a natural-language
 * instruction; a deterministic compiler turns them into keyframe tracks and a
 * fixed runtime plays them. No animation code is generated per creative.
 *
 * Times are in milliseconds. Positions (x, y) are offsets in design pixels
 * from the layer's resting place; scale is a multiplier; rotate is degrees
 * added to the layer's own rotation; opacity multiplies the layer's opacity.
 */

export const EASINGS = ["linear", "ease", "ease-in", "ease-out", "ease-in-out", "back-out", "back-in", "bounce-out"] as const;
export const Easing = z.union([
  z.enum(EASINGS),
  z.string().regex(/^cubic-bezier\(\s*-?[0-9.]+\s*,\s*-?[0-9.]+\s*,\s*-?[0-9.]+\s*,\s*-?[0-9.]+\s*\)$/, "cubic-bezier(x1, y1, x2, y2)"),
]);
export type Easing = z.infer<typeof Easing>;

export const ANIMATED_PROPERTIES = ["opacity", "x", "y", "scale", "rotate"] as const;
export type AnimatedProperty = (typeof ANIMATED_PROPERTIES)[number];

const Direction = z.enum(["left", "right", "top", "bottom"]);

/** What a clip does. Presets cover common ad motion; "keyframes" covers anything else. */
export const Effect = z.discriminatedUnion("type", [
  z.object({ type: z.literal("fade_in") }),
  z.object({ type: z.literal("fade_out") }),
  z.object({
    type: z.literal("slide_in"),
    from: Direction,
    distance: z.number().positive().max(2000).optional().describe("px; default 40"),
    fade: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("slide_out"),
    to: Direction,
    distance: z.number().positive().max(2000).optional().describe("px; default 40"),
    fade: z.boolean().default(true),
  }),
  z.object({ type: z.literal("scale_in"), from: z.number().min(0).max(10).default(0.6), fade: z.boolean().default(true) }),
  z.object({ type: z.literal("scale_out"), to: z.number().min(0).max(10).default(0.6), fade: z.boolean().default(true) }),
  z.object({ type: z.literal("pop") }).describe("Grows in with a slight overshoot"),
  z.object({ type: z.literal("pulse"), amount: z.number().min(0.01).max(1).default(0.08) }).describe("Grows and shrinks back once, to draw attention"),
  z.object({ type: z.literal("rotate"), degrees: z.number().min(-3600).max(3600) }),
  z.object({
    type: z.literal("move"),
    from: z.object({ x: z.number().default(0), y: z.number().default(0) }).optional().describe("Offset to start from; default the resting place"),
    to: z.object({ x: z.number().default(0), y: z.number().default(0) }).describe("Offset to end at; {x:0,y:0} is the resting place"),
  }),
  z.object({
    type: z.literal("keyframes"),
    frames: z
      .array(
        z.object({
          at: z.number().min(0).max(1).describe("Position within the clip, 0 to 1"),
          opacity: z.number().min(0).max(1).optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          scale: z.number().min(0).max(20).optional(),
          rotate: z.number().optional(),
        }),
      )
      .min(2)
      .max(20),
  }),
]);
export type Effect = z.infer<typeof Effect>;
export const EFFECT_TYPES = ["fade_in", "fade_out", "slide_in", "slide_out", "scale_in", "scale_out", "pop", "pulse", "rotate", "move", "keyframes"] as const;

export const Clip = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "letters, digits, - and _ only").describe("Unique within the animation, so other clips can follow it"),
  target: LayerTarget,
  effect: Effect,
  /** Absolute start, or relative to another clip (start after it ends, plus gap). */
  start: z.number().min(0).max(30_000).optional(),
  after: z.object({ clip: z.string(), gap: z.number().min(-30_000).max(30_000).default(0) }).optional(),
  duration: z.number().min(1).max(30_000),
  easing: Easing.default("ease-out"),
});
export type Clip = z.infer<typeof Clip>;

export const AnimationSpec = z.object({
  schemaVersion: z.literal(1).default(1),
  clips: z.array(Clip).min(1).max(100),
  /** How many times the whole animation plays. IAB guidance for display ads is at most 3. */
  plays: z.number().int().min(1).max(10).default(1),
  /** Pause at the end of each play before the next, in ms. */
  holdBetweenPlays: z.number().min(0).max(30_000).default(0),
});
export type AnimationSpec = z.infer<typeof AnimationSpec>;

/**
 * Authoring input: a clip may name several targets with a stagger, which is
 * expanded into one clip per target ("id-1", "id-2", ...) before saving.
 */
export const ClipInput = Clip.omit({ target: true }).extend({
  target: LayerTarget.optional(),
  targets: z.array(LayerTarget).min(1).max(20).optional(),
  stagger: z.number().min(0).max(10_000).optional().describe("ms between successive targets"),
});
export const AnimationInput = AnimationSpec.extend({ clips: z.array(ClipInput).min(1).max(100) });
export type AnimationInput = z.infer<typeof AnimationInput>;

export const EFFECT_LABELS: Record<(typeof EFFECT_TYPES)[number], string> = {
  fade_in: "Fade in",
  fade_out: "Fade out",
  slide_in: "Slide in",
  slide_out: "Slide out",
  scale_in: "Scale in",
  scale_out: "Scale out",
  pop: "Pop",
  pulse: "Pulse",
  rotate: "Rotate",
  move: "Move",
  keyframes: "Custom keyframes",
};
