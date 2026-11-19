// The direct-session meter (ADR-0113 §2, spec §3.2, §5 0.1). Read-only on ~/.claude/projects; no model call.
//   bun --no-env-file tools/usage/meter.ts book   [--ledger <db>] [--config <config.json>] [--projects <dir>]
//   bun --no-env-file tools/usage/meter.ts report --since <iso> [--until <iso>] [--json] [--config <file>] [--projects <dir>]
// `book` books the growth of changed direct transcripts in the spend journal (one row per transcript and clock hour),
// silently; exit 2 on an error (a ledger at another version, an unreadable file: the other files still book).
// `report` opens no ledger and writes nothing: totals per session, kind and model, and the findings.
// It reads counters and metadata only (parseUsageLine), and from a helper's meta file only `agentType`. Never `.env`.
// With `usage.statusLine.path` set, `book` also records the status line file's plan windows (T13, `via: "statusline"`).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseUsageLine, type UsageLine } from "../claude-token-audit";
import {
  directBookKey, directRunKey, HOUR_MS, inputSide, mergeGroup, meterBookings, meterFindings, METER_KEYS, transcriptHours,
  type GroupFile, type MeterFinding, type TranscriptRef,
} from "../../src/engine/direct-meter";
import { LEDGER_PATH, openLedger, type Ledger } from "../../src/engine/ledger";
import { readingTotal } from "../../src/engine/spend";
import { windowLengthMs } from "../../src/engine/pace";
import { readUsageCfg, type UsageCfg } from "../../src/engine/usage-cfg";
import { readStatusLineFile } from "./statusline";

const NEO_ROOT = resolve(import.meta.dir, "../..");
const DAY_MS = 86_400_000;
/** Bound on the rate-limit samples read for the window stamps (a sample every 15 min per type is far below it). */
const SAMPLE_READ_BOUND = 100_000;
const USAGE = "usage: meter.ts book [--ledger <db>] [--config <file>] [--projects <dir>] | report --since <iso> [--until <iso>] [--json] [--config <file>] [--projects <dir>]";

export interface MeterDeps { now?: () => number }
type Out = { code: number; stdout: string };

/** `config.json` read raw (never `.env`, never `loadConfig`); missing or unreadable = the defaults. */
function readCfg(path: string): UsageCfg {
  try { return readUsageCfg((JSON.parse(readFileSync(path, "utf8")) as { usage?: unknown }).usage); } catch { return readUsageCfg(undefined); }
}

interface Group { project: string; sessionId: string; files: Array<{ ref: TranscriptRef; mtime: number }> }

/** Every session group: `<project>/<sid>.jsonl` plus `<project>/<sid>/subagents/*.jsonl`. Listing never reads a file. */
function listGroups(root: string): Group[] {
  const groups = new Map<string, Group>();
  const add = (project: string, sessionId: string, ref: TranscriptRef) => {
    const k = `${project}/${sessionId}`;
    let mtime = 0;
    try { mtime = statSync(ref.path).mtimeMs; } catch { /* unreadable: kept, so the pass reports it */ }
    const g = groups.get(k) ?? { project, sessionId, files: [] };
    g.files.push({ ref, mtime });
    groups.set(k, g);
  };
  let projects: string[] = [];
  try { projects = readdirSync(root); } catch { return []; }
  for (const project of projects) {
    const pdir = join(root, project);
    let entries: string[];
    try { if (!statSync(pdir).isDirectory()) continue; entries = readdirSync(pdir); } catch { continue; }
    for (const e of entries) {
      if (e.endsWith(".jsonl")) {
        const sid = e.slice(0, -".jsonl".length);
        add(project, sid, { key: sid, sessionId: sid, kind: "main", path: join(pdir, e) });
        continue;
      }
      const sub = join(pdir, e, "subagents");
      let helpers: string[];
      try { helpers = readdirSync(sub); } catch { continue; }
      for (const h of helpers) {
        if (!h.endsWith(".jsonl")) continue;
        const agentId = h.slice(0, -".jsonl".length).replace(/^agent-/, "");
        const agentType = metaAgentType(join(sub, h.replace(/\.jsonl$/, ".meta.json")));
        const kind = agentType === "fork" ? "fork" : "helper";
        add(project, e, { key: `${e}/${agentId}`, sessionId: e, kind, ...(agentType ? { agentType } : {}), path: join(sub, h) });
      }
    }
  }
  return [...groups.values()].sort((a, b) => (a.project + a.sessionId).localeCompare(b.project + b.sessionId));
}

