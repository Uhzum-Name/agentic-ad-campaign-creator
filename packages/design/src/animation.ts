import { type AnimatedProperty, type AnimationInput, AnimationSpec, type Clip, EFFECT_LABELS, type Easing } from "@adengine/core/animation";
import type { DesignDocument, Layer } from "@adengine/core/design";
import { type LayerInfo, getLayer, listLayers } from "./inspect.ts";

/*
 * Compiling an animation: clips → resolved times → per-layer, per-property
 * keyframe tracks expressed as CSS values, ready for the browser's Web
 * Animations API. Pure and deterministic: the same spec and document always
 * give the same tracks.
 *
 * Each property is its own track (opacity, left, top, scale, rotate), so clips
 * on different properties of one layer never interfere, and each segment keeps
 * its own easing.
 */

const CSS_PROPERTY: Record<AnimatedProperty, "opacity" | "left" | "top" | "scale" | "rotate"> = {
  opacity: "opacity",
  x: "left",
  y: "top",
  scale: "scale",
  rotate: "rotate",
};

/** Easing names → CSS timing functions. */
export function cssEasing(e: Easing): string {
  switch (e) {
    case "back-out":
      return "cubic-bezier(0.34, 1.56, 0.64, 1)";
    case "back-in":
      return "cubic-bezier(0.36, 0, 0.66, -0.56)";
    case "bounce-out":
      return "linear(0, 0.063, 0.25, 0.563, 1 36.4%, 0.812, 0.75, 0.813, 1 72.7%, 0.953, 0.938, 0.953, 1 90.9%, 0.984, 1)";
    default:
      return e;
  }
}

export interface CompiledFrame {
  offset: number;
  value: string;
  easing: string;
}
export interface CompiledTrack {
  layerId: string;
  property: AnimatedProperty;
  css: "opacity" | "left" | "top" | "scale" | "rotate";
  frames: CompiledFrame[];
}
export interface ResolvedClip {
  id: string;
  layerId: string;
  layerName: string;
  effect: Clip["effect"]["type"];
  start: number;
  end: number;
  easing: Easing;
}
export interface CompiledAnimation {
  /** One play, including the hold before the next play. */
  duration: number;
  plays: number;
  /** duration × plays. */
  totalDuration: number;
  tracks: CompiledTrack[];
  clips: ResolvedClip[];
  warnings: string[];
}

