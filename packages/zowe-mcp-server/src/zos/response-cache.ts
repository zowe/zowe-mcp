/*
 * This program and the accompanying materials are made available under the terms of the
 * Eclipse Public License v2.0 which accompanies this distribution, and is available at
 * https://www.eclipse.org/legal/epl-v20.html
 *
 * SPDX-License-Identifier: EPL-2.0
 *
 * Copyright Contributors to the Zowe Project.
 *
 */

/**
 * Generic in-memory cache for backend response get-or-fetch usage.
 *
 * Used by the tool layer to cache backend results (e.g. listDatasets, listMembers,
 * and future operations) so repeated calls with the same parameters do not hit the
 * backend. The cache is backend-agnostic: the caller builds the key and provides
 * the fetch function.
 *
 * **Where the cache is stored**: In process memory only (LRU). It is not persisted
 * to disk. Each call to createResponseCache() returns a new, empty cache. When
 * the server is created with createServer(), it creates one cache per server
 * instance (or uses an injected ResponseCache). So every new server process or
 * createServer() call starts with an empty cache unless you pass a pre-created
 * ResponseCache. Tests can pass responseCache: createResponseCache() to
 * guarantee an empty cache for that server.
 */

import { LRUCache } from 'lru-cache';

/** Default TTL for cache entries: 10 minutes. */
export const DEFAULT_RESPONSE_CACHE_TTL_MS = 600_000;

/** Default max cache size: 1 GB. */
export const DEFAULT_RESPONSE_CACHE_MAX_BYTES = 1_073_741_824;

/** Options for the response cache. */
export interface ResponseCacheOptions {
  /** TTL per entry in milliseconds. Default: 10 minutes. */
  ttlMs?: number;
  /** Max total size in bytes. Default: 1 GB. */
  maxSizeBytes?: number;
}

/**
 * A cache that returns the value for a key, or runs the provided fetch function
 * on miss, stores the result, and returns it. Supports scope-based invalidation
 * and explicit set for updates after mutations.
 */
export interface ResponseCache {
  /**
   * Returns the cached value for the key, or runs `fetch()` on miss, stores the result, and returns it.
   * When `scopes` is provided, the key is registered under those scopes for later invalidation.
   */
  getOrFetch<T extends object>(
    key: string,
    fetch: () => Promise<T>,
    scopes?: string[]
  ): Promise<T>;

  /**
   * Stores a value for the key and optionally registers it under the given scopes.
   */
  set(key: string, value: object, scopes?: string[]): void;

  /**
   * Deletes all cache keys that were registered under the given scope.
   */
  invalidateScope(scopeKey: string): void;

  /**
   * Deletes all cache keys that were registered under a scope that starts with the given prefix.
   * Use it when an operation changes resources whose names are not known.
   */
  invalidateScopePrefix(scopePrefix: string): void;
}

/**
 * Creates a generic response cache with the given options.
 * Callers build the key and pass a fetch function; the cache only handles get/set, TTL, and size.
 */
