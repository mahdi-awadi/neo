/**
 * Image identity before the card (W5, ADR-0096; spec §3.5, §8.2). A small OCI distribution client on `fetch`:
 * the anonymous or basic bearer-token flow, a manifest by tag (index, OCI and Docker media types), the host
 * platform's entry of an index, then the config blob for the `org.opencontainers.image.revision` label.
 * Fail closed: a missing or mismatched digest, an oversize body, a timeout or a bad redirect is an `{ error }`.
 * Never throws and never logs; a token or credential appears in no error text.
 */
import { createHash } from "node:crypto";
import type { OciCfg } from "./deploy-cfg";

export interface ResolvedImage { repo: string; digest: string; revision?: string; created?: string }
export interface OciDeps {
  fetch: typeof fetch;
  credentials: (registry: string) => { username: string; token: string } | undefined;
  cfg: OciCfg;
}

const HUB = "registry-1.docker.io";
const REVISION_LABEL = "org.opencontainers.image.revision";
const MAX_REDIRECTS = 3;
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const INDEX_TYPES = new Set(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]);
const NAME_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** `ghcr.io/a/b` -> registry + name; a first part without `.`, `:` or `localhost` is a Docker Hub namespace. */
export function parseRepo(repo: string): { registry: string; name: string } | undefined {
  const r = repo.trim();
  if (!r || r.includes("@") || r.includes("://")) return undefined;
  const parts = r.split("/");
  let registry = HUB;
  let rest = parts;
  const first = parts[0] ?? "";
  if (parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    registry = first.toLowerCase();
    rest = parts.slice(1);
  }
  if (!HOST_RE.test(registry)) return undefined;
  if (registry === HUB && rest.length === 1) rest = ["library", ...rest];
  const name = rest.join("/");
  if (!NAME_RE.test(name)) return undefined;
  return { registry, name };
}

const isLoopback = (host: string): boolean => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
const schemeFor = (host: string): string => (isLoopback(host) ? "http" : "https");
const sha256 = (b: Uint8Array): string => `sha256:${createHash("sha256").update(b).digest("hex")}`;

class OciError extends Error {}
const fail = (msg: string): never => { throw new OciError(msg); };

interface Got { status: number; headers: Headers; body: Uint8Array }

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > max) { await res.body?.cancel().catch(() => undefined); return fail("response too large"); }
  if (!res.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); return fail("response too large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** One GET with manual redirects. `auth` goes only to the first (registry) host; a redirect must be HTTPS. */
async function get(d: OciDeps, url: string, headers: Record<string, string>, max: number): Promise<Got> {
  let cur = url;
  let hdrs = headers;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await d.fetch(cur, { headers: hdrs, redirect: "manual", signal: AbortSignal.timeout(d.cfg.timeoutMs) });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      const loc = res.headers.get("location");
      if (!loc) return fail("redirect without a location");
      const next = new URL(loc, cur);
      if (next.protocol !== "https:") return fail("redirect to a non-HTTPS address refused");
      if (next.host !== new URL(cur).host) { const { authorization: _a, Authorization: _b, ...rest } = hdrs; hdrs = rest; }
      cur = next.toString();
      continue;
    }
    return { status: res.status, headers: res.headers, body: await readCapped(res, max) };
  }
  return fail("too many redirects");
}

function parseChallenge(h: string | null): { scheme: string; params: Record<string, string> } | undefined {
  if (!h) return undefined;
  const m = /^\s*(\w+)\s*(.*)$/.exec(h);
  if (!m) return undefined;
  const params: Record<string, string> = {};
  for (const p of (m[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)) params[p[1]!] = p[2]!;
  return { scheme: (m[1] ?? "").toLowerCase(), params };
}

async function fetchToken(d: OciDeps, registry: string, params: Record<string, string>, name: string): Promise<string> {
  const realm = params.realm ? new URL(params.realm) : fail("no token realm");
  const ok = realm.protocol === "https:" || (isLoopback(registry) && realm.host === registry);
  if (!ok) fail("token realm must be HTTPS");
  const q = new URLSearchParams();
  if (params.service) q.set("service", params.service);
  q.set("scope", params.scope ?? `repository:${name}:pull`);
  const cred = d.credentials(registry);
  const headers: Record<string, string> = {};
  if (cred) headers.authorization = `Basic ${Buffer.from(`${cred.username}:${cred.token}`).toString("base64")}`;
  const sep = realm.search ? "&" : "?";
  const r = await get(d, `${realm.toString()}${sep}${q.toString()}`, headers, d.cfg.maxManifestBytes);
  if (r.status !== 200) return fail(`token request refused (${r.status})`);
  let j: { token?: unknown; access_token?: unknown };
  try { j = JSON.parse(new TextDecoder().decode(r.body)); } catch { return fail("token response is not JSON"); }
  const t = typeof j.token === "string" && j.token ? j.token : typeof j.access_token === "string" ? j.access_token : "";
  return t || fail("token response has no token");
}

/** A registry session: tries anonymous, then answers one challenge (bearer or basic) and reuses the header. */
function session(d: OciDeps, registry: string, name: string) {
  let auth: string | undefined;
  return async (path: string, accept: string | undefined, max: number): Promise<Got> => {
    const url = `${schemeFor(registry)}://${registry}/v2/${name}/${path}`;
    const mk = (): Record<string, string> => ({ ...(accept ? { accept } : {}), ...(auth ? { authorization: auth } : {}) });
    let r = await get(d, url, mk(), max);
    if (r.status === 401 && !auth) {
      const ch = parseChallenge(r.headers.get("www-authenticate"));
      if (ch?.scheme === "bearer") auth = `Bearer ${await fetchToken(d, registry, ch.params, name)}`;
      else if (ch?.scheme === "basic") {
        const c = d.credentials(registry);
        if (!c) return fail("registry needs credentials and none are configured");
        auth = `Basic ${Buffer.from(`${c.username}:${c.token}`).toString("base64")}`;
      } else return fail("registry sent an unsupported auth challenge");
      r = await get(d, url, mk(), max);
    }
    return r;
  };
}

interface Manifest {
  mediaType?: string; config?: { digest?: string };
  manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string; variant?: string } }>;
}