/** Only `agentType` leaves the meta file (never its description). */
function metaAgentType(path: string): string | undefined {
  try {
    const t = (JSON.parse(readFileSync(path, "utf8")) as { agentType?: unknown }).agentType;
    return typeof t === "string" && /^[\w.:-]{1,64}$/.test(t) ? t : undefined;
  } catch { return undefined; }
}

/** Reads every file of a group whole; throws when one cannot be read (the group is then skipped). */
function readGroup(g: Group): GroupFile[] {
  return g.files.map(({ ref }) => {
    const lines: UsageLine[] = [];
    for (const raw of readFileSync(ref.path, "utf8").split("\n")) {
      const p = parseUsageLine(raw);
      if (p && typeof p === "object") lines.push(p);
    }
    return { ref, lines };
  });
}

interface Sample { type: string; resetsAt: number; at: number }
/** The reset (epoch s) of the newest sample of `type` whose window `[R − L, R)` holds `at`. */
function resetHolding(samples: readonly Sample[], type: string, at: number): number | undefined {
  const len = windowLengthMs(type);
  if (len === undefined) return undefined;
  let best: Sample | undefined;
  for (const s of samples) {
    if (s.type !== type) continue;
    const r = s.resetsAt * 1000;
    if (at >= r - len && at < r && (!best || s.at > best.at)) best = s;
  }
  return best?.resetsAt;
}
function samplesOf(ledger: Ledger, since: number): Sample[] {
  const out: Sample[] = [];
  for (const e of ledger.listEvents({ kind: "rate_limit_sample", since, limit: SAMPLE_READ_BOUND })) {
    const d = e.data as { type?: unknown; resetsAt?: unknown } | undefined;
    if (typeof d?.type === "string" && typeof d.resetsAt === "number") out.push({ type: d.type, resetsAt: d.resetsAt, at: e.at });
  }
  return out;
}

function parseFlags(argv: string[]): { cmd?: string; flags: Record<string, string>; json: boolean } | string {
  const flags: Record<string, string> = {};
  let cmd: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") { json = true; continue; }
    if (a.startsWith("--")) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return `${a} needs a value`;
      if (!["ledger", "config", "projects", "since", "until"].includes(a.slice(2))) return `unknown flag: ${a}`;
      flags[a.slice(2)] = v;
      i++;
    } else if (cmd === undefined) cmd = a;
    else return `unexpected argument: ${a}`;
  }
  return { cmd, flags, json };
}

const projectsRoot = (cfg: UsageCfg, flag?: string): string => flag || cfg.meter.projectsDir || join(homedir(), ".claude", "projects");

/** T13: the status line file's windows as `rate_limit_sample` events at the file's write time, once per new file.
 *  An unreadable or bad file records nothing and never fails the pass (the source is optional). */
function recordStatusLine(ledger: Ledger, path: string, now: number): void {
  if (!path) return;
  try {
    const last = ledger.getMeta(METER_KEYS.statusLineAt)?.value;
    const got = readStatusLineFile(path, typeof last === "number" ? last : -Infinity);
    if (!got) return;
    ledger.transaction(() => {
      for (const sample of got.samples) ledger.recordEvent("rate_limit_sample", { at: got.at, data: { ...sample } });
      ledger.setMeta(METER_KEYS.statusLineAt, got.mtimeMs, now);
    });
  } catch { /* optional source: never blocks the booking */ }
}

