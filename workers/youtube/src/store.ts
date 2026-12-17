// Small string cache for resolved streams and preprocessed player scripts.
// Uses the KV namespace when it is bound, otherwise the per-colo Cache API, so the
// Worker works without any extra infrastructure and gets faster once KV is bound.

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StoreEnv {
  /** Optional KV namespace for the player and stream caches. */
  YOUTUBE_CACHE?: KvLike;
}

export interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

const cacheKey = (key: string) => new Request(`https://store.invalid/${encodeURIComponent(key)}`);

export function createStore(env: StoreEnv): Store {
  const kv = env.YOUTUBE_CACHE;
  if (kv) {
    return {
      get: (key) => kv.get(key),
      // KV needs at least 60 seconds of TTL.
      put: (key, value, ttl) => kv.put(key, value, { expirationTtl: Math.max(60, ttl) }),
      delete: (key) => kv.delete(key),
    };
  }
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) {
    const memory = new Map<string, { value: string; expires: number }>();
    return {
      get: async (key) => {
        const hit = memory.get(key);
        return hit && hit.expires > Date.now() ? hit.value : null;
      },
      put: async (key, value, ttl) =>
        void memory.set(key, { value, expires: Date.now() + ttl * 1000 }),
      delete: async (key) => void memory.delete(key),
    };
  }
  return {
    get: async (key) => (await (await cache.match(cacheKey(key)))?.text()) ?? null,
    put: (key, value, ttl) =>
      cache.put(
        cacheKey(key),
        new Response(value, { headers: { "Cache-Control": `public, max-age=${ttl}` } }),
      ),
    delete: async (key) => void (await cache.delete(cacheKey(key))),
  };
}