export function createResponseCache(options?: ResponseCacheOptions): ResponseCache {
  const ttlMs = options?.ttlMs ?? DEFAULT_RESPONSE_CACHE_TTL_MS;
  const maxSizeBytes = options?.maxSizeBytes ?? DEFAULT_RESPONSE_CACHE_MAX_BYTES;

  const cache = new LRUCache<string, object>({
    maxSize: maxSizeBytes,
    sizeCalculation: (value: object) => Buffer.byteLength(JSON.stringify(value), 'utf8'),
    ttl: ttlMs,
  });

  /** Scope key -> set of cache keys registered under that scope. */
  const scopeToKeys = new Map<string, Set<string>>();
  /** Cache key -> set of scope keys it is registered under (for cleanup on set/invalidate). */
  const keyToScopes = new Map<string, Set<string>>();

  function registerKey(key: string, scopes: string[]): void {
    if (scopes.length === 0) return;
    // Remove key from any previous scope registration so we don't double-register
    const prev = keyToScopes.get(key);
    if (prev) {
      for (const s of prev) {
        scopeToKeys.get(s)?.delete(key);
      }
      keyToScopes.delete(key);
    }
    const scopeSet = new Set<string>(scopes);
    keyToScopes.set(key, scopeSet);
    for (const scopeKey of scopes) {
      let keys = scopeToKeys.get(scopeKey);
      if (!keys) {
        keys = new Set();
        scopeToKeys.set(scopeKey, keys);
      }
      keys.add(key);
    }
  }

  function set(key: string, value: object, scopes?: string[]): void {
    cache.set(key, value);
    if (scopes?.length) {
      registerKey(key, scopes);
    }
  }

  return {
    async getOrFetch<T extends object>(
      key: string,
      fetchFn: () => Promise<T>,
      scopes?: string[]
    ): Promise<T> {
      const cached = cache.get(key);
      if (cached !== undefined) {
        return cached as T;
      }
      const value = await fetchFn();
      set(key, value, scopes);
      return value;
    },

    set(key: string, value: object, scopes?: string[]): void {
      set(key, value, scopes);
    },

    invalidateScopePrefix(scopePrefix: string): void {
      for (const scopeKey of [...scopeToKeys.keys()]) {
        if (scopeKey.startsWith(scopePrefix)) {
          this.invalidateScope(scopeKey);
        }
      }
    },

    invalidateScope(scopeKey: string): void {
      const keys = scopeToKeys.get(scopeKey);
      if (!keys) return;
      for (const key of keys) {
        cache.delete(key);
        const scopes = keyToScopes.get(key);
        if (scopes) {
          for (const s of scopes) {
            scopeToKeys.get(s)?.delete(key);
          }
          keyToScopes.delete(key);
        }
      }
      scopeToKeys.delete(scopeKey);
    },
  };
}

// --- Generic cache key builder ---

/**
 * Builds a stable cache key from a prefix and a set of key-value parameters.
 * Keys are sorted so the same logical params always produce the same key.
 * Undefined values are serialized as empty string.
 *
 * @param prefix - Operation or scope name (e.g. 'listDatasets', 'listMembers').
 * @param params - Key-value pairs; order does not matter, keys are sorted.
 */
export function buildCacheKey(prefix: string, params: Record<string, string | undefined>): string {
  const canonical = Object.fromEntries(
    Object.entries(params)
      .map(([k, v]) => [k, v ?? ''] as const)
      .sort(([a], [b]) => a.localeCompare(b))
  );
  return `${prefix}\x01${JSON.stringify(canonical)}`;
}

// --- Scope builders for invalidation ---

/** Scope for all listDatasets keys for a system. */
/** Prefix of all scopes of one system: the system scope, and the data set and member scopes. */
export function buildScopePrefixesForSystem(systemId: string): string[] {
  return [`system:${systemId}`, `dsn:${systemId}:`, `member:${systemId}:`];
}

export function buildScopeSystem(systemId: string): string {
  return `system:${systemId}`;
}

/** Scope for listMembers, readDataset, and searchInDataset keys for a dataset. */
export function buildScopeDsn(systemId: string, dsn: string): string {
  return `dsn:${systemId}:${dsn}`;
}

/** Scope for a single readDataset (system + dsn + member). */
export function buildScopeMember(systemId: string, dsn: string, member: string): string {
  return `member:${systemId}:${dsn}:${member}`;
}

// --- Cache-or-fetch helper ---

/**
 * Runs `fetch()` through the cache when available, or directly when cache is disabled.
 * Eliminates the repeated `cache ? cache.getOrFetch(...) : fetch()` ternary at call sites.
 */
export async function withCache<T extends object>(
  cache: ResponseCache | undefined,
  key: string,
  fetch: () => Promise<T>,
  scopes?: string[]
): Promise<T> {
  if (cache) {
    return cache.getOrFetch(key, fetch, scopes);
  }
  return fetch();
}