/** Expands multi-target staggered clips and validates the result as a stored spec. */
export function expandAnimationInput(input: AnimationInput): { spec?: AnimationSpec; errors: string[] } {
  const errors: string[] = [];
  const clips: unknown[] = [];
  for (const c of input.clips) {
    const { targets, stagger, target, ...rest } = c;
    if (target && targets) errors.push(`Clip "${c.id}": give target or targets, not both.`);
    else if (!target && !targets) errors.push(`Clip "${c.id}": give a target.`);
    else if (targets) {
      targets.forEach((t, i) => {
        const id = `${c.id}-${i + 1}`;
        if (i === 0) clips.push({ ...rest, id, target: t });
        // Each later target starts `stagger` ms after the previous one starts.
        else clips.push({ ...rest, id, target: t, start: undefined, after: { clip: `${c.id}-${i}`, gap: (stagger ?? 0) - rest.duration } });
      });
    } else clips.push({ ...rest, target });
  }
  if (errors.length) return { errors };
  const parsed = AnimationSpec.safeParse({ ...input, clips });
  if (!parsed.success) return { errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  return { spec: parsed.data, errors: structuralErrors(parsed.data) };
}

/** Problems that make a spec unusable regardless of the design: duplicate ids, unknown or circular "after". */
export function structuralErrors(spec: AnimationSpec): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const c of spec.clips) {
    if (ids.has(c.id)) errors.push(`Two clips are called "${c.id}"; clip ids must be unique.`);
    ids.add(c.id);
    if (c.start !== undefined && c.after) errors.push(`Clip "${c.id}": give start or after, not both.`);
  }
  for (const c of spec.clips) if (c.after && !ids.has(c.after.clip)) errors.push(`Clip "${c.id}" follows "${c.after.clip}", which does not exist.`);
  if (errors.length === 0) {
    try {
      resolveTimes(spec);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return errors;
}

function resolveTimes(spec: AnimationSpec): Map<string, { start: number; end: number }> {
  const byId = new Map(spec.clips.map((c) => [c.id, c]));
  const done = new Map<string, { start: number; end: number }>();
  const visiting = new Set<string>();
  const visit = (id: string): { start: number; end: number } => {
    const hit = done.get(id);
    if (hit) return hit;
    if (visiting.has(id)) throw new Error(`Clips follow each other in a circle (${[...visiting, id].join(" → ")}).`);
    visiting.add(id);
    const c = byId.get(id)!;
    const start = Math.max(0, c.after ? visit(c.after.clip).end + c.after.gap : (c.start ?? 0));
    visiting.delete(id);
    const t = { start, end: start + c.duration };
    done.set(id, t);
    return t;
  };
  for (const c of spec.clips) visit(c.id);
  return done;
}

interface Segment {
  start: number;
  end: number;
  /** (fraction within the segment's clip window 0..1, value) pairs, at least two. */
  points: { at: number; value: number }[];
  easing: string;
  clipId: string;
}

const RESTING: Record<AnimatedProperty, number> = { opacity: 1, x: 0, y: 0, scale: 1, rotate: 0 };

/** The property values an effect animates through. `current` gives the value in effect before the clip. */
function effectPoints(effect: Clip["effect"], current: (p: AnimatedProperty) => number): Partial<Record<AnimatedProperty, { at: number; value: number }[]>> {
  const line = (a: number, b: number) => [
    { at: 0, value: a },
    { at: 1, value: b },
  ];
  const offset = (dir: "left" | "right" | "top" | "bottom", d: number): Partial<Record<"x" | "y", number>> =>
    dir === "left" ? { x: -d } : dir === "right" ? { x: d } : dir === "top" ? { y: -d } : { y: d };
  switch (effect.type) {
    case "fade_in":
      return { opacity: line(0, 1) };
    case "fade_out":
      return { opacity: line(1, 0) };
    case "slide_in": {
      const o = offset(effect.from, effect.distance ?? 40);
      return { ...(o.x !== undefined ? { x: line(o.x, 0) } : { y: line(o.y!, 0) }), ...(effect.fade ? { opacity: line(0, 1) } : {}) };
    }
    case "slide_out": {
      const o = offset(effect.to, effect.distance ?? 40);
      return { ...(o.x !== undefined ? { x: line(0, o.x) } : { y: line(0, o.y!) }), ...(effect.fade ? { opacity: line(1, 0) } : {}) };
    }
    case "scale_in":
      return { scale: line(effect.from, 1), ...(effect.fade ? { opacity: line(0, 1) } : {}) };
    case "scale_out":
      return { scale: line(1, effect.to), ...(effect.fade ? { opacity: line(1, 0) } : {}) };
    case "pop":
      return {
        scale: [
          { at: 0, value: 0 },
          { at: 0.7, value: 1.1 },
          { at: 1, value: 1 },
        ],
        opacity: [
          { at: 0, value: 0 },
          { at: 0.3, value: 1 },
          { at: 1, value: 1 },
        ],
      };
    case "pulse":
      return {
        scale: [
          { at: 0, value: 1 },
          { at: 0.5, value: 1 + effect.amount },
          { at: 1, value: 1 },
        ],
      };
    case "rotate": {
      const from = current("rotate");
      return { rotate: line(from, from + effect.degrees) };
    }
    case "move": {
      const from = effect.from ?? { x: current("x"), y: current("y") };
      return { x: line(from.x, effect.to.x), y: line(from.y, effect.to.y) };
    }
    case "keyframes": {
      const out: Partial<Record<AnimatedProperty, { at: number; value: number }[]>> = {};
      for (const prop of ["opacity", "x", "y", "scale", "rotate"] as const) {
        const pts = effect.frames.filter((f) => f[prop] !== undefined).map((f) => ({ at: f.at, value: f[prop]! }));
        if (pts.length === 1) pts.push({ ...pts[0]! });
        if (pts.length) out[prop] = pts.sort((a, b) => a.at - b.at);
      }
      return out;
    }
  }
}

function resolveTarget(target: Clip["target"], layers: LayerInfo[]): LayerInfo | string {
  if ("layerId" in target) return layers.find((l) => l.id === target.layerId) ?? `no layer "${target.layerId}"`;
  const found = layers.filter((l) => l.role === target.role);
  if (found.length === 1) return found[0]!;
  return found.length === 0 ? `no layer with the role "${target.role}"` : `several layers with the role "${target.role}"`;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

function cssValue(prop: AnimatedProperty, v: number, layer: Layer): string {
  switch (prop) {
    case "opacity":
      return String(round(Math.max(0, Math.min(1, v)) * layer.opacity));
    case "x":
      return `${round(layer.x + v)}px`;
    case "y":
      return `${round(layer.y + v)}px`;
    case "scale":
      return String(round(Math.max(0, v)));
    case "rotate":
      return `${round(v)}deg`;
  }
}

/**
 * Compiles a spec against a design (a variation's applied document). Clips
 * whose target is not in this design are skipped with a warning, so one
 * animation can be shared by designs that do not all have every element.
 */
export function compileAnimation(doc: DesignDocument, spec: AnimationSpec): CompiledAnimation {
  const warnings: string[] = [];
  const times = resolveTimes(spec);
  const layers = listLayers(doc);
  const segments = new Map<string, Segment[]>(); // `${layerId}|${prop}`
  const resolved: ResolvedClip[] = [];

  // Process clips in time order so "current value" lookups see earlier clips.
  const ordered = [...spec.clips].sort((a, b) => times.get(a.id)!.start - times.get(b.id)!.start);
  for (const clip of ordered) {
    const t = times.get(clip.id)!;
    const target = resolveTarget(clip.target, layers);
    if (typeof target === "string") {
      warnings.push(`Clip "${clip.id}" was skipped: this design has ${target}.`);
      continue;
    }
    const current = (p: AnimatedProperty) => {
      const prior = (segments.get(`${target.id}|${p}`) ?? []).filter((s) => s.start <= t.start);
      return prior.length ? prior.at(-1)!.points.at(-1)!.value : RESTING[p];
    };
    const points = effectPoints(clip.effect, current);
    for (const [prop, pts] of Object.entries(points) as [AnimatedProperty, { at: number; value: number }[]][]) {
      const key = `${target.id}|${prop}`;
      const list = segments.get(key) ?? [];
      const clash = list.find((s) => t.start < s.end && s.start < t.end);
      if (clash) warnings.push(`Clips "${clash.clipId}" and "${clip.id}" both animate ${prop} of "${target.name}" at the same time; "${clip.id}" takes over when it starts.`);
      list.push({ start: t.start, end: t.end, points: pts, easing: cssEasing(clip.easing), clipId: clip.id });
      segments.set(key, list);
    }
    resolved.push({ id: clip.id, layerId: target.id, layerName: target.name, effect: clip.effect.type, start: t.start, end: t.end, easing: clip.easing });
  }

  const content = Math.max(0, ...[...times.values()].map((t) => t.end));
  const duration = content + (spec.plays > 1 ? spec.holdBetweenPlays : 0);
  const tracks: CompiledTrack[] = [];
  if (duration > 0) {
    for (const [key, list] of segments) {
      const [layerId, prop] = key.split("|") as [string, AnimatedProperty];
      const layer = getLayer(doc, layerId)!;
      list.sort((a, b) => a.start - b.start);
      // A later clip cuts an earlier one short on the same property.
      for (let i = 0; i < list.length - 1; i++) if (list[i]!.end > list[i + 1]!.start) list[i]!.end = list[i + 1]!.start;
      const frames: { t: number; v: number; easing: string }[] = [];
      for (const seg of list) {
        const span = seg.end - seg.start;
        const clipSpan = span; // points are positioned within the (possibly shortened) window
        for (let i = 0; i < seg.points.length; i++) {
          const p = seg.points[i]!;
          frames.push({ t: seg.start + p.at * clipSpan, v: p.value, easing: i === seg.points.length - 1 ? "linear" : seg.easing });
        }
      }
      // Hold the first value from time 0 and the last value to the end.
      if (frames[0]!.t > 0) frames.unshift({ t: 0, v: frames[0]!.v, easing: "linear" });
      if (frames.at(-1)!.t < duration) frames.push({ t: duration, v: frames.at(-1)!.v, easing: "linear" });
      tracks.push({
        layerId,
        property: prop,
        css: CSS_PROPERTY[prop],
        frames: frames.map((f) => ({ offset: round(f.t / duration), value: cssValue(prop, f.v, layer), easing: f.easing })),
      });
    }
  }

  const total = duration * spec.plays;
  if (total > 30_000) warnings.push(`The animation runs ${round(total / 1000)} s in total; display ad guidelines (IAB) allow at most 30 s.`);
  if (spec.plays > 3) warnings.push(`It plays ${spec.plays} times; display ad guidelines (IAB) allow at most 3.`);
  return { duration, plays: spec.plays, totalDuration: total, tracks, clips: resolved.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)), warnings };
}

