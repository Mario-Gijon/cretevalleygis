import { useEffect, useState } from "react";
import {
  buildGibsDescribeDomainsUrl,
  gibsDatesAvailableAsOf,
  parseGibsDateCatalog,
} from "@/lib/nasa-gibs";
import type { NasaGibsProductId } from "@/lib/nasa-gibs";
import { appPath } from "@/lib/app-path";

type CachedDates = { expiresAt: number; dates: string[] };
const dateCache = new Map<NasaGibsProductId, CachedDates>();
const CACHE_TTL_MS = 15 * 60 * 1000;

function datesAvailableAsOfToday(dates: string[]): string[] {
  const todayUtc = new Date().toISOString().slice(0, 10);
  return gibsDatesAvailableAsOf(dates, todayUtc);
}

export type NasaDateAvailability = {
  productId: NasaGibsProductId;
  dates: string[];
  loading: boolean;
  error: boolean;
  catalogEmpty: boolean;
  refresh: () => void;
};

export function useNasaGibsDates(productId: NasaGibsProductId, enabled: boolean): NasaDateAvailability {
  const cachedDates = datesAvailableAsOfToday(dateCache.get(productId)?.dates ?? []);
  const [dateResult, setDateResult] = useState<{ productId: NasaGibsProductId; dates: string[] }>(() => ({
    productId,
    dates: cachedDates,
  }));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const dates = dateResult.productId === productId
    ? dateResult.dates
    : cachedDates;

  useEffect(() => {
    const cached = dateCache.get(productId);
    const safeCachedDates = datesAvailableAsOfToday(cached?.dates ?? []);
    if (!enabled) {
      setDateResult({ productId, dates: safeCachedDates });
      setLoading(false);
      setError(false);
      return;
    }
    if (cached && cached.expiresAt > Date.now() && revision === 0 && safeCachedDates.length === cached.dates.length) {
      setDateResult({ productId, dates: safeCachedDates });
      setLoading(false);
      setError(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 12_000);
    setLoading(true);
    setError(false);
    setDateResult({ productId, dates: safeCachedDates });
    const absoluteUrl = buildGibsDescribeDomainsUrl(productId);
    const url = appPath(`/gibs-metadata?${new URL(absoluteUrl).searchParams.toString()}`);

    void fetch(url, { signal: controller.signal, headers: { Accept: "application/xml, text/xml" } })
      .then(async (response) => {
        if (!response.ok) throw new Error(`NASA GIBS responded with ${response.status}`);
        // GIBS may publish the next UTC day early. The observation calendar
        // must only offer dates that have actually begun in UTC.
        const catalog = parseGibsDateCatalog(await response.text());
        if (!catalog.valid) throw new Error("NASA GIBS returned an invalid temporal catalog");
        const parsedDates = datesAvailableAsOfToday(catalog.dates);
        dateCache.set(productId, { dates: parsedDates, expiresAt: Date.now() + CACHE_TTL_MS });
        setDateResult({ productId, dates: parsedDates });
        setError(false);
      })
      .catch(() => {
        if (active && (!controller.signal.aborted || timedOut)) setError(true);
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [enabled, productId, revision]);

  const matchesRequestedProduct = dateResult.productId === productId;
  const currentError = matchesRequestedProduct && error;
  const currentLoading = enabled && (loading || !matchesRequestedProduct);
  return {
    productId,
    dates,
    loading: currentLoading,
    error: currentError,
    catalogEmpty: !currentLoading && !currentError && dates.length === 0,
    refresh: () => setRevision((value) => value + 1),
  };
}
