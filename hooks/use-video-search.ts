import * as React from "react";
import { searchVideosStream } from "@/lib/actions/content";
import type { Video } from "@/lib/adapters/types";
import { mergeSearchResults, sortVideos } from "@/lib/source-priority";

const EMPTY_INITIAL_RESULTS: Video[] = [];

function getResultsSignature(videos: Video[]) {
  return JSON.stringify(
    videos.map((video) => [
      video.id,
      video.sourceId,
      video.uniqueKey,
      video.sourceRank,
    ]),
  );
}

export function useVideoSearch(
  debounceMs = 300,
  initialQuery = "",
  initialResults: Video[] = EMPTY_INITIAL_RESULTS,
  onBeforeSearch?: (query: string) => void,
) {
  const [query, setQuery] = React.useState(initialQuery);
  const [searchTerm, setSearchTerm] = React.useState(initialQuery);
  const [debouncedSearchTerm, setDebouncedSearchTerm] =
    React.useState(initialQuery);
  const [results, setResults] = React.useState<Video[]>(() =>
    sortVideos(initialResults, initialQuery),
  );
  const initialResultsSignature = React.useMemo(
    () => getResultsSignature(initialResults),
    [initialResults],
  );
  const [isPending, setIsPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const currentSearchRef = React.useRef(0);
  const initialQueryRef = React.useRef(initialQuery);
  const initialResultsRef = React.useRef(initialResults);
  const prevInitialResultsSignatureRef = React.useRef(initialResultsSignature);
  const prevInitialQueryRef = React.useRef(initialQuery);
  const localSearchStateRef = React.useRef({
    query: initialQuery,
    searchTerm: initialQuery,
    debouncedSearchTerm: initialQuery,
  });
  const isComposingRef = React.useRef(false);
  const skipInitialRef = React.useRef(true);

  React.useEffect(() => {
    initialResultsRef.current = initialResults;
  }, [initialResults]);

  React.useEffect(() => {
    localSearchStateRef.current = { query, searchTerm, debouncedSearchTerm };
  }, [query, searchTerm, debouncedSearchTerm]);

  React.useEffect(() => {
    initialQueryRef.current = initialQuery;

    const queryChanged = initialQuery !== prevInitialQueryRef.current;
    const resultsChanged =
      initialResultsSignature !== prevInitialResultsSignatureRef.current;

    if (!queryChanged && !resultsChanged) {
      return;
    }

    if (queryChanged) {
      prevInitialQueryRef.current = initialQuery;
      prevInitialResultsSignatureRef.current = initialResultsSignature;

      setQuery(initialQuery);
      setSearchTerm(initialQuery);
      setDebouncedSearchTerm(initialQuery);
      setResults(sortVideos(initialResultsRef.current, initialQuery));
      setIsPending(false);
      setError(null);
      currentSearchRef.current += 1;
      skipInitialRef.current = true;
      return;
    }

    prevInitialResultsSignatureRef.current = initialResultsSignature;

    const localSearchState = localSearchStateRef.current;
    if (
      localSearchState.query === initialQuery &&
      localSearchState.searchTerm === initialQuery &&
      localSearchState.debouncedSearchTerm === initialQuery
    ) {
      setResults(sortVideos(initialResultsRef.current, initialQuery));
      setIsPending(false);
      setError(null);
      currentSearchRef.current += 1;
      skipInitialRef.current = true;
    }
  }, [initialQuery, initialResultsSignature]);

  React.useEffect(() => {
    if (searchTerm === localSearchStateRef.current.debouncedSearchTerm) return;

    if (!searchTerm) {
      setDebouncedSearchTerm("");
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
    }, debounceMs);

    return () => window.clearTimeout(timeoutId);
  }, [searchTerm, debounceMs]);

  React.useEffect(() => {
    if (skipInitialRef.current) {
      skipInitialRef.current = false;
      if (debouncedSearchTerm === initialQueryRef.current) return;
    }

    const fetchVideos = async () => {
      if (!debouncedSearchTerm.trim()) {
        setResults([]);
        return;
      }

      const searchId = Date.now();
      currentSearchRef.current = searchId;

      setIsPending(true);
      setError(null);

      let isFirstChunk = true;
      try {
        onBeforeSearch?.(debouncedSearchTerm);
        const iterator = await searchVideosStream(debouncedSearchTerm);

        for await (const chunk of iterator) {
          if (currentSearchRef.current !== searchId) break;

          if (chunk.videos && chunk.videos.length > 0) {
            const currentFirstChunk = isFirstChunk;
            isFirstChunk = false;

            React.startTransition(() => {
              setResults((prev) => {
                const base = currentFirstChunk ? [] : prev;
                const found = mergeSearchResults(new Map(), base);
                mergeSearchResults(found, chunk.videos);
                return sortVideos([...found.values()], debouncedSearchTerm);
              });
            });
          }
        }

        // If search finished and no results were ever found, clear results
        if (currentSearchRef.current === searchId && isFirstChunk) {
          setResults([]);
        }
      } catch (err) {
        if (currentSearchRef.current === searchId) {
          const message =
            err instanceof Error
              ? err.message
              : typeof err === "string"
                ? err
                : "An error occurred while searching.";
          console.error("Search error:", err);
          setError(message);
        }
      } finally {
        if (currentSearchRef.current === searchId) {
          setIsPending(false);
        }
      }
    };

    fetchVideos();
  }, [debouncedSearchTerm, onBeforeSearch]);

  const onQueryChange = React.useCallback(
    (value: string) => {
      setQuery(value);

      // Clear results immediately if empty
      if (!value.trim()) {
        onBeforeSearch?.("");
        setSearchTerm("");
        setResults([]);
        setIsPending(false);
        currentSearchRef.current += 1;
        return;
      }

      // Only update search term if not composing
      if (!isComposingRef.current) {
        setSearchTerm(value);
      }
    },
    [onBeforeSearch],
  );

  const onCompositionStart = React.useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const onCompositionEnd = React.useCallback(
    (e: React.CompositionEvent<HTMLInputElement>) => {
      isComposingRef.current = false;
      const value = e.currentTarget.value;
      if (value.trim()) {
        setSearchTerm(value);
      }
    },
    [],
  );

  return {
    query,
    debouncedQuery: debouncedSearchTerm,
    setQuery,
    results,
    setResults,
    isPending,
    error,
    onQueryChange,
    onCompositionStart,
    onCompositionEnd,
  };
}
