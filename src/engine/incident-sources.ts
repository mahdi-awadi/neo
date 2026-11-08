// Incident sources (WCCA W2 §3.13, §7.1 steps 1-5, ADR-0086): what a source read yields, behind the data
// policy. Engine faults come from the ledger, a project command through `runCommand`; the tracker source
// is T32 (ADR-0087, decision 5: GlitchTip). Pure reads: no source is read when `sourceAllowed` says no, and
// every failure is a `{ ok: false }` result, never a throw.
import { faultSignature } from "./fault";
import { findSecret } from "./secret-patterns";
import { boundedText, redactUrls } from "./producers/probe";
import { safeErrorType, safeRoute } from "./telemetry-structured";
import { orderVerdict } from "./history/firewall";
import type { Ledger, SourceIssue } from "./ledger";
import type { runCommand } from "./run-command";

export type { SourceIssue };
export type SourceRead = { ok: true; issues: SourceIssue[]; invalid: number; truncated: boolean } | { ok: false; error: string };
export interface IncidentSourceCfg {
  project: string; kind: "engine-faults" | "command" | "tracker"; env: "dev" | "prod";
  command?: string[]; timeoutMs?: number; maxItems?: number;
  /** kind "tracker": base URL, organisation slug, the tracker's own project slug, and the NAME of the engine env variable with the read-only token. */
  url?: string; org?: string; trackerProject?: string; tokenEnv?: string;
}

/** Field limits of a source line (§7.1 step 3): fixed facts of the line format. */
const MAX_FINGERPRINT = 200;
const MAX_TITLE = 200;
const MAX_TRACE = 200;
const MAX_EXCERPT = 400;
/** Engine-fault events scanned in one read (a bound on the ledger query, not a tunable of the source). */
const FAULT_SCAN_LIMIT = 5000;

export function sourceAllowed(s: IncidentSourceCfg, prodTelemetry: "never" | "redacted"): { ok: true } | { ok: false; why: string } {
  if (s.env !== "prod") return { ok: true };
  if (prodTelemetry !== "redacted") return { ok: false, why: "prod telemetry is off (observability.prodTelemetry is \"never\")" };
  // Production data reaches the ledger (and so a worker) only as structured fields (ADR-0087). The tracker source keeps that
  // rule (`readTrackerSource`); a command or the engine's own faults return free text, so they stay refused on prod.
  if (s.kind !== "tracker") return { ok: false, why: "prod telemetry allows structured fields only: this source kind returns free text, so only the tracker source may read prod" };
  return { ok: true };
}

const withheld = (pattern: string) => `[withheld: looks like a secret (${pattern})]`;
/** A title or excerpt as it may be stored: a secret-shaped text is replaced, never kept. */
function clean(text: string): string {
  const hit = findSecret(text);
  return hit ? withheld(hit) : text;
}

function toMs(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length >= 1 && v.length <= max ? v : undefined);

