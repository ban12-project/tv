import type { DiscoveryReport } from "./agent";
import { passesAutoImport } from "./auto-import";
import type { ImportReceipt } from "./import-client";
import { median } from "./playback";

export type ImportReport = {
  batches: ImportReceipt[];
  verified: number;
  failed: boolean;
};

// Public Actions logs must never contain feed URLs, titles, links or remote
// text. Select aggregate fields explicitly, including on partial failure.
export function discoverySummary(
  report: DiscoveryReport,
  imports?: ImportReport,
) {
  const batches = imports?.batches ?? [];
  const count = (value: (batch: ImportReceipt) => number) =>
    batches.reduce((sum, batch) => sum + value(batch), 0);
  const measured = report.results.filter((row) => row.error === null);
  const eligible = measured.filter((row) => row.eligible);
  const speeds = eligible.map((row) => row.playback);
  return {
    mode: report.mode,
    discovered: report.discovered,
    webDiscovered: report.webDiscovered,
    skippedExisting: report.skippedExisting,
    measured: report.results.length,
    eligible: eligible.length,
    medianStartupMs: median(speeds.flatMap((item) => item.startupMs ?? [])),
    medianKbps: median(speeds.flatMap((item) => item.kbps ?? [])),
    passed: measured.filter(passesAutoImport).length,
    excludedEntries: measured.reduce(
      (sum, row) => sum + row.catalog.excluded,
      0,
    ),
    failedCatalogs: report.failedCatalogs,
    timedOut: report.timedOut || batches.some((batch) => batch.timedOut),
    imports: imports
      ? {
          measured: count((batch) => batch.measured),
          skippedExisting: count((batch) => batch.skippedExisting),
          duplicates: count((batch) => batch.duplicates.length),
          rejected: count((batch) => batch.rejected.length),
          comparisonFailures: count((batch) => batch.comparisonFailures),
          inserted: count((batch) => batch.inserted.length),
          verified: imports.verified,
          failed: imports.failed,
        }
      : null,
  };
}
