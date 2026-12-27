"use client";
import { Suspense, useState } from "react";
import VideoPlayer from "@/components/video-player";
import type { Messages } from "@/get-dictionary";

export default function StandalonePlayer(props: {
  videoUrl: string;
  poster: string;
  dictionary: Messages;
}) {
  const [hls] = useState(() =>
    import("hls.js").then((module) => module.default),
  );
  return (
    <Suspense fallback={<p>{props.dictionary.watch["player-loading"]}</p>}>
      <VideoPlayer
        {...props}
        className="h-dvh w-full bg-black"
        hlsResourcePromise={hls}
      />
    </Suspense>
  );
}
