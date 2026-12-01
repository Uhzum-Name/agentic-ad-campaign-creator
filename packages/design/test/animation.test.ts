import { AnimationInput, DesignDocument } from "@adengine/core";
import { describe, expect, it } from "vitest";
import { FIXTURES } from "../../engine/src/fixtures.ts";
import { compileAnimation, describeAnimation, expandAnimationInput } from "../src/index.ts";

const doc = DesignDocument.parse(FIXTURES.find((f) => f.name === "trail-shoe-300x250")!.document);
const spec = (input: unknown) => {
  const r = expandAnimationInput(AnimationInput.parse(input));
  if (!r.spec || r.errors.length) throw new Error(r.errors.join("; "));
  return r.spec;
};

describe("expandAnimationInput", () => {
  it("expands staggered multi-target clips into sequenced clips", () => {
    const s = spec({ clips: [{ id: "in", targets: [{ role: "headline" }, { role: "subheadline" }, { role: "cta" }], effect: { type: "fade_in" }, start: 100, duration: 400, stagger: 150 }] });
    const c = compileAnimation(doc, s);
    expect(c.clips.map((x) => [x.id, x.layerName, x.start, x.end])).toEqual([
      ["in-1", "Headline", 100, 500],
      ["in-2", "Subheadline", 250, 650],
      ["in-3", "CTA", 400, 800],
    ]);
  });

  it("rejects unusable specs with clear reasons", () => {
    const bad = (input: unknown) => expandAnimationInput(AnimationInput.parse(input)).errors;
    expect(bad({ clips: [{ id: "a", effect: { type: "fade_in" }, duration: 100 }] })).toEqual(['Clip "a": give a target.']);
    expect(bad({ clips: [{ id: "a", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100, after: { clip: "zzz" } }] })).toEqual(['Clip "a" follows "zzz", which does not exist.']);
    expect(
      bad({ clips: [
        { id: "a", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100, after: { clip: "b" } },
        { id: "b", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100, after: { clip: "a" } },
      ] })[0],
    ).toMatch(/circle/);
    expect(bad({ clips: [{ id: "a", target: { role: "cta" }, effect: { type: "fade_in" }, duration: 100 }, { id: "a", target: { role: "cta" }, effect: { type: "pop" }, duration: 100 }] })[0]).toMatch(/unique/);
  });
});

describe("compileAnimation", () => {
  // The brief's example: fade in the headline, move the product upward, bring in the CTA after the headline.
  const example = spec({
    clips: [
      { id: "headline", target: { role: "headline" }, effect: { type: "fade_in" }, start: 0, duration: 600 },
      { id: "product", target: { role: "product" }, effect: { type: "move", from: { x: 0, y: 30 }, to: { x: 0, y: 0 } }, start: 0, duration: 800, easing: "ease-in-out" },
      { id: "cta", target: { role: "cta" }, effect: { type: "slide_in", from: "bottom", distance: 20 }, after: { clip: "headline", gap: 100 }, duration: 400, easing: "back-out" },
    ],
  });
  const c = compileAnimation(doc, example);
  const track = (layer: string, prop: string) => c.tracks.find((t) => t.layerId === layer && t.property === prop)!;

  it("resolves sequencing and duration", () => {
    expect(c.clips.map((x) => `${x.id} ${x.start}-${x.end}`)).toEqual(["headline 0-600", "product 0-800", "cta 700-1100"]);
    expect(c).toMatchObject({ duration: 1100, plays: 1, totalDuration: 1100, warnings: [] });
  });

  it("produces CSS keyframes relative to the layer's resting place, holding values outside each clip", () => {
    expect(track("headline", "opacity").frames).toEqual([
      { offset: 0, value: "0", easing: "ease-out" },
      { offset: 0.545, value: "1", easing: "linear" },
      { offset: 1, value: "1", easing: "linear" },
    ]);
    // Product rests at y=128: starts 30px lower and moves up.
    expect(track("product", "y").frames.map((f) => f.value)).toEqual(["158px", "128px", "128px"]);
    expect(track("product", "y").frames[0]!.easing).toBe("ease-in-out");
    // CTA is hidden and lowered until its clip starts at 700ms.
    const ctaY = track("cta", "y").frames;
    expect(ctaY[0]).toEqual({ offset: 0, value: "218px", easing: "linear" });
    expect(ctaY[1]).toEqual({ offset: 0.636, value: "218px", easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" });
    expect(ctaY.at(-1)!.value).toBe("198px");
    expect(track("cta", "opacity").frames[0]!.value).toBe("0");
  });

  it("multiplies the layer's own opacity", () => {
    const faded = DesignDocument.parse({ ...doc, layers: doc.layers.map((l) => (l.id === "logo" ? { ...l, opacity: 0.5 } : l)) });
    const t = compileAnimation(faded, spec({ clips: [{ id: "l", target: { role: "logo" }, effect: { type: "fade_in" }, duration: 100 }] })).tracks[0]!;
    expect(t.frames.at(-1)!.value).toBe("0.5");
  });

  it("describes the timeline in words", () => {
    expect(describeAnimation(c)).toEqual([
      "0.00s–0.60s  Headline: Fade in (ease-out)",
      "0.00s–0.80s  Product: Move (ease-in-out)",
      "0.70s–1.10s  CTA: Slide in (back-out)",
      "Plays 1 time, 1.10s each; 1.10s in total.",
    ]);
  });

  it("loops with a hold, and warns against ad guidelines", () => {
    const looped = compileAnimation(doc, spec({ plays: 4, holdBetweenPlays: 9000, clips: [{ id: "p", target: { role: "cta" }, effect: { type: "pulse" }, duration: 1000 }] }));
    expect(looped).toMatchObject({ duration: 10_000, plays: 4, totalDuration: 40_000 });
    expect(looped.warnings).toEqual([
      "The animation runs 40 s in total; display ad guidelines (IAB) allow at most 30 s.",
      "It plays 4 times; display ad guidelines (IAB) allow at most 3.",
    ]);
  });

  it("skips clips whose target this design lacks, and flags overlapping clips", () => {
    const r = compileAnimation(
      doc,
      spec({ clips: [
        { id: "offer", target: { role: "offer" }, effect: { type: "pop" }, duration: 300 },
        { id: "a", target: { role: "cta" }, effect: { type: "fade_in" }, start: 0, duration: 500 },
        { id: "b", target: { role: "cta" }, effect: { type: "fade_out" }, start: 300, duration: 500 },
      ] }),
    );
    expect(r.warnings).toEqual([
      'Clip "offer" was skipped: this design has no layer with the role "offer".',
      'Clips "a" and "b" both animate opacity of "CTA" at the same time; "b" takes over when it starts.',
    ]);
    // a is cut short at 300ms where b begins.
    expect(r.tracks.find((t) => t.property === "opacity")!.frames.map((f) => [f.offset, f.value])).toEqual([[0, "0"], [0.375, "1"], [0.375, "1"], [1, "0"]]);
  });

  it("continues rotation and movement from where earlier clips left them", () => {
    const r = compileAnimation(doc, spec({ clips: [
      { id: "r1", target: { role: "logo" }, effect: { type: "rotate", degrees: 90 }, duration: 100 },
      { id: "r2", target: { role: "logo" }, effect: { type: "rotate", degrees: 90 }, after: { clip: "r1" }, duration: 100 },
    ] }));
    expect(r.tracks[0]!.frames.map((f) => f.value)).toEqual(["0deg", "90deg", "90deg", "180deg"]);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(compileAnimation(doc, example))).toBe(JSON.stringify(c));
  });
});
