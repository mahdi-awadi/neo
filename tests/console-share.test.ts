// The PWA share target (Web Share Target Level 2, ADR-0022 addendum): the service worker takes the POSTed
// share, parks it in a device-local cache and answers a 303 to the console; the page takes it after login
// and stages it in the composer. Never sent, never uploaded by the worker (it has no CSRF token).
import { test, expect } from "bun:test";
import { attachWorker, type WorkerScope } from "../src/frontends/web/sw-worker";
import { isShareTarget, shellRule } from "../src/frontends/web/sw-rules";
import { SHARE_CACHE, SHARE_TTL_MS, stashShare, takeShare } from "../src/frontends/web/share";
import { CACHE_PREFIX } from "../src/frontends/web/sw-rules";

const ORIGIN = "http://neo.test";

/** A small CacheStorage: open/keys/delete/match, with put/match/delete/keys on each cache. */
function fakeCaches() {
  const store = new Map<string, Map<string, Response>>();
  const key = (r: Request | string) => new URL(typeof r === "string" ? r : r.url, ORIGIN).href;
  const cache = (n: string) => {
    if (!store.has(n)) store.set(n, new Map());
    const c = store.get(n)!;
    return {
      put: async (r: Request | string, res: Response) => void c.set(key(r), res),
      match: async (r: Request | string) => c.get(key(r))?.clone(),
      delete: async (r: Request | string) => c.delete(key(r)),
      keys: async () => [...c.keys()].map((u) => new Request(u)),
    };
  };
  const caches = {
    open: async (n: string) => cache(n),
    keys: async () => [...store.keys()],
    delete: async (n: string) => store.delete(n),
    has: async (n: string) => store.has(n),
    match: async () => undefined,
  } as unknown as CacheStorage;
  return { caches, store };
}

const png = () => new File([new Uint8Array([137, 80, 78, 71])], "photo 1.png", { type: "image/png" });
const form = (parts: Record<string, string | File>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(parts)) f.append(k, v);
  return f;
};

