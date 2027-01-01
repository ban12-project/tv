import Image, { type ImageProps } from "next/image";

export function CMSImage(props: ImageProps) {
  if (typeof props.src !== "string" || !props.src.startsWith("https://"))
    return null;

  // A crossOrigin attribute would make the browser send the site origin.
  return (
    <Image
      {...props}
      unoptimized
      crossOrigin={undefined}
      referrerPolicy="no-referrer"
    />
  );
}
