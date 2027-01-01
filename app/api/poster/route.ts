import { createReader } from "@/lib/cms-discovery/http";
import { getAccessMode } from "@/lib/features";
import { posterSource } from "@/lib/poster";

// Never serve upstream HTML, XML or SVG from the application's origin.
function imageType(body: Buffer) {
  if (body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
    return "image/jpeg";
  if (body.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (["GIF87a", "GIF89a"].includes(body.toString("latin1", 0, 6)))
    return "image/gif";
  if (
    body.toString("latin1", 0, 4) === "RIFF" &&
    body.toString("latin1", 8, 12) === "WEBP"
  )
    return "image/webp";
  if (["ftypavif", "ftypavis"].includes(body.toString("latin1", 4, 12)))
    return "image/avif";
  return null;
}

export async function GET(request: Request) {
  const source = posterSource(new URL(request.url).searchParams.get("src"));
  if (!source) return new Response(null, { status: 403 });
  try {
    const { body } = await createReader(request.signal)(source, "poster");
    const type = imageType(body);
    if (!type) return new Response(null, { status: 415 });
    return new Response(new Uint8Array(body), {
      headers: {
        "Content-Type": type,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control":
          getAccessMode() === "public"
            ? "public, max-age=86400, s-maxage=604800"
            : "private, max-age=86400",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