/** One meter pass (spec §3.2). */
function book(flags: Record<string, string>, cfg: UsageCfg, now: number): Out {
  let ledger: Ledger;
  try { ledger = openLedger(flags.ledger || resolve(NEO_ROOT, LEDGER_PATH), { noMigrate: true }); }
  catch (e) { return { code: 2, stdout: `meter: ${e instanceof Error ? e.message : String(e)}\n` }; }
  const known = ledger.getMeta(METER_KEYS.since)?.value;
  const since = typeof known === "number" ? known : now - cfg.meter.backfillDays * DAY_MS;
  if (typeof known !== "number") ledger.setMeta(METER_KEYS.since, since, now);
  const passAt = ledger.getMeta(METER_KEYS.passAt)?.value;
  const mark = (typeof passAt === "number" ? passAt : since) - cfg.meter.rescanSlackMs;
  recordStatusLine(ledger, cfg.statusLine.path, now);
  const samples = samplesOf(ledger, since - DAY_MS * 7);
  const findSince = now - cfg.alerts.findingHours * HOUR_MS;
  const found: MeterFinding[] = [];
  const scanned = new Set<string>();
  let failed = 0;
  for (const g of listGroups(projectsRoot(cfg, flags.projects))) {
    if (!g.files.some((f) => f.mtime >= mark || f.mtime === 0)) continue;
    let files: GroupFile[];
    try { files = readGroup(g); } catch { failed++; continue; }
    scanned.add(directRunKey(g.sessionId));
    const opts = { since, entrypoints: cfg.meter.entrypoints };
    const refs = new Map(files.map((f) => [f.ref.key, f.ref]));
    const cwdOf = new Map([...mergeGroup(files, opts).transcripts].map(([k, t]) => [k, t.cwd]));
    for (const [key, hours] of [...transcriptHours(files, opts)].sort((a, b) => a[0].localeCompare(b[0]))) {
      const ref = refs.get(key)!;
      const cwd = cwdOf.get(key);
      try {
        ledger.transaction(() => {
          let responses = 0;
          const booked = ledger.bookedTotal(directBookKey(key));
          // Hours the booked total already covers are not counted again in a row's api_calls.
          let lastBooked = -Infinity;
          for (const h of hours) if (readingTotal(h.reading) <= readingTotal(booked)) lastBooked = h.hour;
          for (const b of meterBookings(hours, booked)) {
            responses = hours.filter((h) => h.hour > lastBooked && h.hour <= b.hour.hour).reduce((n, h) => n + h.responses, 0);
            lastBooked = b.hour.hour;
            const w5h = resetHolding(samples, "five_hour", b.hour.at);
            const w7d = resetHolding(samples, "seven_day", b.hour.at);
            ledger.bookSpend({
              at: b.hour.at, provider: "claude", sdkSessionId: directBookKey(key), runKey: directRunKey(ref.sessionId), seq: b.hour.hour,
              rule: b.rule, source: "direct", workClass: "interactive",
              ...(cwd ? { folder: cwd, project: basename(cwd) } : { project: g.project }),
              agentKind: ref.kind, ...(ref.kind !== "main" && ref.agentType ? { agentType: ref.agentType } : {}),
              spent: b.spent, booked: b.hour.reading, streamed: false, apiCalls: b.rule === "metered" ? responses : 0, subagentCalls: 0,
              ...(b.hour.contextTokens !== undefined ? { contextTokens: b.hour.contextTokens } : {}),
              ...(b.hour.model ? { model: b.hour.model } : {}),
              ...(w5h !== undefined ? { w5hReset: w5h } : {}), ...(w7d !== undefined ? { w7dReset: w7d } : {}),
            });
          }
        });
      } catch { failed++; }
    }
    found.push(...meterFindings(files, { ...opts, since: Math.max(since, findSince), helperStartTokens: cfg.alerts.helperStartTokens, sessionTokensPerHour: cfg.alerts.sessionTokensPerHour }));
  }
  try {
    const prev = ledger.getMeta(METER_KEYS.findings)?.value;
    const kept = (Array.isArray(prev) ? (prev as MeterFinding[]) : []).filter((f) => typeof f?.at === "number" && f.at >= findSince && !scanned.has(f.runKey));
    ledger.setMeta(METER_KEYS.findings, [...kept, ...found], now);
    ledger.setMeta(METER_KEYS.passAt, now, now);
  } catch (e) { return { code: 2, stdout: `meter: ${e instanceof Error ? e.message : String(e)}\n` }; }
  return failed > 0 ? { code: 2, stdout: `meter: ${failed} transcript group(s) or transcript(s) could not be read or booked\n` } : { code: 0, stdout: "" };
}

interface Sum { responses: number; inputSide: number; output: number }
const add = (m: Map<string, Sum> | Record<string, Sum>, k: string, l: UsageLine) => {
  const get = (x: Sum | undefined): Sum => x ?? { responses: 0, inputSide: 0, output: 0 };
  const cur = m instanceof Map ? get(m.get(k)) : get(m[k]);
  cur.responses++; cur.inputSide += inputSide(l); cur.output += l.output;
  if (m instanceof Map) m.set(k, cur); else m[k] = cur;
};

