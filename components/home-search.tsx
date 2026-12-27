"use client";

import { Loader2 } from "lucide-react";
import * as React from "react";
import { SearchTagline } from "@/components/search-tagline";
import { VideoCard } from "@/components/video-card";
import type { Messages } from "@/get-dictionary";
import { useVideoSearch } from "@/hooks/use-video-search";
import type { Video } from "@/lib/adapters/types";
import { cn } from "@/lib/utils";

const EMPTY_INITIAL_RESULTS: Video[] = [];

export function HomeSearch({
  dictionary,
  children,
  initialQuery = "",
  initialResults = EMPTY_INITIAL_RESULTS,
}: {
  dictionary: Messages;
  children?: React.ReactNode;
  initialQuery?: string;
  initialResults?: Video[];
}) {
  const syncSearchUrl = React.useCallback((nextQuery: string) => {
    const { pathname, search, hash } = window.location;
    const params = new URLSearchParams(search);
    const currentQ = params.get("q") || "";
    if (currentQ === nextQuery) return;

    if (nextQuery) {
      params.set("q", nextQuery);
    } else {
      params.delete("q");
    }

    const nextSearch = params.toString();
    const nextUrl = `${pathname}${nextSearch ? `?${nextSearch}` : ""}${hash}`;
    window.history.replaceState(null, "", nextUrl);
  }, []);

  const {
    query,
    results,
    isPending,
    error,
    onQueryChange,
    onCompositionStart,
    onCompositionEnd,
  } = useVideoSearch(300, initialQuery, initialResults, syncSearchUrl);

  const inputRef = React.useRef<HTMLInputElement>(null);
  const lastDispatchedQueryRef = React.useRef(initialQuery);
  const [brandLead, ...brandRest] = dictionary["brand-name"].split(" ");
  const brandTail = brandRest.join(" ");

  React.useEffect(() => {
    lastDispatchedQueryRef.current = query;
  }, [query]);

  const reconcileDomInputValue = React.useEffectEvent(
    (input: HTMLInputElement) => {
      const domValue = input.value;
      if (domValue === lastDispatchedQueryRef.current) return;
      lastDispatchedQueryRef.current = domValue;
      // Re-assign via the property setter so React's internal _valueTracker
      // stays synchronized when React dropped a native input event.
      input.value = domValue;
      onQueryChange(domValue);
    },
  );

  React.useEffect(() => {
    const input = inputRef.current;
    if (!input) return;

    input.focus();
    if (input.value) {
      reconcileDomInputValue(input);
    }

    const handleNativeInput = (event: Event) => {
      if (event instanceof InputEvent && event.isComposing) {
        return;
      }
      queueMicrotask(() => {
        if (inputRef.current) {
          reconcileDomInputValue(inputRef.current);
        }
      });
    };

    input.addEventListener("input", handleNativeInput);
    return () => {
      input.removeEventListener("input", handleNativeInput);
    };
  }, []);

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    lastDispatchedQueryRef.current = nextValue;
    onQueryChange(nextValue);
  };

  const hasResults = results.length > 0;

  return (
    <div className="flex flex-col px-2 md:px-4 lg:px-6 max-w-7xl mx-auto w-full relative z-10">
      {/* Search Header Container - Centered or Top */}
      <div
        className={cn(
          "transition-all duration-700 ease-[cubic-bezier(0.23,1,0.32,1)] flex flex-col items-center justify-center",
          hasResults ? "h-40" : "h-[70vh]",
        )}
      >
        <div className="w-full max-w-2xl space-y-8">
          {!hasResults && !isPending && !query && (
            <div className="text-center space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-1000">
              <h1 className="typography-heading whitespace-nowrap text-[clamp(2rem,12vw,4.5rem)] font-black tracking-tighter text-foreground">
                {brandLead}
                {brandTail && (
                  <>
                    {" "}
                    <span className="text-primary italic">{brandTail}</span>
                  </>
                )}
              </h1>
              <SearchTagline dictionary={dictionary} />
            </div>
          )}

          <div className="group relative">
            <div className="absolute inset-0 bg-primary/20 blur-3xl group-hover:bg-primary/30 transition-all duration-500 rounded-full opacity-50" />
            <div className="relative flex items-center">
              <input
                ref={inputRef}
                name="query"
                type="text"
                value={query}
                onChange={handleQueryChange}
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
                placeholder={dictionary.header["search-placeholder"]}
                className="w-full h-16 md:h-20 bg-secondary/40 backdrop-blur-xl border-2 border-border group-focus-within:border-primary/50 rounded-2xl px-6 text-xl md:text-2xl text-foreground placeholder:text-muted-foreground/50 outline-none transition-all duration-300 shadow-2xl animate-caret-cycle"
                autoComplete="off"
              />
              {isPending && (
                <div className="absolute right-6">
                  <Loader2 className="h-6 w-6 text-primary animate-spin" />
                </div>
              )}
            </div>
            {!query && !hasResults && !isPending && children}
          </div>
        </div>
      </div>

      {/* Results Container */}
      <div
        className={cn(
          "transition-all duration-1000 overflow-visible",
          hasResults
            ? "opacity-100 translate-y-0"
            : "opacity-0 translate-y-10 pointer-events-none",
        )}
      >
        {hasResults && (
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6 pb-20">
            {results.map((video: Video) => (
              <React.ViewTransition key={video.uniqueKey}>
                <VideoCard video={video} aspectRatio="2/3" />
              </React.ViewTransition>
            ))}
          </div>
        )}
      </div>

      {/* Empty State / No matches */}
      {query && !isPending && !hasResults && !error && (
        <div className="flex-1 flex flex-col items-center justify-center text-neutral-500 italic py-20 animate-in fade-in duration-700">
          {dictionary.header["search-no-results-found"].replace(
            "{query}",
            query,
          )}
        </div>
      )}

      {/* Error state */}
      {error && <div className="text-center text-red-500 py-10">{error}</div>}
    </div>
  );
}
