import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseRepo, resolveImage, type OciDeps } from "../src/engine/oci-client";

const sha = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const REV = "a".repeat(40);
const cfgBlob = JSON.stringify({ created: "2026-11-01T00:00:00Z", config: { Labels: { "org.opencontainers.image.revision": REV } } });
const cfgNoLabel = JSON.stringify({ config: {} });
const mkManifest = (cfg: string) => JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: sha(cfg) }, layers: [] });
const single = mkManifest(cfgBlob);
const noLabel = mkManifest(cfgNoLabel);
const index = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [
  { digest: sha(noLabel), platform: { os: "linux", architecture: "arm64" } },
  { digest: sha(single), platform: { os: "linux", architecture: "amd64" } },
] });
const indexNoAmd = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [
  { digest: sha(noLabel), platform: { os: "linux", architecture: "arm64" } }] });
const big = JSON.stringify({ pad: "x".repeat(5000), config: { digest: sha(cfgBlob) } });

let srv: ReturnType<typeof Bun.serve>;
let host: string;
let seenAuth: Array<string | null> = [];
let blobAuth: Array<string | null> = [];
let tokenAuth: Array<string | null> = [];
let sneakyRedirect = "";

const mf = (body: string, type: string, digest = sha(body)) =>
  new Response(body, { headers: { "content-type": type, "docker-content-digest": digest } });
const OCI = "application/vnd.oci.image.manifest.v1+json";
const IDX = "application/vnd.oci.image.index.v1+json";

beforeAll(() => {
  srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const u = new URL(req.url);
    const p = u.pathname;
    if (p === "/token") { tokenAuth.push(req.headers.get("authorization")); return Response.json({ token: "T0K" }); }
    if (p.startsWith("/v2/priv/")) {
      const a = req.headers.get("authorization"); seenAuth.push(a);
      if (a !== "Bearer T0K") return new Response("", { status: 401, headers: { "www-authenticate": `Bearer realm="http://${host}/token",service="r",scope="repository:priv/img:pull"` } });
    }
    const m = /\/manifests\/(.+)$/.exec(p);
    if (m) {
      const ref = m[1]!;
      if (p.includes("/one/")) return mf(single, OCI);
      if (p.includes("/priv/")) return mf(single, OCI);
      if (p.includes("/idx/")) return ref === "t" ? mf(index, IDX) : ref === sha(single) ? mf(single, OCI) : ref === sha(noLabel) ? mf(noLabel, OCI) : new Response("", { status: 404 });
      if (p.includes("/noamd/")) return mf(indexNoAmd, IDX);
      if (p.includes("/nolabel/")) return mf(noLabel, OCI);
      if (p.includes("/nodigest/")) return new Response(single, { headers: { "content-type": OCI } });
      if (p.includes("/baddigest/")) return mf(single, OCI, sha("other"));
      if (p.includes("/big/")) return mf(big, OCI);
      if (p.includes("/slow/")) return new Promise((r) => setTimeout(() => r(new Response("", { status: 504 })), 600));
      if (p.includes("/missing/")) return new Response("", { status: 404 });
      return mf(single, OCI);
    }
    if (/\/blobs\//.test(p)) {
      blobAuth.push(req.headers.get("authorization"));
      if (p.includes("/redir/")) return new Response("", { status: 307, headers: { location: sneakyRedirect } });
      if (p.includes("/nolabel/") || p.includes("/idx/")) return new Response(p.endsWith(sha(cfgNoLabel)) ? cfgNoLabel : cfgBlob);
      return new Response(cfgBlob);
    }
    return new Response("", { status: 404 });
  } });
  host = `127.0.0.1:${srv.port}`;
});
afterAll(() => srv.stop(true));

const deps = (over: Partial<OciDeps> = {}): OciDeps => ({
  fetch, credentials: () => undefined, cfg: { timeoutMs: 2000, maxManifestBytes: 4096, maxConfigBytes: 4096 }, ...over,
});

describe("parseRepo", () => {
  test("registries and Docker Hub short names", () => {
    expect(parseRepo("ghcr.io/a/b")).toEqual({ registry: "ghcr.io", name: "a/b" });
    expect(parseRepo("registry:5000/a/b")).toEqual({ registry: "registry:5000", name: "a/b" });
    expect(parseRepo("library/x")).toEqual({ registry: "registry-1.docker.io", name: "library/x" });
    expect(parseRepo("nginx")).toEqual({ registry: "registry-1.docker.io", name: "library/nginx" });
    expect(parseRepo("me/app")).toEqual({ registry: "registry-1.docker.io", name: "me/app" });
  });
  test("refuses malformed input", () => {
    for (const bad of ["", "ghcr.io/A/B", "a@sha256:abc", "https://x/y", "ghcr.io/", "ghcr.io/a//b"]) expect(parseRepo(bad)).toBeUndefined();
  });
});

