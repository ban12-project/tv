import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { endpoint, key } from "./catalog";

export const maxImportBatch = 6;
const maxBytes = 32 * 1024;
const hex = /^[a-f0-9]{64}$/;

export function endpointDigest(url: string) {
  return createHash("sha256").update(key(url)).digest("hex");
}

export function authorizeImport(request: Request, digest: string | undefined) {
  if (!digest || !hex.test(digest)) return 404;
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) return 401;
  const received = createHash("sha256").update(token).digest();
  return timingSafeEqual(received, Buffer.from(digest, "hex")) ? 200 : 401;
}

const imports = z.strictObject({
  urls: z
    .array(
      z
        .string()
        .max(4096)
        .refine((value) => endpoint(value) === value),
    )
    .min(1)
    .max(maxImportBatch),
});

// The local agent can propose published endpoints only. Never trust scores,
// names, credentials, catalog documents or model instructions from the client.
export async function parseImportRequest(request: Request) {
  if (
    !request.body ||
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  )
    return null;
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return imports.parse(JSON.parse(Buffer.concat(chunks).toString())).urls;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
