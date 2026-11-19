/**
 * The link check of a research order (ADR-0121, plan P5 5.2): fetch one worker-named URL, deterministically and safely.
 *
 * The URLs come from a worker's report, and this host is public with internal services on it, so every fetch is
 * fenced: http(s) on the default ports only, every address the name resolves to must be public (loopback, private,
 * link-local, carrier-grade NAT, multicast, reserved and metadata ranges are refused), checked again on each redirect
 * hop; a timeout, a byte cap and a redirect cap; no cookies, no auth headers, no engine env, a generic User-Agent.
 * What comes back is untrusted text: it only ever reaches a judge with no tools.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type LinkStatus = "ok" | "dead" | "refused" | "unreadable" | "network";
export interface LinkResult {
  url: string;
  status: LinkStatus;
  /** The HTTP status of the last response. */
  http?: number;
  finalUrl?: string;
  /** Plain text of the page (HTML stripped), cut to the byte cap. */
  text?: string;
  note?: string;
}

export interface LinkFetchOpts {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  /** Test seams. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  resolve?: (host: string) => Promise<string[]>;
  /** PDF bytes to text (host `pdftotext`); absent = a PDF's text is not read. */
  pdfText?: (bytes: Uint8Array) => Promise<string | undefined>;
}

const UA = "Mozilla/5.0 (compatible; link-check/1.0)";
const PORTS = new Set(["", "80", "443"]);

function v4Parts(ip: string): number[] | undefined {
  const p = ip.split(".").map((x) => Number(x));
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : undefined;
}

