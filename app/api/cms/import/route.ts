import { revalidateTag } from "next/cache";
import { connection } from "next/server";
import { endpoint } from "@/lib/cms-discovery/catalog";
import {
  authorizeImport,
  endpointDigest,
  parseImportRequest,
} from "@/lib/cms-discovery/import-protocol";
import { discoverAndImport } from "@/lib/cms-discovery/server";
import { readSourceUrls } from "@/lib/db/cms-import";
import { hasCmsAutoImport } from "@/lib/features";

function denied(request: Request) {
  const status = hasCmsAutoImport()
    ? authorizeImport(request, process.env.CMS_IMPORT_TOKEN_SHA256)
    : 404;
  return status === 200 ? null : new Response(null, { status });
}

export async function GET(request: Request) {
  // In a standalone image the operator supplies flags at runtime.
  await connection();
  const error = denied(request);
  if (error) return error;
  try {
    const urls = await readSourceUrls();
    return Response.json(
      {
        known: urls.filter((url) => endpoint(url)).map(endpointDigest),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return new Response(null, { status: 503 });
  }
}

let running = false;
export async function POST(request: Request) {
  const error = denied(request);
  if (error) return error;
  const urls = await parseImportRequest(request);
  if (!urls) return new Response(null, { status: 400 });
  if (running) return new Response(null, { status: 429 });
  running = true;
  try {
    const { report, imports } = await discoverAndImport(urls);
    if (imports.inserted.length) revalidateTag("api-sources", { expire: 0 });
    return Response.json(
      {
        ...imports,
        measured: report.results.length,
        skippedExisting: report.skippedExisting,
        timedOut: report.timedOut,
      },
      { status: imports.failed ? 503 : 200 },
    );
  } catch {
    return new Response(null, { status: 503 });
  } finally {
    running = false;
  }
}
