// Incident sources (WCCA W2 §3.13, §7.1 steps 1-5, ADR-0086): what a source read yields, behind the data
// policy. Engine faults come from the ledger, a project command through `runCommand`; the tracker source
// is T32 (waits on operator decision 5). Pure reads: no source is read when `sourceAllowed` says no, and
// every failure is a `{ ok: false }` result, never a throw.
import { faultSignature } from "./fault";
import { findSecret } from "./secret-patterns";
import { redactUrls } from "./producers/probe";
import { orderVerdict } from "./history/firewall";
import type { Ledger, SourceIssue } from "./ledger";
import type { runCommand } from "./run-command";

export type { SourceIssue };
export type SourceRead = { ok: true; issues: SourceIssue[]; invalid: number; truncated: boolean } | { ok: false; error: string };
export interface IncidentSourceCfg {
  project: string; kind: "engine-faults" | "command" | "tracker"; env: "dev" | "prod";
  command?: string[]; timeoutMs?: number; maxItems?: number;
}

/** Field limits of a source line (§7.1 step 3): fixed facts of the line format. */
const MAX_FINGERPRINT = 200;
const MAX_TITLE = 200;
const MAX_TRACE = 200;
const MAX_EXCERPT = 400;
/** Engine-fault events scanned in one read (a bound on the ledger query, not a tunable of the source). */
const FAULT_SCAN_LIMIT = 5000;

export function sourceAllowed(s: IncidentSourceCfg, prodTelemetry: "never" | "redacted"): { ok: true } | { ok: false; why: string } {
  if (s.kind === "tracker") return { ok: false, why: "the tracker source waits for operator decision 5" };
  // "redacted" needs the redaction layer (T31, operator decision 5), which does not exist yet: until then it
  // behaves as "never". A prod read with no redaction would put customer data in the ledger.
  if (s.env === "prod") {
    return { ok: false, why: prodTelemetry === "redacted"
      ? "prod telemetry is set to \"redacted\", but the redaction layer is not built yet (T31): treated as \"never\""
      : "prod telemetry is off (observability.prodTelemetry is \"never\")" };
  }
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
