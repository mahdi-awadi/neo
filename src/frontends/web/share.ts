// The PWA share target's device-local stash (ADR-0022 addendum). The service worker parks the POSTed share
// here; the console page takes it once the operator is signed in. It is a Cache API cache named
// `neo-share-v1` — NOT `neo-shell-*`, which the worker deletes on activation. One pending share at a time
// (a new one replaces the old), and it expires. The stash never leaves the device and is never uploaded here:
// the page stages the files through the same /upload path as the paperclip, with its session and CSRF token.
// Pure over a CacheStorage, so it is unit-tested with a fake.

export const SHARE_CACHE = "neo-share-v1";
/** How long a parked share waits for the operator to sign in and open the console. */
export const SHARE_TTL_MS = 60 * 60 * 1000;

// Cache keys only need to be distinct http(s) URLs; this host never resolves (nothing is fetched).
const META = "https://share.invalid/meta";
const fileKey = (i: number) => `https://share.invalid/file/${i}`;

interface Meta {
  at: number;
  title: string;
  text: string;
  url: string;
  files: { name: string; type: string }[];
}
export interface Share {
  title: string;
  text: string;
  url: string;
  files: File[];
}

function isMeta(value: unknown): value is Meta {
  if (!value || typeof value !== "object") return false;
  const { at, title, text, url, files } = value as Partial<Meta>;
  return Number.isFinite(at) && typeof title === "string" && typeof text === "string" &&
    typeof url === "string" && Array.isArray(files) &&
    files.every(f => f !== null && typeof f === "object" &&
      typeof f.name === "string" && typeof f.type === "string");
}

const field = (form: FormData, k: string): string => {
  const v = form.get(k);
  return typeof v === "string" ? v : "";
};

// Serialize the service worker and console tabs while replacing or consuming a share.
function exclusive<T>(run: () => Promise<T>): Promise<T> {
  return globalThis.navigator?.locks ? navigator.locks.request(SHARE_CACHE, run) : run();
}

/** Park a share, replacing any pending one. */
export function stashShare(caches: CacheStorage, form: FormData, now: number): Promise<void> {
  return exclusive(async () => {
    await caches.delete(SHARE_CACHE);
    const cache = await caches.open(SHARE_CACHE);
    try {
      const files = form.getAll("files").filter((f): f is File => typeof f !== "string" && f.size > 0);
      const meta: Meta = {
        at: now, title: field(form, "title"), text: field(form, "text"), url: field(form, "url"),
        files: files.map(f => ({ name: f.name, type: f.type })),
      };
      for (const [i, f] of files.entries()) await cache.put(fileKey(i), new Response(f));
      await cache.put(META, Response.json(meta));
    } catch (error) {
      await caches.delete(SHARE_CACHE);
      throw error;
    }
  });
}

/** Take a complete, fresh share once. Clean up expired and damaged entries too. */
export function takeShare(caches: CacheStorage, now: number): Promise<Share | null> {
  return exclusive(async () => {
    if (!(await caches.has(SHARE_CACHE))) return null;
    const cache = await caches.open(SHARE_CACHE);
    const hit = await cache.match(META);
    if (!hit) {
      await caches.delete(SHARE_CACHE);
      return null;
    }
    // Only the reader that claims the metadata owns cleanup.
    if (!(await cache.delete(META))) return null;
    try {
      const meta: unknown = await hit.json().catch(() => null);
      if (!isMeta(meta)) return null;
      const age = now - meta.at;
      if (!(age >= 0 && age <= SHARE_TTL_MS)) return null;
      const files: File[] = [];
      for (const [i, m] of meta.files.entries()) {
        const res = await cache.match(fileKey(i));
        if (!res) return null;
        files.push(new File([await res.blob()], m.name, { type: m.type }));
      }
      return { title: meta.title, text: meta.text, url: meta.url, files };
    } finally {
      await caches.delete(SHARE_CACHE);
    }
  });
}