function parseLine(raw: string): SourceIssue | undefined {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
  const r = o as Record<string, unknown>;
  const fingerprint = str(r.fingerprint, MAX_FINGERPRINT);
  const title = str(r.title, MAX_TITLE);
  const firstSeen = toMs(r.firstSeen);
  const lastSeen = toMs(r.lastSeen);
  if (!fingerprint || !title || firstSeen === undefined || lastSeen === undefined) return undefined;
  if (typeof r.count !== "number" || !Number.isFinite(r.count) || r.count < 0) return undefined;
  const issue: SourceIssue = { fingerprint, title: clean(title), count: Math.floor(r.count), firstSeen, lastSeen };
  if (r.users !== undefined) {
    if (typeof r.users !== "number" || !Number.isFinite(r.users) || r.users < 0) return undefined;
    issue.users = Math.floor(r.users);
  }
  if (r.traceId !== undefined) {
    const t = str(r.traceId, MAX_TRACE);
    if (!t) return undefined;
    issue.traceId = t;
  }
  if (r.url !== undefined) {
    if (typeof r.url !== "string" || !/^https?:\/\//i.test(r.url)) return undefined;
    issue.url = redactUrls(r.url);
  }
  if (r.excerpt !== undefined) {
    const e = str(r.excerpt, MAX_EXCERPT);
    if (!e) return undefined;
    issue.excerpt = clean(e);
  }
  return issue;
}

/** One JSON object per line. At most `maxItems` valid issues; an invalid line is skipped and counted. */
export function parseSourceLines(stdout: string, maxItems: number): { issues: SourceIssue[]; invalid: number } {
  const issues: SourceIssue[] = [];
  let invalid = 0;
  for (const raw of stdout.split("\n")) {
    if (raw.trim() === "") continue;
    if (issues.length >= maxItems) break;
    const issue = parseLine(raw);
    if (issue) issues.push(issue);
    else invalid++;
  }
  return { issues, invalid };
}

export async function readCommandSource(
  s: IncidentSourceCfg,
  d: { run: typeof runCommand; folder: string; timeoutMs: number; maxOutputChars: number; maxItems: number },
): Promise<SourceRead> {
  if (!s.command || s.command.length === 0) return { ok: false, error: "the source has no command" };
  try {
    const r = await d.run(s.command, { cwd: d.folder, timeoutMs: d.timeoutMs, maxOutputChars: d.maxOutputChars });
    if (r.spawnError) return { ok: false, error: `could not start the command: ${r.spawnError}` };
    if (r.timedOut) return { ok: false, error: `the command timed out after ${d.timeoutMs}ms` };
    if (r.exit !== 0) return { ok: false, error: `the command exited with ${r.exit}` };
    const { issues, invalid } = parseSourceLines(r.stdout, d.maxItems);
    return { ok: true, issues, invalid, truncated: r.truncated };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function readEngineFaults(d: {
  ledger: Pick<Ledger, "eventsInWindow" | "historyLineage">; since: number; until: number;
  exclude: string[]; lineageDepth: number; maxItems: number;
}): SourceRead {
  try {
    const events = d.ledger.eventsInWindow({ kinds: ["engine_fault"], since: d.since, until: d.until, limit: FAULT_SCAN_LIMIT, newestFirst: true });
    const faults = events
      .map((e) => ({ e, component: e.data?.component, message: e.data?.message }))
      .filter((x): x is { e: typeof x.e; component: string; message: string } => typeof x.component === "string" && typeof x.message === "string")
      .filter((x) => !d.exclude.some((p) => x.component.startsWith(p)));
    const ids = [...new Set(faults.flatMap((x) => (x.e.orderId ? [x.e.orderId] : [])))];
    const lineages = ids.length ? d.ledger.historyLineage(ids, { maxDepth: d.lineageDepth }) : new Map();
    const groups = new Map<string, SourceIssue>();
    for (const { e, component, message } of faults) {
      if (e.orderId && orderVerdict(lineages.get(e.orderId)).verdict === "excluded") continue;
      const fp = faultSignature(component, message);
      const g = groups.get(fp);
      if (g) {
        g.count++;
        g.firstSeen = Math.min(g.firstSeen, e.at);
        if (e.at >= g.lastSeen) {
          g.lastSeen = e.at;
        }
      } else {
        groups.set(fp, {
          fingerprint: fp,
          title: clean(`${component}: ${message.split("\n")[0]}`.slice(0, MAX_TITLE)),
          count: 1, firstSeen: e.at, lastSeen: e.at,
        });
      }
    }
    const all = [...groups.values()];
    return { ok: true, issues: all.slice(0, d.maxItems), invalid: 0, truncated: all.length > d.maxItems || events.length >= FAULT_SCAN_LIMIT };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export type TrackerFetch = (url: string, init: { signal: AbortSignal; redirect: "manual"; headers: Record<string, string> }) => Promise<Response>;

const ISSUE_ID = /^[\w.-]{1,100}$/;
const SHORT_ID = /^[\w-]{1,40}$/;
const count0 = (v: unknown): number | undefined => {
  const n = typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

/** One tracker issue (GlitchTip / Sentry issue API) as a SourceIssue. On `prod` the title is built from the error type and the
 *  culprit route only, each checked for shape; the tracker's title and exception value are free text and never read. */
function mapIssue(raw: unknown, env: "dev" | "prod"): SourceIssue | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "number" ? String(r.id) : r.id;
  if (typeof id !== "string" || !ISSUE_ID.test(id)) return undefined;
  const count = count0(r.count);
  const firstSeen = toMs(r.firstSeen);
  const lastSeen = toMs(r.lastSeen);
  if (count === undefined || firstSeen === undefined || lastSeen === undefined) return undefined;
  let title: string;
  if (env === "prod") {
    const meta = r.metadata && typeof r.metadata === "object" ? (r.metadata as Record<string, unknown>) : {};
    const type = safeErrorType(meta.type);
    const route = safeRoute(r.culprit);
    const short = typeof r.shortId === "string" && SHORT_ID.test(r.shortId) ? r.shortId : id;
    title = type ? `${type}${route ? ` in ${route}` : ""}` : `issue ${short}`;
  } else {
    const t = str(r.title, 100_000);
    if (!t) return undefined;
    title = clean(t.split("\n")[0]!.slice(0, MAX_TITLE));
  }
  const issue: SourceIssue = { fingerprint: id, title, count, firstSeen, lastSeen };
  if (r.userCount !== undefined) {
    const u = count0(r.userCount);
    if (u === undefined) return undefined;
    issue.users = u;
  }
  if (typeof r.permalink === "string" && /^https?:\/\//i.test(r.permalink)) issue.url = redactUrls(r.permalink);
  return issue;
}

/** List the project's unresolved issues through the tracker's issue API with the engine-held read-only token (ADR-0087). One
 *  bounded GET: a time limit, a body limit, redirects refused. An error names a status or a reason, never a body or the token. */
export async function readTrackerSource(
  s: IncidentSourceCfg,
  d: { fetch?: TrackerFetch; timeoutMs: number; maxItems: number; maxBodyBytes: number; token: string | undefined },
): Promise<SourceRead> {
  if (!s.url || !s.org || !s.trackerProject) return { ok: false, error: "the tracker source needs url, org and trackerProject" };
  if (!d.token) return { ok: false, error: "the tracker token is not set in the engine environment" };
  const url = `${s.url.replace(/\/+$/, "")}/api/0/projects/${encodeURIComponent(s.org)}/${encodeURIComponent(s.trackerProject)}/issues/?${new URLSearchParams({ query: "is:unresolved", limit: String(d.maxItems + 1) })}`;
  const doFetch: TrackerFetch = d.fetch ?? ((u, init) => fetch(u, init));
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(d.timeoutMs), redirect: "manual", headers: { Authorization: `Bearer ${d.token}`, Accept: "application/json" } });
    if (res.status >= 300 && res.status <= 399) { await res.body?.cancel().catch(() => undefined); return { ok: false, error: "the tracker redirected (refused)" }; }
    if (res.status < 200 || res.status > 299) { await res.body?.cancel().catch(() => undefined); return { ok: false, error: `HTTP ${res.status}` }; }
    const body = await boundedText(res, d.maxBodyBytes);
    if (body === undefined) return { ok: false, error: `the answer is larger than ${d.maxBodyBytes} bytes` };
    let list: unknown;
    try { list = JSON.parse(body); } catch { return { ok: false, error: "the answer is not JSON" }; }
    if (!Array.isArray(list)) return { ok: false, error: "the answer is not an issue list" };
    const issues: SourceIssue[] = [];
    let invalid = 0;
    let truncated = false;
    for (const item of list) {
      if (issues.length >= d.maxItems) { truncated = true; break; }
      const issue = mapIssue(item, s.env);
      if (issue) issues.push(issue);
      else invalid++;
    }
    return { ok: true, issues, invalid, truncated };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: `timeout after ${d.timeoutMs}ms` };
    return { ok: false, error: redactUrls(e instanceof Error ? e.message.split(d.token).join("[token]") : "request failed") };
  }
}
