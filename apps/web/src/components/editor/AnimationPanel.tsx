"use client";

import { type AnimationSpec, type Clip, EASINGS, EFFECT_LABELS, EFFECT_TYPES, type Effect } from "@adengine/core/animation";
import { type AnimationPlayer, type CompiledAnimation, type LayerInfo, describeAnimation } from "@adengine/design";
import { useEffect, useMemo, useState } from "react";
import { type AnimationRecord, api } from "../../lib/api";
import { Button, ErrorNote } from "../ui";
import { NumberField, Row } from "./fields";

const DEFAULT_EFFECT: Record<(typeof EFFECT_TYPES)[number], Effect> = {
  fade_in: { type: "fade_in" },
  fade_out: { type: "fade_out" },
  slide_in: { type: "slide_in", from: "bottom", distance: 40, fade: true },
  slide_out: { type: "slide_out", to: "bottom", distance: 40, fade: true },
  scale_in: { type: "scale_in", from: 0.6, fade: true },
  scale_out: { type: "scale_out", to: 0.6, fade: true },
  pop: { type: "pop" },
  pulse: { type: "pulse", amount: 0.08 },
  rotate: { type: "rotate", degrees: 360 },
  move: { type: "move", from: { x: 0, y: 30 }, to: { x: 0, y: 0 } },
  keyframes: { type: "keyframes", frames: [{ at: 0, opacity: 0 }, { at: 1, opacity: 1 }] },
};
const select = "h-7 w-full rounded-md border border-zinc-300 bg-white px-2 text-xs";

/**
 * The variation's animation as editable clips, with playback. Edits are a
 * draft until saved; the canvas plays the draft.
 */
