import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api, type Item } from "./api";
import { searchMore, type SearchResults } from "./hub";

/** Typing has stopped for good, so it is worth asking Hub. */
const SETTLED_MS = 600;
/** Shorter searches match too much of Hub to be worth a call. */
const MIN_HUB_LENGTH = 3;
const HUB_STALE_MS = 5 * 60000;

/** What is still to come goes first, soonest first; then the past, latest first. */
function byDate(a: Item, b: Item) {
  const now = Date.now();
  const at = (item: Item) => Date.parse(item.scheduledStart ?? "") || 0;
  const [first, second] = [at(a), at(b)];
  if (first >= now !== second >= now) {
    return first >= now ? -1 : 1;
  }
  return first >= now ? first - second : second - first;
}

/**
 * A search as it is typed: Pedirr's own copy answers at once, the previous results stay until it
 * does, and the events the copy lacks are added from Hub once typing stops.
 */
export function useCatalogSearch(query: string) {
  const local = useQuery({
    queryKey: ["search", query],
    queryFn: () => api<SearchResults>(`/catalog/search?q=${encodeURIComponent(query)}`),
    enabled: query !== "",
    placeholderData: keepPreviousData,
  });
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query), SETTLED_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const { similar = false, limited = [] } = local.data ?? {};
  // With more matching events than fit already, Hub would only repeat them.
  const wanted =
    query.length >= MIN_HUB_LENGTH &&
    !local.isPending &&
    !local.isPlaceholderData &&
    (similar || !limited.includes("event"));
  const more = useQuery({
    queryKey: ["search-more", query],
    queryFn: ({ signal }) => searchMore(query, signal),
    enabled: wanted && settled === query,
    staleTime: HUB_STALE_MS,
    retry: false,
  });
  const results = useMemo(() => {
    const own = local.data?.results ?? [];
    const known = new Set(own.map((item) => item.id));
    const extra = (more.data ?? []).filter((item) => !known.has(item.id)).sort(byDate);
    // Hub's match the words, so they go before names that only resemble them.
    return similar ? [...extra, ...own] : [...own, ...extra];
  }, [local.data, more.data, similar]);
  return {
    results,
    limited,
    /** Only names that resemble the search were found. */
    similar: similar && !more.data?.length && results.length > 0,
    local,
    more,
    searchingMore: wanted && (more.isPending || (more.isFetching && !more.data)),
  };
}
