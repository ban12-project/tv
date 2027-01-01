import Image, { type ImageProps } from "next/image";

// Fail closed if a new caller accidentally passes a raw provider URL.
export function CMSImage(props: ImageProps) {
  if (
    typeof props.src !== "string" ||
    !props.src.startsWith("/api/poster?src=")
  )
    return null;
  return <Image {...props} unoptimized />;
}
