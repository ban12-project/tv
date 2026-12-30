"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export function ScrollAwareHeader({
  children,
  className,
  loading = false,
}: {
  children: React.ReactNode;
  className?: string;
  loading?: boolean;
}) {
  const [scrolled, setScrolled] = useState(false);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    observerRef.current = new IntersectionObserver(
      ([entry]) => {
        // When the sentinel (top 20px) is NOT intersecting (scrolled past), then we are 'scrolled'.
        setScrolled(!entry.isIntersecting);
      },
      { root: null, threshold: 0 },
    );

    observerRef.current.observe(sentinel);

    return () => {
      observerRef.current?.disconnect();
    };
  }, []);

  return (
    <>
      <div
        ref={sentinelRef}
        aria-hidden="true"
        className="absolute top-0 left-0 w-full h-5 pointer-events-none -z-50 bg-transparent"
      />
      <header
        aria-busy={loading}
        data-scrolled={scrolled}
        className={cn(
          "sticky top-0 shrink-0 w-full z-50 transition-colors duration-300 border-b border-transparent bg-transparent data-[scrolled=true]:bg-background/80 data-[scrolled=true]:backdrop-blur-md data-[scrolled=true]:border-border",
          className,
        )}
      >
        {children}
      </header>
    </>
  );
}