/** A readable timeline, for agents (which cannot watch the preview) and for people. */
export function describeAnimation(compiled: CompiledAnimation): string[] {
  const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  const lines = compiled.clips.map((c) => `${s(c.start)}–${s(c.end)}  ${c.layerName}: ${EFFECT_LABELS[c.effect]} (${c.easing})`);
  lines.push(`Plays ${compiled.plays} time${compiled.plays === 1 ? "" : "s"}, ${s(compiled.duration)} each; ${s(compiled.totalDuration)} in total.`);
  return lines;
}

// ---------------------------------------------------------------- runtime

export interface AnimationPlayer {
  play(): void;
  pause(): void;
  /** Jumps to a moment, in ms from the start of the first play. */
  seek(ms: number): void;
  readonly time: number;
  readonly totalDuration: number;
  destroy(): void;
}

/**
 * Plays a compiled animation on an element produced by `renderDocument`.
 * Self-contained (no imports, no closures over module state) so the same
 * function can be embedded in exported HTML5 ads. Starts paused at the end,
 * which is the ad's resting state.
 */
export function createAnimationPlayer(root: Element, compiled: { duration: number; plays: number; totalDuration: number; tracks: { layerId: string; css: string; frames: { offset: number; value: string; easing: string }[] }[] }): AnimationPlayer {
  const animations: Animation[] = [];
  for (const track of compiled.tracks) {
    const el = root.querySelector(`[data-layer-id="${CSS.escape(track.layerId)}"]`) as HTMLElement | null;
    if (!el) continue;
    if (track.css === "scale" || track.css === "rotate") el.style.transformOrigin = "50% 50%";
    const keyframes = track.frames.map((f) => ({ offset: f.offset, [track.css]: f.value, easing: f.easing }));
    const a = el.animate(keyframes as Keyframe[], { duration: compiled.duration, iterations: compiled.plays, fill: "both" });
    a.pause();
    animations.push(a);
  }
  let time = compiled.totalDuration;
  const seek = (ms: number) => {
    time = Math.max(0, Math.min(compiled.totalDuration, ms));
    for (const a of animations) a.currentTime = time;
  };
  seek(compiled.totalDuration);
  return {
    play() {
      if (time >= compiled.totalDuration) seek(0);
      for (const a of animations) a.play();
    },
    pause() {
      for (const a of animations) a.pause();
      time = Number(animations[0]?.currentTime ?? time);
    },
    seek,
    get time() {
      const t = animations[0]?.currentTime;
      return t === null || t === undefined ? time : Math.min(compiled.totalDuration, Number(t));
    },
    totalDuration: compiled.totalDuration,
    destroy() {
      for (const a of animations) a.cancel();
    },
  };
}