test("a share is stashed and taken once: files keep name, type and bytes; text fields come back", async () => {
  const { caches } = fakeCaches();
  await stashShare(caches, form({ title: "T", text: "look", url: "https://x.test/a", files: png() }), 1000);
  const got = await takeShare(caches, 2000);
  expect(got?.title).toBe("T");
  expect(got?.text).toBe("look");
  expect(got?.url).toBe("https://x.test/a");
  expect(got?.files).toHaveLength(1);
  expect(got?.files[0]!.name).toBe("photo 1.png");
  expect(got?.files[0]!.type).toBe("image/png");
  expect(new Uint8Array(await got!.files[0]!.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
  expect(await takeShare(caches, 2001)).toBeNull(); // taken: gone
});

test("a share older than the TTL is dropped, and its cache is emptied", async () => {
  const { caches, store } = fakeCaches();
  await stashShare(caches, form({ text: "old" }), 1000);
  expect(await takeShare(caches, 1000 + SHARE_TTL_MS + 1)).toBeNull();
  expect(store.has(SHARE_CACHE)).toBe(false);
});

test("a new share replaces the pending one (no files of the first survive)", async () => {
  const { caches } = fakeCaches();
  await stashShare(caches, form({ text: "first", files: png() }), 1000);
  await stashShare(caches, form({ text: "second" }), 1500);
  const got = await takeShare(caches, 2000);
  expect(got?.text).toBe("second");
  expect(got?.files).toHaveLength(0);
});

test("nothing pending gives null", async () => {
  expect(await takeShare(fakeCaches().caches, 1)).toBeNull();
});

test("the share cache is not an app-shell cache, so activation never deletes a pending share", () => {
  expect(SHARE_CACHE.startsWith(CACHE_PREFIX)).toBe(false);
});

test("isShareTarget: only a same-origin POST to /share", () => {
  const r = (url: string, method = "POST") => ({ url, method });
  expect(isShareTarget(r(`${ORIGIN}/share`), ORIGIN)).toBe(true);
  expect(isShareTarget(r(`${ORIGIN}/share`, "GET"), ORIGIN)).toBe(false);
  expect(isShareTarget(r(`${ORIGIN}/share/x`), ORIGIN)).toBe(false);
  expect(isShareTarget(r(`http://evil.test/share`), ORIGIN)).toBe(false);
  expect(isShareTarget(r("not a url"), ORIGIN)).toBe(false);
  // The shell rule still ignores every non-GET: the share rule is separate.
  expect(shellRule({ url: `${ORIGIN}/share`, method: "POST" }, ORIGIN)).toBe("ignore");
});

function worker() {
  const { caches, store } = fakeCaches();
  const listeners: Record<string, (e: unknown) => void> = {};
  attachWorker({
    location: { origin: ORIGIN, href: `${ORIGIN}/sw.js` },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    caches,
    fetch: async () => new Response("net"),
    addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn),
  } as unknown as WorkerScope);
  async function fetchEvent(request: Request) {
    let responded: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners.fetch!({ request, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => (responded = p) });
    const response = responded ? await responded : undefined;
    await Promise.all(waits);
    return response;
  }
  return { caches, store, fetchEvent };
}

test("the worker answers a share POST with a 303 to the console and parks the share", async () => {
  const w = worker();
  const body = form({ title: "T", text: "hi", files: png() });
  const res = await w.fetchEvent(new Request(`${ORIGIN}/share`, { method: "POST", body }));
  expect(res?.status).toBe(303);
  expect(new URL(res!.headers.get("location")!, ORIGIN).pathname + new URL(res!.headers.get("location")!, ORIGIN).search).toBe("/?share=1");
  const got = await takeShare(w.caches, Date.now());
  expect(got?.text).toBe("hi");
  expect(got?.files[0]!.name).toBe("photo 1.png");
});

test("a share parked while signed out is still there after login (the worker never touches auth)", async () => {
  const w = worker();
  await w.fetchEvent(new Request(`${ORIGIN}/share`, { method: "POST", body: form({ text: "kept" }) }));
  // The page the operator lands on is the login page: it does not take the share. Login redirects to "/".
  expect((await w.caches.has(SHARE_CACHE))).toBe(true);
  expect((await takeShare(w.caches, Date.now()))?.text).toBe("kept");
});

test("a share that cannot be read falls back to the unsupported note, never a blank page", async () => {
  const w = worker();
  const res = await w.fetchEvent(new Request(`${ORIGIN}/share`, { method: "POST", body: "not multipart", headers: { "content-type": "text/plain" } }));
  expect(res?.status).toBe(303);
  expect(res?.headers.get("location")).toContain("share=failed");
});

test("two console tabs cannot both retrieve the same share", async () => {
  const { caches } = fakeCaches();
  await stashShare(caches, form({ text: "once", files: png() }), 1);
  const tabs = await Promise.all([takeShare(caches, 2), takeShare(caches, 2)]);
  expect(tabs.filter(Boolean)).toHaveLength(1);
  expect(tabs.find(Boolean)?.files[0]?.name).toBe("photo 1.png");
  expect(await caches.has(SHARE_CACHE)).toBe(false);
});

const validMeta = { at: 1, title: "", text: "shared", url: "", files: [{ name: "photo 1.png", type: "image/png" }] };
for (const [damage, body] of Object.entries({
  missing: undefined,
  "malformed JSON": "{",
  "null metadata": "null",
  "string timestamp": JSON.stringify({ ...validMeta, at: "1" }),
  "null timestamp": JSON.stringify({ ...validMeta, at: null }),
  "invalid title": JSON.stringify({ ...validMeta, title: false }),
  "invalid text": JSON.stringify({ ...validMeta, text: 42 }),
  "invalid url": JSON.stringify({ ...validMeta, url: null }),
  "invalid file list": JSON.stringify({ ...validMeta, files: {} }),
  "null descriptor": JSON.stringify({ ...validMeta, files: [null] }),
  "invalid name": JSON.stringify({ ...validMeta, files: [{ name: 7, type: "" }] }),
  "missing type": JSON.stringify({ ...validMeta, files: [{ name: "photo.png" }] }),
})) {
  test(`damaged share metadata (${damage}) discards the entire cache`, async () => {
    const { caches } = fakeCaches();
    await stashShare(caches, form({ files: png() }), 1);
    const cache = await caches.open(SHARE_CACHE);
    const meta = "https://share.invalid/meta";
    if (body === undefined) await cache.delete(meta);
    else await cache.put(meta, new Response(body));
    expect(await takeShare(caches, 2)).toBeNull();
    expect(await caches.has(SHARE_CACHE)).toBe(false);
  });
}

test("a failed metadata write removes files already stored and propagates the error", async () => {
  const { caches } = fakeCaches();
  const open = caches.open;
  caches.open = async (name) => {
    const cache = await open(name);
    const put = cache.put;
    cache.put = async (key, response) => {
      if (key === "https://share.invalid/meta") throw new Error("quota exceeded");
      await put(key, response);
    };
    return cache;
  };
  await expect(stashShare(caches, form({ files: png() }), 1)).rejects.toThrow("quota exceeded");
  expect(await caches.has(SHARE_CACHE)).toBe(false);
});

test("incomplete shares are cleared without presenting partial content", async () => {
  const { caches, store } = fakeCaches();
  await stashShare(caches, form({ text: "partial", files: png() }), 1);
  const cache = await caches.open(SHARE_CACHE);
  const [file] = await cache.keys();
  await cache.delete(file!);
  expect(await takeShare(caches, 2)).toBeNull();
  expect(store.has(SHARE_CACHE)).toBe(false);
});