/** Totals in `[since, until)` per session, kind and model, and the findings. Opens no ledger, writes nothing. */
function report(flags: Record<string, string>, cfg: UsageCfg, json: boolean, now: number): Out {
  const since = Date.parse(flags.since ?? "");
  const until = flags.until ? Date.parse(flags.until) : now;
  if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) return { code: 2, stdout: `${USAGE}\n` };
  const total: Sum = { responses: 0, inputSide: 0, output: 0 };
  const bySession = new Map<string, { project: string; total: Sum; byKind: Record<string, Sum> }>();
  const byKind: Record<string, Sum> = {};
  const byModel: Record<string, Sum> = {};
  const findings: MeterFinding[] = [];
  let unattributed = 0;
  let unreadable = 0;
  for (const g of listGroups(projectsRoot(cfg, flags.projects))) {
    if (!g.files.some((f) => f.mtime >= since || f.mtime === 0)) continue;
    let files: GroupFile[];
    try { files = readGroup(g); } catch { unreadable++; continue; }
    const merged = mergeGroup(files, { entrypoints: cfg.meter.entrypoints });
    unattributed += merged.unattributed;
    // A session is its run key; its project is the main thread's folder (a helper may work in another folder).
    const mainCwd = [...merged.transcripts.values()].find((t) => t.ref.kind === "main")?.cwd;
    const session = { project: mainCwd ? basename(mainCwd) : g.project, total: { responses: 0, inputSide: 0, output: 0 }, byKind: {} as Record<string, Sum> };
    for (const t of merged.transcripts.values()) {
      const kind = t.ref.kind === "helper" ? t.ref.agentType ?? "helper" : t.ref.kind;
      for (const l of t.responses) {
        if (l.at < since || l.at >= until) continue;
        total.responses++; total.inputSide += inputSide(l); total.output += l.output;
        session.total.responses++; session.total.inputSide += inputSide(l); session.total.output += l.output;
        add(session.byKind, kind, l);
        add(byKind, kind, l);
        add(byModel, l.model, l);
      }
    }
    if (session.total.responses > 0) bySession.set(directRunKey(g.sessionId), session);
    findings.push(...meterFindings(files, { since, entrypoints: cfg.meter.entrypoints, helperStartTokens: cfg.alerts.helperStartTokens, sessionTokensPerHour: cfg.alerts.sessionTokensPerHour }).filter((f) => f.at < until));
  }
  const sessions = [...bySession].sort((a, b) => b[1].total.inputSide - a[1].total.inputSide);
  const out = { since: new Date(since).toISOString(), until: new Date(until).toISOString(), total, byKind, byModel, bySession: Object.fromEntries(sessions), findings, unattributed, unreadable };
  if (json) return { code: unreadable > 0 ? 2 : 0, stdout: `${JSON.stringify(out, null, 2)}\n` };
  const fmt = (s: Sum) => `${s.responses} responses; ${s.inputSide} input-side tokens; ${s.output} output (approximate)`;
  const lines = [`Direct sessions ${out.since} to ${out.until} (entry points: ${cfg.meter.entrypoints.join(", ")})`, `total: ${fmt(total)}`];
  for (const [k, s] of Object.entries(byKind)) lines.push(`kind ${k}: ${fmt(s)}`);
  for (const [k, s] of Object.entries(byModel)) lines.push(`model ${k}: ${fmt(s)}`);
  for (const [k, s] of sessions) {
    lines.push(`session ${s.project} ${k}: ${fmt(s.total)}`);
    for (const [kind, x] of Object.entries(s.byKind)) lines.push(`  ${kind}: ${fmt(x)}`);
  }
  for (const f of findings) lines.push(`finding ${f.kind} ${f.key} (${f.project}): ${f.value} at ${new Date(f.at).toISOString()}`);
  lines.push(`unattributed responses (no entry point): ${unattributed}; unreadable groups: ${unreadable}`);
  return { code: unreadable > 0 ? 2 : 0, stdout: `${lines.join("\n")}\n` };
}

export async function runMeter(argv: string[], deps: MeterDeps = {}): Promise<Out> {
  const p = parseFlags(argv);
  if (typeof p === "string") return { code: 2, stdout: `${p}\n${USAGE}\n` };
  const now = (deps.now ?? Date.now)();
  const cfgPath = p.flags.config || join(NEO_ROOT, "config.json");
  const cfg = existsSync(cfgPath) ? readCfg(cfgPath) : readUsageCfg(undefined);
  if (p.cmd === "book") return book(p.flags, cfg, now);
  if (p.cmd === "report") return report(p.flags, cfg, p.json, now);
  return { code: 2, stdout: `${USAGE}\n` };
}

if (import.meta.main) {
  const r = await runMeter(process.argv.slice(2));
  if (r.stdout) process.stdout.write(r.stdout);
  process.exitCode = r.code;
}