function publicV4(ip: string): boolean {
  const p = v4Parts(ip);
  if (!p) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF protocol, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expand an IPv6 text to 8 groups (undefined when it is not one). */
function v6Groups(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".")) {
    const v4 = v4Parts(s.slice(lastColon + 1));
    if (!v4) return undefined;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const part = (h: string): number[] => (h === "" ? [] : h.split(":").map((x) => parseInt(x, 16)));
  const head = part(halves[0]!);
  const rest = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const g = [...head, ...new Array(Math.max(0, fill)).fill(0), ...rest];
  if (g.length !== 8 || g.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return undefined;
  if (tail.length) { g[6] = tail[0]!; g[7] = tail[1]!; }
  return g;
}

function publicV6(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  const v4of = (): string => `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return publicV4(v4of()); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return publicV4(v4of()); // NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g.slice(0, 6).every((x) => x === 0)) return false; // IPv4-compatible (deprecated)
  return true;
}

/** True only for a public unicast address. Anything it cannot read is not public (fails closed). */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  return v === 4 ? publicV4(ip) : v === 6 ? publicV6(ip) : false;
}

async function systemResolve(host: string): Promise<string[]> {
  const r = await lookup(host, { all: true, verbatim: true });
  return r.map((x) => x.address);
}

/** Why `raw` may not be fetched, or undefined. Resolves the name: every address must be public. */
export async function urlRefusal(raw: string, resolve: (h: string) => Promise<string[]> = systemResolve): Promise<string | undefined> {
  let u: URL;
  try { u = new URL(raw); } catch { return "not a valid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `only http and https links are checked (got ${u.protocol})`;
  if (u.username || u.password) return "a link with a user name or password is refused";
  if (!PORTS.has(u.port)) return `port ${u.port} is refused (default ports only)`;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return `host ${host || "(none)"} is not public`;
  let addrs: string[];
  if (isIP(host)) addrs = [host];
  else {
    try { addrs = await resolve(host); } catch { return "DNS: the name does not resolve"; }
  }
  if (addrs.length === 0) return "DNS: the name does not resolve";
  const bad = addrs.find((a) => !isPublicAddress(a));
  return bad ? `host ${host} resolves to a non-public address` : undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Visible text of an HTML page: scripts, styles and tags removed, a few entities decoded, white space collapsed. */
export function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), cut: false };
  const parts: Uint8Array[] = [];
  let n = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > maxBytes) { parts.push(value.slice(0, maxBytes - n)); n = maxBytes; cut = true; break; }
    parts.push(value);
    n += value.length;
  }
  if (cut) { try { await reader.cancel(); } catch { /* best effort */ } }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return { bytes: out, cut };
}

/** Fetch one link. Never throws. `dead`: the source is gone (404, 410, no such name); `refused`: the fence or the site
 *  refused it (a private address, 401/403/429/451); `unreadable`: it answered with no usable text (5xx, a timeout);
 *  `network`: no network at all. */
export async function fetchLink(url: string, o: LinkFetchOpts): Promise<LinkResult> {
  const f = o.fetch ?? ((u: string, init: RequestInit) => fetch(u, init));
  const resolve = o.resolve ?? systemResolve;
  const max = o.maxRedirects ?? 3;
  let at = url;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), o.timeoutMs);
  try {
    for (let hop = 0; hop <= max; hop++) {
      const why = await urlRefusal(at, resolve);
      if (why) return { url, status: why.startsWith("DNS:") ? "dead" : "refused", finalUrl: at, note: why };
      let res: Response;
      try {
        res = await f(at, {
          method: "GET", redirect: "manual", signal: ac.signal,
          headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain,application/pdf;q=0.9,*/*;q=0.5" },
        });
      } catch (e) {
        if (ac.signal.aborted) return { url, status: "unreadable", finalUrl: at, note: `timed out after ${o.timeoutMs} ms` };
        return { url, status: "network", finalUrl: at, note: `fetch failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (!loc) return { url, status: "unreadable", http: res.status, finalUrl: at, note: "a redirect with no location" };
        try { at = new URL(loc, at).toString(); } catch { return { url, status: "unreadable", http: res.status, finalUrl: at, note: "a redirect to a bad URL" }; }
        continue;
      }
      if (res.status === 404 || res.status === 410) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return { url, status: "dead", http: res.status, finalUrl: at, note: `HTTP ${res.status}` };
      }
      if ([401, 403, 429, 451].includes(res.status)) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return { url, status: "refused", http: res.status, finalUrl: at, note: `the site refused the check (HTTP ${res.status})` };
      }
      if (res.status < 200 || res.status >= 300) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return { url, status: res.status >= 500 ? "unreadable" : "dead", http: res.status, finalUrl: at, note: `HTTP ${res.status}` };
      }
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      let body: { bytes: Uint8Array; cut: boolean };
      try { body = await readCapped(res, o.maxBytes); } catch {
        return { url, status: "unreadable", http: res.status, finalUrl: at, note: ac.signal.aborted ? `timed out after ${o.timeoutMs} ms` : "the body could not be read" };
      }
      let text: string | undefined;
      if (type.includes("pdf")) text = o.pdfText ? await o.pdfText(body.bytes).catch(() => undefined) : undefined;
      else {
        const raw = new TextDecoder("utf-8", { fatal: false }).decode(body.bytes);
        text = type.includes("html") || /^\s*</.test(raw) ? htmlText(raw) : raw.replace(/\s+/g, " ").trim();
      }
      return { url, status: "ok", http: res.status, finalUrl: at, ...(text ? { text } : {}), ...(body.cut ? { note: "cut at the byte cap" } : {}) };
    }
    return { url, status: "unreadable", finalUrl: at, note: `more than ${max} redirects` };
  } finally {
    clearTimeout(timer);
  }
}

/** PDF bytes to text with the host's `pdftotext` (first 20 pages), through a private temp file. Undefined when the
 *  tool is missing or fails: the judge then sees no text for that source (never a pass). */
export async function pdfTextOf(bytes: Uint8Array, timeoutMs: number): Promise<string | undefined> {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "neo-pdf-"));
    const file = join(dir, "s.pdf");
    writeFileSync(file, bytes, { mode: 0o600 });
    const p = Bun.spawn(["pdftotext", "-q", "-l", "20", file, "-"], { stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    clearTimeout(timer);
    return code === 0 ? out.replace(/\s+/g, " ").trim() : undefined;
  } catch {
    return undefined;
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } }
  }
}