export function AnimationPanel({
  variationId,
  projectId,
  record,
  draft,
  setDraft,
  compiled,
  compileError,
  player,
  layers,
  selected,
  onSaved,
}: {
  variationId: string;
  projectId: string;
  record: AnimationRecord | null;
  draft: AnimationSpec;
  setDraft: (s: AnimationSpec) => void;
  compiled: CompiledAnimation | null;
  compileError?: string;
  player: AnimationPlayer | null;
  layers: LayerInfo[];
  selected?: string;
  onSaved: () => Promise<void>;
}) {
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [usage, setUsage] = useState<number | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(record?.spec ?? EMPTY);
  const total = compiled?.totalDuration ?? 0;

  useEffect(() => {
    if (!record) return setUsage(null);
    api<{ id: string; usageCount: number }[]>(`/projects/${projectId}/animations`)
      .then((list) => setUsage(list.find((a) => a.id === record.id)?.usageCount ?? null))
      .catch(() => setUsage(null));
  }, [record, projectId]);

  // Follow the playhead while playing.
  useEffect(() => {
    if (!player) return;
    setTime(player.time);
    let frame = 0;
    const tick = () => {
      setTime(player.time);
      if (playing && player.time >= player.totalDuration) setPlaying(false);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [player, playing]);

  const roles = useMemo(() => [...new Set(layers.map((l) => l.role).filter((r): r is NonNullable<LayerInfo["role"]> => Boolean(r)))], [layers]);
  const update = (i: number, patch: Partial<Clip>) => setDraft({ ...draft, clips: draft.clips.map((c, j) => (j === i ? ({ ...c, ...patch } as Clip) : c)) });
  const remove = (i: number) => {
    const id = draft.clips[i]!.id;
    // Clips that followed the removed one keep their current start time.
    const starts = new Map(compiled?.clips.map((c) => [c.id, c.start]));
    setDraft({ ...draft, clips: draft.clips.filter((_, j) => j !== i).map((c) => (c.after?.clip === id ? { ...c, after: undefined, start: starts.get(c.id) ?? 0 } : c)) });
  };
  function addClip() {
    const layer = layers.find((l) => l.id === selected) ?? layers.find((l) => l.role === "headline") ?? layers[0];
    if (!layer) return;
    const n = draft.clips.length + 1;
    let id = `clip${n}`;
    while (draft.clips.some((c) => c.id === id)) id += "x";
    const end = Math.max(0, ...(compiled?.clips.map((c) => c.end) ?? [0]));
    setDraft({ ...draft, clips: [...draft.clips, { id, target: layer.role ? { role: layer.role } : { layerId: layer.id }, effect: { type: "fade_in" }, start: end, duration: 500, easing: "ease-out" }] });
  }

  async function save(asCopy = false) {
    setBusy(true);
    setError(undefined);
    try {
      if (record && !asCopy) await api(`/animations/${record.id}?by=user`, { method: "PUT", body: { animation: draft, baseRevision: record.revision } });
      else await api(`/variations/animate?by=user`, { method: "POST", body: { variationIds: [variationId], animation: draft, name: record ? `${record.name} (copy)` : undefined } });
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  async function makeStatic() {
    setBusy(true);
    try {
      await api(`/variations/animation/remove`, { method: "POST", body: { variationIds: [variationId] } });
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

  return (
    <div className="space-y-4 text-xs">
      <section className="space-y-2">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={!player}
            onClick={() => {
              if (!player) return;
              if (playing) {
                player.pause();
                setPlaying(false);
              } else {
                player.play();
                setPlaying(true);
              }
            }}
          >
            {playing ? "Pause" : "Play"}
          </Button>
          <input
            aria-label="Playhead"
            type="range"
            min={0}
            max={Math.max(1, total)}
            value={Math.min(time, total)}
            disabled={!player}
            onChange={(e) => {
              player?.pause();
              setPlaying(false);
              player?.seek(Number(e.target.value));
            }}
            className="min-w-0 flex-1 accent-[var(--color-accent)]"
          />
          <span className="w-20 text-right tabular-nums text-zinc-600">
            {s(Math.min(time, total))} / {s(total)}
          </span>
        </div>
        {compiled && compiled.clips.length > 0 && (
          <div aria-label="Timeline" className="relative space-y-1 rounded-md bg-zinc-50 p-2">
            {compiled.clips.map((c) => (
              <div key={c.id} className="relative h-4" title={`${c.layerName}: ${EFFECT_LABELS[c.effect]} ${s(c.start)}–${s(c.end)}`}>
                <div
                  className="absolute inset-y-0 truncate rounded bg-indigo-200 px-1 text-[10px] leading-4 text-indigo-950"
                  style={{ left: `${(c.start / compiled.duration) * 100}%`, width: `${Math.max(2, ((c.end - c.start) / compiled.duration) * 100)}%` }}
                >
                  {c.layerName}
                </div>
              </div>
            ))}
            <div aria-hidden className="pointer-events-none absolute inset-y-1 left-2 right-2">
              <div className="absolute inset-y-0 w-px bg-rose-500" style={{ left: `${compiled.duration ? ((Math.min(time, total - 0.001) % compiled.duration) / compiled.duration) * 100 : 0}%` }} />
            </div>
          </div>
        )}
      </section>

      {record && usage !== null && usage > 1 && (
        <p className="rounded-md bg-amber-50 px-2 py-1.5 text-amber-900">“{record.name}” is used by {usage} variations. Saving changes all of them, or save a copy for this one.</p>
      )}
      {compileError && <ErrorNote>{compileError}</ErrorNote>}
      {compiled?.warnings.map((w) => (
        <p key={w} className="text-amber-800">
          {w}
        </p>
      ))}

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-600">Clips</h3>
          <Button size="sm" onClick={addClip}>
            Add clip{selected ? " for selected" : ""}
          </Button>
        </div>
        {draft.clips.length === 0 && <p className="text-zinc-600">Not animated. Add a clip, or ask the agent, e.g. “fade in the headline, then bring in the CTA”.</p>}
        <ol className="space-y-2">
          {draft.clips.map((c, i) => (
            <li key={c.id} className="space-y-1.5 rounded-md border border-zinc-200 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-zinc-900">{c.id}</span>
                <button type="button" onClick={() => remove(i)} aria-label={`Remove clip ${c.id}`} className="rounded px-1.5 text-zinc-500 hover:bg-rose-50 hover:text-rose-700">
                  Remove
                </button>
              </div>
              <Row label="Element">
                <select
                  aria-label={`Element for ${c.id}`}
                  className={select}
                  value={"role" in c.target ? `role:${c.target.role}` : `id:${c.target.layerId}`}
                  onChange={(e) => {
                    const [k, v] = e.target.value.split(/:(.*)/) as [string, string];
                    update(i, { target: k === "role" ? { role: v as never } : { layerId: v } });
                  }}
                >
                  <optgroup label="By role (works across variations)">
                    {roles.map((r) => (
                      <option key={r} value={`role:${r}`}>
                        {r}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="This exact layer">
                    {layers.map((l) => (
                      <option key={l.id} value={`id:${l.id}`}>
                        {l.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </Row>
              <Row label="Effect">
                <select
                  aria-label={`Effect for ${c.id}`}
                  className={select}
                  value={c.effect.type}
                  onChange={(e) => update(i, { effect: DEFAULT_EFFECT[e.target.value as keyof typeof DEFAULT_EFFECT] })}
                >
                  {EFFECT_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {EFFECT_LABELS[t]}
                    </option>
                  ))}
                </select>
              </Row>
              <EffectParams effect={c.effect} onChange={(effect) => update(i, { effect })} id={c.id} />
              <Row label="Starts">
                <select
                  aria-label={`When ${c.id} starts`}
                  className={select}
                  value={c.after ? `after:${c.after.clip}` : "at"}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "at") update(i, { after: undefined, start: compiled?.clips.find((x) => x.id === c.id)?.start ?? 0 });
                    else update(i, { start: undefined, after: { clip: v.slice(6), gap: 0 } });
                  }}
                >
                  <option value="at">At a time</option>
                  {draft.clips
                    .filter((o) => o.id !== c.id)
                    .map((o) => (
                      <option key={o.id} value={`after:${o.id}`}>
                        After {o.id} ends
                      </option>
                    ))}
                </select>
              </Row>
              <div className="space-y-1.5">
                {c.after ? (
                  <Row label="Gap ms">
                    <NumberField label={`Gap after ${c.after.clip}`} min={-30000} max={30000} step={50} value={c.after.gap} onCommit={(gap) => update(i, { after: { ...c.after!, gap } })} />
                  </Row>
                ) : (
                  <Row label="Start ms">
                    <NumberField label={`Start of ${c.id}`} min={0} max={30000} step={50} value={c.start ?? 0} onCommit={(start) => update(i, { start })} />
                  </Row>
                )}
                <Row label="Length ms">
                  <NumberField label={`Duration of ${c.id}`} min={1} max={30000} step={50} value={c.duration} onCommit={(duration) => update(i, { duration })} />
                </Row>
              </div>
              <Row label="Easing">
                <select aria-label={`Easing for ${c.id}`} className={select} value={c.easing} onChange={(e) => update(i, { easing: e.target.value as Clip["easing"] })}>
                  {[...EASINGS, ...(EASINGS.includes(c.easing as never) ? [] : [c.easing])].map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </select>
              </Row>
            </li>
          ))}
        </ol>
      </section>

      <section className="space-y-1.5">
        <Row label="Plays">
          <NumberField label="Number of plays" min={1} max={10} value={draft.plays} onCommit={(plays) => setDraft({ ...draft, plays })} />
        </Row>
        <Row label="Hold ms">
          <NumberField label="Hold between plays" min={0} max={30000} step={100} value={draft.holdBetweenPlays} onCommit={(holdBetweenPlays) => setDraft({ ...draft, holdBetweenPlays })} />
        </Row>
      </section>

      {compiled && compiled.clips.length > 0 && (
        <details className="rounded-md bg-zinc-50 px-2 py-1.5 text-zinc-700">
          <summary className="cursor-pointer">Timeline in words</summary>
          <ul className="mt-1 space-y-0.5 font-mono text-[10px]">
            {describeAnimation(compiled).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </details>
      )}

      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-wrap gap-2 border-t border-zinc-200 pt-3">
        <Button variant="primary" size="sm" disabled={!dirty || busy || draft.clips.length === 0 || Boolean(compileError)} onClick={() => save()}>
          {busy ? "Saving…" : record ? "Save animation" : "Create animation"}
        </Button>
        {record && usage !== null && usage > 1 && (
          <Button size="sm" disabled={busy || draft.clips.length === 0 || Boolean(compileError)} onClick={() => save(true)}>
            Save as copy for this ad
          </Button>
        )}
        {dirty && (
          <Button size="sm" variant="ghost" onClick={() => setDraft(record?.spec ?? EMPTY)}>
            Discard changes
          </Button>
        )}
        {record && (
          <Button size="sm" variant="danger" disabled={busy} onClick={makeStatic}>
            Make static
          </Button>
        )}
      </div>
    </div>
  );
}

export const EMPTY: AnimationSpec = { schemaVersion: 1, clips: [], plays: 1, holdBetweenPlays: 0 };

function EffectParams({ effect, onChange, id }: { effect: Effect; onChange: (e: Effect) => void; id: string }) {
  const dirs = ["left", "right", "top", "bottom"] as const;
  switch (effect.type) {
    case "slide_in":
    case "slide_out": {
      const key = effect.type === "slide_in" ? "from" : "to";
      const dir = effect.type === "slide_in" ? effect.from : effect.to;
      return (
        <div className="space-y-1.5">
          <Row label={key === "from" ? "From" : "To"}>
            <select aria-label={`Direction for ${id}`} className={select} value={dir} onChange={(e) => onChange({ ...effect, [key]: e.target.value } as Effect)}>
              {dirs.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </Row>
          <Row label="Distance">
            <NumberField label={`Distance for ${id}`} min={1} max={2000} value={effect.distance ?? 40} onCommit={(distance) => onChange({ ...effect, distance })} />
          </Row>
        </div>
      );
    }
    case "scale_in":
      return (
        <Row label="From size">
          <NumberField label={`Starting scale for ${id}`} min={0} max={10} step={0.05} value={effect.from} onCommit={(from) => onChange({ ...effect, from })} />
        </Row>
      );
    case "scale_out":
      return (
        <Row label="To size">
          <NumberField label={`Ending scale for ${id}`} min={0} max={10} step={0.05} value={effect.to} onCommit={(to) => onChange({ ...effect, to })} />
        </Row>
      );
    case "pulse":
      return (
        <Row label="Amount">
          <NumberField label={`Pulse amount for ${id}`} min={0.01} max={1} step={0.01} value={effect.amount} onCommit={(amount) => onChange({ ...effect, amount })} />
        </Row>
      );
    case "rotate":
      return (
        <Row label="Degrees">
          <NumberField label={`Rotation for ${id}`} min={-3600} max={3600} value={effect.degrees} onCommit={(degrees) => onChange({ ...effect, degrees })} />
        </Row>
      );
    case "move": {
      const from = effect.from ?? { x: 0, y: 0 };
      return (
        <div className="space-y-1.5">
          <Row label="From x">
            <NumberField label={`Move ${id} from x`} value={from.x} onCommit={(x) => onChange({ ...effect, from: { ...from, x } })} />
          </Row>
          <Row label="From y">
            <NumberField label={`Move ${id} from y`} value={from.y} onCommit={(y) => onChange({ ...effect, from: { ...from, y } })} />
          </Row>
          <Row label="To x">
            <NumberField label={`Move ${id} to x`} value={effect.to.x} onCommit={(x) => onChange({ ...effect, to: { ...effect.to, x } })} />
          </Row>
          <Row label="To y">
            <NumberField label={`Move ${id} to y`} value={effect.to.y} onCommit={(y) => onChange({ ...effect, to: { ...effect.to, y } })} />
          </Row>
        </div>
      );
    }
    case "keyframes":
      return <p className="text-[11px] text-zinc-600">{effect.frames.length} custom keyframes. Ask the agent to change them, or pick a preset effect.</p>;
    default:
      return null;
  }
}
