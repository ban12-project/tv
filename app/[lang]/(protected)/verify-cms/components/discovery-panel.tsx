"use client";

import { ArrowDown, Loader2, Radar } from "lucide-react";
import { useActionState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Messages } from "@/get-dictionary";
import { discoverCmsSources } from "@/lib/actions/cms-discovery";
import type { DiscoveryReport } from "@/lib/cms-discovery/agent";
import type { ImportSummary } from "@/lib/cms-discovery/auto-import";
import type { Measurement } from "@/lib/cms-discovery/probe";

type Labels = Messages["verify-cms"]["discovery"];

function Metrics({ result, labels }: { result: Measurement; labels: Labels }) {
  if (result.error !== null)
    return (
      <p className="text-sm text-muted-foreground">
        {labels.errors[result.error]}
      </p>
    );
  const { catalog, playback } = result;
  const ms = (n: number | null) =>
    n === null ? labels.na : `${n} ${labels.ms}`;
  const values = [
    [labels.total, catalog.reportedTotal ?? labels.na],
    [labels.titles, `${catalog.uniqueTitles}/${catalog.sampled}`],
    [labels.categories, catalog.categories],
    [labels.hls, `${catalog.hlsTitles}/${catalog.sampled}`],
    [labels.api, ms(result.apiMs)],
    [labels.startup, ms(playback.startupMs)],
    [
      labels.speed,
      playback.kbps ? `${playback.kbps} ${labels.kbps}` : labels.na,
    ],
    [
      labels.cors,
      playback.attempted
        ? `${playback.corsPassed}/${playback.attempted}`
        : labels.na,
    ],
  ];
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4 xl:grid-cols-8">
        {values.map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="font-medium text-sm tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
        {(catalog.excludedCategories > 0 || catalog.excluded > 0) && (
          <span>
            {labels.excludedCategories} {catalog.excludedCategories} ·{" "}
            {labels.excluded} {catalog.excluded}/{catalog.reviewed}
          </span>
        )}
        {!catalog.sampled && <span>{labels.noSample}</span>}
        {!result.compatible && <span>{labels.incompatible}</span>}
        {catalog.partial && <span>{labels.partial}</span>}
        {playback.successful > playback.corsPassed && (
          <span>{labels.corsWarning}</span>
        )}
        {[...new Set(playback.failures)].map((reason) => (
          <span key={reason}>{labels.errors[reason]}</span>
        ))}
      </div>
    </>
  );
}

export default function DiscoveryPanel({
  dictionary: t,
  existingUrls,
  autoImport,
  onSelect,
}: {
  dictionary: Labels;
  existingUrls: string[];
  autoImport?: boolean;
  onSelect: (url: string) => void;
}) {
  const [state, run, pending] = useActionState<{
    report?: DiscoveryReport;
    imports?: ImportSummary;
    error?: "busy" | "failed" | "unauthorized";
  }>(async (previous) => {
    try {
      const response = await discoverCmsSources();
      if ("error" in response && response.error !== "unauthorized")
        return { ...previous, error: response.error };
      return response;
    } catch {
      return { ...previous, error: "failed" as const };
    }
  }, {});
  const report = state.report;
  const imports = state.imports;
  const normalize = (url: string) =>
    url.replace(/(\/api\.php\/provide\/vod)(?:\/at\/json)?\/?$/i, "$1");
  const known = new Set(
    [...existingUrls, ...(imports?.inserted ?? [])].map(normalize),
  );
  return (
    <section
      className="rounded-lg border bg-card text-card-foreground"
      aria-busy={pending}
    >
      <div className="flex flex-wrap gap-4 items-center justify-between p-4">
        <div className="space-y-1 flex-1 min-w-52">
          <h2 className="font-semibold flex items-center gap-2">
            <Radar className="size-4" />
            {t.title}
          </h2>
          <p className="text-sm text-muted-foreground">
            {autoImport ? t.autoDescription : t.description}
          </p>
        </div>
        <form action={run}>
          <Button type="submit" disabled={pending} variant="outline">
            {pending && <Loader2 className="animate-spin" />}
            {pending ? t.loading : autoImport ? t.autoRun : t.run}
          </Button>
        </form>
      </div>
      <div aria-live="polite">
        {state.error && (
          <p className="text-sm text-destructive px-4 pb-4">{t[state.error]}</p>
        )}
        {report && (
          <div className="bg-muted/50 border-t px-4 py-3 space-y-1 text-sm">
            <div className="flex gap-x-4 gap-y-1 flex-wrap font-medium">
              <span>{t.mode[report.mode]}</span>
              <span>
                {t.discovered} {report.discovered}
              </span>
              {report.webDiscovered != null && (
                <span>
                  {t.webDiscovered} {report.webDiscovered}
                </span>
              )}
              <span>
                {t.measured} {report.results.length}
              </span>
              <span>
                {t.eligible}{" "}
                {report.results.filter((row) => row.eligible).length}
              </span>
              <span>
                {t.skipped} {report.skippedExisting}
              </span>
              {report.failedCatalogs > 0 && (
                <span>
                  {t.failedCatalogs} {report.failedCatalogs}
                  {!!report.failedEngines?.length &&
                    ` (${report.failedEngines.join(", ")})`}
                </span>
              )}
              {report.timedOut && <span>{t.timeout}</span>}
            </div>
            {imports && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <span>
                  {t.imported} {imports.inserted.length}
                </span>
                <span>
                  {t.duplicates} {imports.duplicates.length}
                </span>
                <span>
                  {t.rejected} {imports.rejected.length}
                </span>
                {imports.comparisonFailures > 0 && (
                  <span>
                    {t.comparisonFailures} {imports.comparisonFailures}
                  </span>
                )}
                {imports.failed && (
                  <span className="text-destructive">{t.importFailed}</span>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t.caveat}</p>
            {!report.results.length && <p>{t.empty}</p>}
          </div>
        )}
      </div>
      {report?.results.map((result) => {
        const { risk, signals } = result.content;
        const added = known.has(normalize(result.url));
        const duplicate = imports?.duplicates.includes(result.url);
        return (
          <article
            key={result.url}
            className="border-t px-4 pt-4 pb-2 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center flex-wrap gap-2 text-sm">
                  <strong className="break-all">
                    {new URL(result.url).hostname}
                  </strong>
                  {result.error === null && (
                    <Badge variant="secondary">
                      {t.score} {result.score}
                    </Badge>
                  )}
                  <Badge
                    variant={
                      risk === "detected" || risk === "suspected"
                        ? "destructive"
                        : "outline"
                    }
                  >
                    {t.risk[risk]}
                  </Badge>
                  {signals.map((signal) => (
                    <span key={signal} className="text-xs">
                      {t.signal[signal]}
                    </span>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground break-all">
                  {result.url} · {result.origin}
                </p>
                {result.mirrorOf && (
                  <p className="text-xs text-muted-foreground break-all">
                    {t.mirrorOf} {new URL(result.mirrorOf).hostname}
                  </p>
                )}
              </div>
              {result.eligible && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => onSelect(result.url)}
                  disabled={added || duplicate || pending}
                >
                  {duplicate ? (
                    t.duplicate
                  ) : added ? (
                    t.added
                  ) : (
                    <>
                      {t.prefill}
                      <ArrowDown />
                    </>
                  )}
                </Button>
              )}
            </div>
            <Metrics labels={t} result={result} />
          </article>
        );
      })}
    </section>
  );
}