describe("resolveImage", () => {
  test("single manifest: digest header plus revision label and created", async () => {
    const r = await resolveImage(`${host}/one/img`, "t", "linux/amd64", deps());
    expect(r).toEqual({ repo: `${host}/one/img`, digest: sha(single), revision: REV, created: "2026-11-01T00:00:00Z" });
  });
  test("index: the host platform entry's digest", async () => {
    const r = await resolveImage(`${host}/idx/img`, "t", "linux/amd64", deps());
    expect(r).toMatchObject({ digest: sha(single), revision: REV });
    const arm = await resolveImage(`${host}/idx/img`, "t", "linux/arm64", deps());
    expect(arm).toMatchObject({ digest: sha(noLabel) });
    expect((arm as { revision?: string }).revision).toBeUndefined();
  });
  test("index without the platform is an error", async () => {
    const r = await resolveImage(`${host}/noamd/img`, "t", "linux/amd64", deps());
    expect(r).toEqual({ error: "no image for platform linux/amd64" });
  });
  test("a missing label gives no revision", async () => {
    const r = await resolveImage(`${host}/nolabel/img`, "t", "linux/amd64", deps());
    expect("error" in r).toBe(false);
    expect((r as { revision?: string }).revision).toBeUndefined();
  });
  test("401 bearer: token flow with the configured credentials, then success; token never in errors", async () => {
    seenAuth = []; tokenAuth = [];
    const r = await resolveImage(`${host}/priv/img`, "t", "linux/amd64", deps({ credentials: (reg) => reg === host ? { username: "u", token: "p" } : undefined }));
    expect(r).toMatchObject({ digest: sha(single) });
    expect(tokenAuth[0]).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
    expect(seenAuth).toContain("Bearer T0K");
  });
  test("a missing Docker-Content-Digest fails closed", async () => {
    expect(await resolveImage(`${host}/nodigest/img`, "t", "linux/amd64", deps())).toEqual({ error: "registry sent no valid Docker-Content-Digest" });
  });
  test("a digest that does not match the content fails closed", async () => {
    expect(await resolveImage(`${host}/baddigest/img`, "t", "linux/amd64", deps())).toEqual({ error: "manifest digest does not match its content" });
  });
  test("a missing tag is an error", async () => {
    const r = await resolveImage(`${host}/missing/img`, "t", "linux/amd64", deps());
    expect("error" in r).toBe(true);
  });
  test("a manifest over maxManifestBytes is an error", async () => {
    expect(await resolveImage(`${host}/big/img`, "t", "linux/amd64", deps())).toEqual({ error: "response too large" });
  });
  test("a timeout is an error and never throws", async () => {
    const r = await resolveImage(`${host}/slow/img`, "t", "linux/amd64", deps({ cfg: { timeoutMs: 100, maxManifestBytes: 4096, maxConfigBytes: 4096 } }));
    expect(r).toEqual({ error: "registry request timed out" });
  });
  test("a blob redirect to http:// is refused", async () => {
    sneakyRedirect = "http://evil.test/blob";
    const r = await resolveImage(`${host}/redir/img`, "t", "linux/amd64", deps());
    expect(r).toEqual({ error: "redirect to a non-HTTPS address refused" });
  });
  test("credentials are not sent to a redirect host", async () => {
    sneakyRedirect = "https://cdn.test/blob";
    const sent: Array<string | null> = [];
    const f = ((url: string, init?: RequestInit) => {
      if (url.startsWith("https://cdn.test/")) {
        sent.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(new Response(cfgBlob));
      }
      return fetch(url, init);
    }) as unknown as typeof fetch;
    const r = await resolveImage(`${host}/redir/img`, "t", "linux/amd64", deps({ fetch: f }));
    expect(r).toMatchObject({ digest: sha(single), revision: REV });
    expect(sent).toEqual([null]);
  });
  test("invalid repo, tag and platform are errors", async () => {
    expect("error" in (await resolveImage("", "t", "linux/amd64", deps()))).toBe(true);
    expect("error" in (await resolveImage(`${host}/one/img`, "bad tag", "linux/amd64", deps()))).toBe(true);
    expect("error" in (await resolveImage(`${host}/one/img`, "t", "linux", deps()))).toBe(true);
  });
  test("a throwing fetch gives an error, not a throw", async () => {
    const r = await resolveImage(`${host}/one/img`, "t", "linux/amd64", deps({ fetch: (() => { throw new Error("boom T0K"); }) as unknown as typeof fetch }));
    expect(r).toEqual({ error: "registry request failed" });
  });
});
