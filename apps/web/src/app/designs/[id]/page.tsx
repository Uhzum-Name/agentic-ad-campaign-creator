"use client";

import type { Layer } from "@adengine/core/design";
import { type DesignSummary, type LayerInfo, getLayer, listLayers } from "@adengine/design";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useMemo, useState } from "react";
import { DesignPreview } from "../../../components/DesignPreview";
import { ProjectFontsProvider, useProjectFonts } from "../../../components/ProjectFonts";
import { UseInCampaign } from "../../../components/UseInCampaign";
import { Button, EmptyState, ErrorNote, Skeleton, StatusBadge, TopBar } from "../../../components/ui";
import { type Design, type DesignUsage, type Project, assetUrl, useResource } from "../../../lib/api";

type View = "ours" | "reference" | "both";

export default function DesignPage() {
  const { id } = useParams<{ id: string }>();
  const design = useResource<Design & { summary: DesignSummary }>(`/designs/${id}`);
  return (
    <ProjectFontsProvider projectId={design.data?.projectId}>
      <DesignView design={design} />
    </ProjectFontsProvider>
  );
}

function DesignView({ design }: { design: ReturnType<typeof useResource<Design & { summary: DesignSummary }>> }) {
  const { id } = useParams<{ id: string }>();
  const project = useResource<Project>(design.data ? `/projects/${design.data.projectId}` : null);
  const [selected, setSelected] = useState<string>();
  const [view, setView] = useState<View>("ours");
  const [using, setUsing] = useState(false);
  const usage = useResource<DesignUsage[]>(`/designs/${id}/usage`);

  const layers = useMemo(() => (design.data ? listLayers(design.data.document) : []), [design.data]);
  const selectedInfo = layers.find((l) => l.id === selected);
  const selectedLayer = design.data && selected ? getLayer(design.data.document, selected) : undefined;

  if (design.error?.status === 404) {
    return (
      <div className="flex min-h-full flex-col">
        <TopBar crumbs={[{ label: "Projects", href: "/" }]} />
        <main className="mx-auto w-full max-w-3xl px-4 py-8">
          <EmptyState level={1} title="Design not found" action={<Link className="text-sm font-medium text-accent" href="/">Back to projects</Link>}>
            It may have been deleted.
          </EmptyState>
        </main>
      </div>
    );
  }

  const d = design.data;
  const report = d?.importReport;
  const notes = [...(report?.warnings ?? []), ...(report?.skipped ?? []).map((s) => `"${s.name}" was skipped: ${s.reason}.`)];

  return (
    <div className="flex h-full flex-col">
      <TopBar
        heading
        crumbs={[
          { label: "Projects", href: "/" },
          { label: project.data?.name ?? "…", href: d ? `/projects/${d.projectId}` : undefined },
          { label: d?.name ?? "…" },
        ]}
      >
        {d && (
          <Button variant="primary" onClick={() => setUsing((v) => !v)} aria-expanded={using}>
            Use in campaign
          </Button>
        )}
        {d?.referenceAssetKey && (
          <div role="group" aria-label="Compare with Figma" className="flex rounded-md border border-zinc-300 bg-white p-0.5">
            {(
              [
                ["ours", "Our render"],
                ["reference", "Figma render"],
                ["both", "Side by side"],
              ] as const
            ).map(([v, label]) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} className={`rounded px-2.5 py-1 text-xs font-medium ${view === v ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100"}`}>
                {label}
              </button>
            ))}
          </div>
        )}
      </TopBar>

      {design.error && <div className="p-4"><ErrorNote>{design.error.message}</ErrorNote></div>}
      {design.loading && <div className="p-4"><Skeleton className="h-96" /></div>}

      {d && (
        <div className="flex min-h-0 flex-1">
          <main className="preview-empty flex min-w-0 flex-1 gap-6 overflow-hidden p-8">
            {view !== "reference" && (
              <figure className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="min-h-0 flex-1">
                  <DesignPreview document={d.document} maxScale={3}>
                    {selectedInfo && (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute outline outline-2 outline-accent"
                        style={{ left: selectedInfo.absoluteX, top: selectedInfo.absoluteY, width: selectedInfo.width, height: selectedInfo.height }}
                      />
                    )}
                  </DesignPreview>
                </div>
                {view === "both" && <figcaption className="text-center text-xs text-zinc-600">Our render</figcaption>}
              </figure>
            )}
            {view !== "ours" && d.referenceAssetKey && (
              <figure className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex min-h-0 flex-1 items-center justify-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={assetUrl(d.referenceAssetKey)} alt="Figma's render of this frame" className="max-h-full max-w-full shadow-sm ring-1 ring-black/10" />
                </div>
                {view === "both" && <figcaption className="text-center text-xs text-zinc-600">Figma render</figcaption>}
              </figure>
            )}
          </main>

          <aside aria-label="Layers" className="flex w-[340px] shrink-0 flex-col border-l border-zinc-200 bg-white">
            {using && (
              <section aria-label="Use in campaign" className="border-b border-zinc-200 bg-indigo-50/60 px-4 py-4">
                <h2 className="mb-3 text-sm font-semibold">Use in campaign</h2>
                <UseInCampaign design={d} onDone={usage.refresh} onCancel={() => setUsing(false)} />
              </section>
            )}
            <div className="border-b border-zinc-200 px-4 py-3 text-xs text-zinc-600">
              <p>
                This is an original design. It is never changed: variations are built on top of it, and every edit is made to a variation.
              </p>
              <h2 className="mt-3 text-sm font-semibold text-zinc-900">Used in</h2>
              {usage.data?.length === 0 && <p className="mt-1">No variations use this design yet.</p>}
              {usage.error && <p className="mt-1 text-rose-700">{usage.error.message}</p>}
              <ul className="mt-1 max-h-32 space-y-1 overflow-y-auto">
                {usage.data?.map((u) => (
                  <li key={u.variationId} className="flex items-center gap-2">
                    <Link href={`/campaigns/${u.campaignId}`} title={`${u.campaignName} › ${u.directionName} › ${u.variationName}`} className="min-w-0 flex-1 truncate text-zinc-800 hover:text-accent">
                      {u.campaignName} › {u.directionName} › {u.variationName}
                    </Link>
                    <StatusBadge status={u.status} />
                  </li>
                ))}
              </ul>
            </div>
            <FontStatus design={d} />
            <div className="border-b border-zinc-200 px-4 py-3">
              <h2 className="text-sm font-semibold">Layers</h2>
              <p className="text-xs text-zinc-500">
                {d.width}×{d.height} · {d.summary.layerCount} layers · {d.summary.fonts.join(", ") || "no text"}
              </p>
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto py-1">
              {layers.map((l) => (
                <li key={l.id}>
                  <button
                    type="button"
                    aria-pressed={selected === l.id}
                    onClick={() => setSelected(selected === l.id ? undefined : l.id)}
                    style={{ paddingLeft: 16 + l.depth * 16 }}
                    className={`flex w-full items-center gap-2 py-1.5 pr-3 text-left text-sm ${selected === l.id ? "bg-indigo-50 text-indigo-900" : "hover:bg-zinc-50"} ${l.visible ? "" : "text-zinc-500"}`}
                  >
                    <span className="w-10 shrink-0 text-[10px] font-medium uppercase tracking-wide text-zinc-600">{l.type}</span>
                    <span className="min-w-0 flex-1 truncate">{l.name}</span>
                    {!l.visible && <span className="text-[10px] text-zinc-500">hidden</span>}
                    {l.role && <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600">{l.role}</span>}
                  </button>
                </li>
              ))}
            </ul>
            {selectedInfo && selectedLayer && <LayerDetails info={selectedInfo} layer={selectedLayer} />}
            {(notes.length > 0 || (report?.rasterized?.length ?? 0) > 0) && (
              <details className="border-t border-zinc-200 px-4 py-3 text-xs text-zinc-600">
                <summary className="cursor-pointer text-sm font-medium text-zinc-900">
                  Import notes ({notes.length + (report?.rasterized?.length ?? 0)})
                </summary>
                <ul className="mt-2 max-h-40 list-disc space-y-1 overflow-y-auto pl-4">
                  {report?.rasterized?.map((r) => (
                    <li key={r.nodeId}>
                      “{r.name}” was imported as a flat image: {r.reason}.
                    </li>
                  ))}
                  {notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </details>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function LayerDetails({ info, layer }: { info: LayerInfo; layer: Layer }) {
  const rows: [string, string][] = [
    ["Position", `${info.absoluteX}, ${info.absoluteY}`],
    ["Size", `${info.width} × ${info.height}`],
    ...(layer.opacity !== 1 ? ([["Opacity", `${Math.round(layer.opacity * 100)}%`]] as [string, string][]) : []),
  ];
  if (layer.type === "text") {
    rows.push(["Text", layer.text], ["Font", `${layer.style.fontFamily} ${layer.style.fontWeight}, ${layer.style.fontSize}px`], ["Colour", layer.style.color], ["Align", layer.style.align]);
  } else if (layer.type === "image") {
    rows.push(["Fit", layer.fit], ["File", layer.assetKey.split("/").pop() ?? ""]);
  } else if (layer.type === "shape") {
    rows.push(["Shape", layer.shape], ["Fill", layer.fill ? (layer.fill.type === "solid" ? layer.fill.color : "Gradient") : "None"]);
    if (layer.cornerRadius) rows.push(["Corner radius", `${layer.cornerRadius}`]);
  } else {
    rows.push(["Children", `${layer.children.length}`], ["Clips content", layer.clip ? "Yes" : "No"]);
  }
  return (
    <div className="border-t border-zinc-200 px-4 py-3">
      <h3 className="truncate text-sm font-semibold">{layer.name}</h3>
      <dl className="mt-2 grid grid-cols-[92px_1fr] gap-x-2 gap-y-1 text-xs">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-zinc-500">{k}</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words text-zinc-900">{v}</dd>
          </div>
        ))}
        <div className="contents">
          <dt className="text-zinc-500">Layer id</dt>
          <dd className="min-w-0 break-all font-mono text-[11px] text-zinc-700">{layer.id}</dd>
        </div>
      </dl>
    </div>
  );
}

/** Each font the design uses and where it comes from right now. */
function FontStatus({ design }: { design: Design & { summary: DesignSummary } }) {
  const { fonts } = useProjectFonts();
  if (design.summary.fonts.length === 0) return null;
  const uploaded = new Set((fonts ?? []).map((f) => f.family.toLowerCase()));
  const checked = Array.isArray(design.importReport?.webFontsUnavailable);
  const unavailable = new Set((design.importReport?.webFontsUnavailable ?? []).map((f) => f.toLowerCase()));
  return (
    <div className="border-b border-zinc-200 px-4 py-3 text-xs">
      <h2 className="text-sm font-semibold text-zinc-900">Fonts</h2>
      <ul className="mt-1 space-y-1">
        {design.summary.fonts.map((family) => {
          const key = family.toLowerCase();
          // Only imports check Google Fonts; for other designs availability is unknown.
          const state = uploaded.has(key) ? "uploaded" : unavailable.has(key) ? "missing" : checked ? "web" : "unchecked";
          return (
            <li key={family} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-zinc-800">{family}</span>
              {state === "uploaded" && <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700">Uploaded</span>}
              {state === "web" && <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-medium text-zinc-600">Web font</span>}
              {state === "unchecked" && (
                <span title="Loaded from Google Fonts if it is hosted there; otherwise shown in a substitute font." className="rounded bg-zinc-100 px-1.5 py-0.5 font-medium text-zinc-600">
                  Not uploaded
                </span>
              )}
              {state === "missing" && (
                <Link href={`/projects/${design.projectId}#fonts-title`} className="rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-800 hover:underline">
                  Missing: upload it
                </Link>
              )}
            </li>
          );
        })}
      </ul>
      {[...unavailable].some((f) => !uploaded.has(f)) && (
        <p className="mt-2 text-zinc-600">Text in a missing font is shown in a substitute and may wrap differently from the original.</p>
      )}
    </div>
  );
}
