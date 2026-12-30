"use client";

import * as React from "react";
import Link from "@/components/link";
import { cn } from "@/lib/utils";

// Unicode ranges for reliable emojis (Emoticons, Misc Symbols, Supplementals, etc.)
// Avoiding complex joined emojis for simplicity and reliability
const EMOJI_RANGES = [
  [0x1f600, 0x1f64f], // Emoticons
  [0x1f300, 0x1f5ff], // Misc Symbols & Pictographs
  [0x1f680, 0x1f6ff], // Transport & Map
  [0x1f900, 0x1f9ff], // Supplemental Symbols & Pictographs
];

function getRandomEmoji() {
  const range = EMOJI_RANGES[Math.floor(Math.random() * EMOJI_RANGES.length)];
  const codePoint =
    Math.floor(Math.random() * (range[1] - range[0] + 1)) + range[0];
  return String.fromCodePoint(codePoint);
}

function AnimateChange({
  children,
  prev,
  className,
  onAnimationEnd,
}: {
  children: React.ReactNode;
  prev: React.ReactNode;
  className?: string;
  onAnimationEnd: () => void;
}) {
  return (
    <div className={cn("relative grid place-items-center", className)}>
      {/* Current Value (Entering) */}
      <div key={String(children)} className="animate-emoji-enter">
        {children}
      </div>

      {/* Previous Value (Exiting) */}
      <div
        key={`${String(prev)}-prev`}
        aria-hidden="true"
        className="animate-emoji-exit absolute"
        onAnimationEnd={onAnimationEnd}
      >
        {prev}
      </div>
    </div>
  );
}

export function EmojiLogo() {
  const [currentEmoji, setCurrentEmoji] = React.useState("📺");
  const [prevEmoji, setPrevEmoji] = React.useState("📺");
  const isHovered = React.useRef(false);

  // Initialize with a random emoji on mount (hydration safe)
  React.useEffect(() => {
    setCurrentEmoji(getRandomEmoji());
  }, []);

  const handleMouseEnter = () => {
    if (isHovered.current) return;
    isHovered.current = true;
    // Immediate change on hover start
    setPrevEmoji(currentEmoji);
    let nextEmoji = getRandomEmoji();
    while (nextEmoji === currentEmoji) {
      nextEmoji = getRandomEmoji();
    }
    setCurrentEmoji(nextEmoji);
  };

  return (
    <Link
      href="/"
      className="flex items-center justify-center rounded-md hover:bg-accent transition-colors interact-button group"
      onMouseEnter={handleMouseEnter}
    >
      <AnimateChange
        className="w-8 h-8 text-2xl leading-none select-none"
        prev={prevEmoji}
        onAnimationEnd={() => {
          isHovered.current = false;
        }}
      >
        {currentEmoji}
      </AnimateChange>
    </Link>
  );
}