function parseJson<T>(b: Uint8Array, what: string): T {
  try { return JSON.parse(new TextDecoder().decode(b)) as T; } catch { return fail(`${what} is not JSON`); }
}

/** The manifest body must hash to the digest the registry claims (and to the one we asked for, by digest). */
function checkedDigest(got: Got, asked?: string): string {
  if (got.status !== 200) fail(`manifest not found or refused (${got.status})`);
  const header = got.headers.get("docker-content-digest");
  if (!header || !DIGEST_RE.test(header)) fail("registry sent no valid Docker-Content-Digest");
  const real = sha256(got.body);
  if (header !== real) fail("manifest digest does not match its content");
  if (asked && asked !== real) fail("manifest digest does not match the one requested");
  return real;
}

function wantPlatform(p: string): { os: string; arch: string; variant?: string } {
  const [os, arch, variant] = p.split("/");
  if (!os || !arch) return fail("platform must be os/arch");
  return { os, arch, ...(variant ? { variant } : {}) };
}

export async function resolveImage(repo: string, tag: string, platform: string, d: OciDeps): Promise<ResolvedImage | { error: string }> {
  try {
    const parsed = parseRepo(repo) ?? fail(`not a valid image repository: ${repo}`);
    if (!TAG_RE.test(tag)) fail("not a valid image tag");
    const want = wantPlatform(platform);
    const call = session(d, parsed.registry, parsed.name);

    const top = await call(`manifests/${tag}`, ACCEPT, d.cfg.maxManifestBytes);
    let digest = checkedDigest(top);
    let m = parseJson<Manifest>(top.body, "manifest");
    const type = top.headers.get("content-type")?.split(";")[0]?.trim() ?? m.mediaType ?? "";
    if (INDEX_TYPES.has(type) || (Array.isArray(m.manifests) && !m.config)) {
      const entry = (m.manifests ?? []).find((e) => e.platform?.os === want.os && e.platform?.architecture === want.arch
        && (!want.variant || e.platform?.variant === want.variant));
      if (!entry?.digest || !DIGEST_RE.test(entry.digest)) return { error: `no image for platform ${platform}` };
      const sub = await call(`manifests/${entry.digest}`, ACCEPT, d.cfg.maxManifestBytes);
      digest = checkedDigest(sub, entry.digest);
      m = parseJson<Manifest>(sub.body, "manifest");
    }
    const cfgDigest = m.config?.digest;
    if (!cfgDigest || !DIGEST_RE.test(cfgDigest)) return { error: "manifest has no config blob" };
    const blob = await call(`blobs/${cfgDigest}`, undefined, d.cfg.maxConfigBytes);
    if (blob.status !== 200) return { error: `config blob unavailable (${blob.status})` };
    if (sha256(blob.body) !== cfgDigest) return { error: "config blob does not match its digest" };
    const cfg = parseJson<{ created?: unknown; config?: { Labels?: Record<string, unknown> | null } }>(blob.body, "config");
    const rev = cfg.config?.Labels?.[REVISION_LABEL];
    return {
      repo, digest,
      ...(typeof rev === "string" && rev ? { revision: rev } : {}),
      ...(typeof cfg.created === "string" ? { created: cfg.created } : {}),
    };
  } catch (e) {
    if (e instanceof OciError) return { error: e.message };
    const n = e instanceof Error ? e.name : "";
    return { error: n === "TimeoutError" || n === "AbortError" ? "registry request timed out" : "registry request failed" };
  }
}
