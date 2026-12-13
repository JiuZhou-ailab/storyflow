// input: Active source key, optional external cache, and async loader callback
// output: Cached item value, loading/error state, and own-key cache lookup helpers
// pos: Shared async file-backed preview loader preventing falsy-hit loops and stale overwrites

import { useEffect, useMemo, useRef, useState } from 'react'

/** Read an own property from a string-keyed record without hitting Object.prototype. */
export function getOwnRecordValue<T>(record: Record<string, T> | undefined, key: string | undefined): T | undefined {
  if (!record || !key) return undefined
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export interface UseCachedSrcLoaderOptions<TValue, TRaw = TValue> {
  /** Whether loading should run when the active key is uncached. Defaults to true. */
  enabled?: boolean
  /** Current item source key to resolve and load. */
  src: string | undefined
  /** Optional external cache entries that take precedence over internally loaded entries. */
  externalCache?: Record<string, TValue>
  /** Async loader invoked on cache miss. */
  load?: (src: string) => Promise<TRaw>
  /** Optional transform applied before storing loaded data in the internal cache. */
  transform?: (raw: TRaw) => TValue
  /** Fallback error message when a rejected value is not an Error instance. */
  fallbackError: string
}

export function useCachedSrcLoader<TValue, TRaw = TValue>({
  enabled = true,
  src,
  externalCache,
  load,
  transform,
  fallbackError,
}: UseCachedSrcLoaderOptions<TValue, TRaw>) {
  const [internalCache, setInternalCache] = useState<Record<string, TValue>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const cache = useMemo(() => {
    if (!externalCache) return internalCache
    return { ...internalCache, ...externalCache }
  }, [internalCache, externalCache])

  const cacheRef = useRef(cache)
  cacheRef.current = cache

  const transformRef = useRef(transform)
  transformRef.current = transform

  const activeValue = getOwnRecordValue(cache, src)
  const hasActiveCache = activeValue !== undefined

  useEffect(() => {
    if (!enabled || !src) {
      setLoading(false)
      setError(null)
      return
    }
    if (hasActiveCache) {
      setLoading(false)
      setError(null)
      return
    }
    if (!load) {
      setLoading(false)
      setError(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)

    load(src)
      .then((raw) => {
        if (cancelled) return
        const value = transformRef.current ? transformRef.current(raw) : (raw as unknown as TValue)
        setInternalCache((prev) => ({ ...prev, [src]: value }))
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : fallbackError)
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [enabled, src, hasActiveCache, load, fallbackError])

  return {
    cache,
    cacheRef,
    activeValue,
    loading,
    error,
    setInternalCache,
  }
}
