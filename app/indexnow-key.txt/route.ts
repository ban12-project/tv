import { connection } from "next/server";
import { getIndexNowConfig } from "@/lib/indexnow";

export async function GET() {
  await connection();
  const config = getIndexNowConfig();
  return new Response(config?.key ?? null, {
    status: config ? 200 : 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
