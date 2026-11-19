// The operator model (plan v2 L.4, ADR-0119): one small file of the operator's stated preferences, each line with its
// source and date:
//
//   - <preference> (source: <kind>:<ref>, YYYY-MM-DD)
//
// Sources: `correction:<id>` (a typed correction, the operator's own words), `decision:<id>` (an answered decision) and
// `file:<path>` (a dated operator line of an instruction file, `(operator, YYYY-MM-DD)`; the file is only read). The
// engine builds the lines from those facts and writes only its own file (`learn.operatorModel.file`, under the engine
// folder): never `~/.claude`, never a project's CLAUDE.md. A line without a source and a date is not a line.
//
// Loading: the company session and the dispatch preamble on a fresh start of own work, never customer work, a replay
// or a resumed session (`profileFor`), cut at `maxLines` and `maxBytes`. Off (`file: ""`) = no block, today's prompts.
// The check (at most once in `checkEveryDays`) drops a line whose source is gone, rejected, dismissed, no longer in its
// file, or older than `staleDays`, then adds the new lines the facts give.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { OperatorModelCfg } from "./learn-cfg";
import type { CorrectionRow, Ledger } from "./ledger";

export interface ProfileLine { text: string; source: string; date: string }

const LINE = /^- (.+) \(source: ((?:correction|decision|file):[^,()]+), (\d{4}-\d{2}-\d{2})\)$/;
const DAY_MS = 86_400_000;
const STAMP = /\(operator,? (\d{4}-\d{2}-\d{2})\)/;
export const OPERATOR_PROFILE_HEADING = "## Operator preferences (Neo keeps this list from facts; each line names its source)";
export const OPERATOR_PROFILE_META = "operator-profile:checked";
export const OPERATOR_PROFILE_EVENT = "operator_profile_checked";

/** The valid lines of a profile file, in order; any other line is dropped. */
export function parseProfile(text: string): ProfileLine[] {
  const out: ProfileLine[] = [];
  for (const raw of text.split("\n")) {
    const m = LINE.exec(raw.trim());
    if (!m || Number.isNaN(Date.parse(`${m[3]}T00:00:00Z`))) continue;
    out.push({ text: m[1]!.trim(), source: m[2]!.trim(), date: m[3]! });
  }
  return out;
}

const lineOf = (l: ProfileLine): string => `- ${l.text} (source: ${l.source}, ${l.date})`;

export function renderProfile(lines: ProfileLine[]): string {
  return `${[OPERATOR_PROFILE_HEADING, ...lines.map(lineOf)].join("\n")}\n`;
}

/** The prompt block, or undefined when off, missing or empty. Cut at `maxLines` lines and `maxBytes` bytes. */
export function operatorProfileBlock(cfg: OperatorModelCfg, read: () => string | undefined): string | undefined {
  if (!cfg.file) return undefined;
  let text: string | undefined;
  try {
    text = read();
  } catch {
    return undefined;
  }
  const lines = text === undefined ? [] : parseProfile(text).slice(0, cfg.maxLines);
  const out = [OPERATOR_PROFILE_HEADING];
  let bytes = Buffer.byteLength(OPERATOR_PROFILE_HEADING);
  for (const l of lines) {
    const s = lineOf(l);
    const n = Buffer.byteLength(s) + 1;
    if (bytes + n > cfg.maxBytes) break;
    out.push(s);
    bytes += n;
  }
  return out.length > 1 ? out.join("\n") : undefined;
}

// ---- the loader seam (set once by the daemon; absent = no block anywhere)

let loader: (() => string | undefined) | undefined;
/** The daemon wires the reader once (`undefined` turns it off, as in tests). */
export function configureOperatorProfile(read: (() => string | undefined) | undefined): void {
  loader = read;
}

/** The block for one run: own work on a fresh start only. */
export function profileFor(run: { customer: boolean; replay: boolean; resumed: boolean }): string | undefined {
  if (run.customer || run.replay || run.resumed || !loader) return undefined;
  try {
    return loader();
  } catch {
    return undefined;
  }
}

// ---- facts

export interface ProfileFacts {
  corrections: CorrectionRow[];
  /** The instruction files' text by path (a file that could not be read is absent). */
  files: Array<{ path: string; text: string }>;
  /** Decision status by id. */
  decisions: ReadonlyMap<string, string>;
}

const iso = (at: number): string => new Date(at).toISOString().slice(0, 10);
const flat = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").replace(/[()]/g, "").trim();

/** The lines the facts give: the dated operator lines of the instruction files, then the typed corrections (not
 *  rejected), each text once. */
export function buildProfileLines(f: ProfileFacts, _now: number): ProfileLine[] {
  const out: ProfileLine[] = [];
  const seen = new Set<string>();
  const add = (l: ProfileLine): void => {
    const k = l.text.toLowerCase();
    if (!l.text || seen.has(k)) return;
    seen.add(k);
    out.push(l);
  };
  for (const file of f.files) {
    for (const t of bullets(file.text)) {
      const m = STAMP.exec(t);
      if (!m) continue;
      add({ text: t.replace(/[\u0000-\u001f]/g, " ").trim(), source: `file:${file.path}`, date: m[1]! });
    }
  }
  for (const c of [...f.corrections].sort((a, b) => a.at - b.at || a.id - b.id)) {
    if (c.kind !== "typed" || !c.note || c.outcome === "rejected") continue;
    add({ text: flat(c.note), source: `correction:${c.id}`, date: iso(c.at) });
  }
  return out;
}

/** The bullet items of a markdown text, each with its wrapped continuation lines joined into one line. */
function bullets(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    const last = out.length - 1;
    if (raw.startsWith("- ")) out.push(t.slice(2).trim());
    else if (t && /^\s/.test(raw) && !t.startsWith("- ") && last >= 0 && out[last]) out[last] += ` ${t}`;
    else out.push("");
  }
  return out.filter(Boolean);
}

export interface ProfileCheck { kept: ProfileLine[]; dropped: Array<{ line: ProfileLine; reason: string }> }

/** Each line against its facts: kept, or dropped with a reason. */
export function checkProfileLines(lines: ProfileLine[], f: ProfileFacts, now: number, cfg: Pick<OperatorModelCfg, "staleDays">): ProfileCheck {
  const byId = new Map(f.corrections.map((c) => [String(c.id), c]));
  const files = new Map(f.files.map((x) => [x.path, x.text]));
  const r: ProfileCheck = { kept: [], dropped: [] };
  for (const l of lines) {
    const [kind, ...rest] = l.source.split(":");
    const ref = rest.join(":");
    let why: string | undefined;
    if (kind === "correction") {
      const c = byId.get(ref);
      why = !c ? "the correction is gone" : c.outcome === "rejected" ? "the correction was rejected" : undefined;
    } else if (kind === "decision") {
      why = f.decisions.get(ref) === "answered" ? undefined : "the decision is not an answered one";
    } else if (kind === "file") {
      const text = files.get(ref);
      why = text === undefined ? "the file cannot be read" : bullets(text).includes(l.text) ? undefined : "the line is no longer in the file";
    } else why = "unknown source";
    if (!why && cfg.staleDays > 0 && now - Date.parse(`${l.date}T00:00:00Z`) > cfg.staleDays * DAY_MS) why = `older than ${cfg.staleDays} days`;
    if (why) r.dropped.push({ line: l, reason: why });
    else r.kept.push(l);
  }
  return r;
}

export interface ProfileTickDeps {
  cfg: () => OperatorModelCfg;
  /** The engine folder the file is under. */
  root: string;
  now: () => number;
  facts: () => ProfileFacts;
  ledger: Pick<Ledger, "recordEvent" | "getMeta" | "setMeta">;
}

/** At most once in `checkEveryDays`: check the file's lines, add the new ones the facts give, write it atomically and
 *  record what changed. Returns whether it ran. */
export function operatorProfileTick(d: ProfileTickDeps): boolean {
  const cfg = d.cfg();
  if (!cfg.file) return false;
  const now = d.now();
  const last = d.ledger.getMeta(OPERATOR_PROFILE_META)?.value;
  if (typeof last === "number" && now - last < cfg.checkEveryDays * DAY_MS) return false;
  const path = resolve(d.root, cfg.file);
  const root = resolve(d.root);
  if (!path.startsWith(`${root}/`)) return false;
  const facts = d.facts();
  const current = existsSync(path) ? parseProfile(readFileSync(path, "utf8")) : [];
  const checked = checkProfileLines(current, facts, now, cfg);
  const have = new Set(checked.kept.map((l) => l.text.toLowerCase()));
  const dropped = new Set(checked.dropped.map((x) => x.line.text.toLowerCase()));
  const fresh = checkProfileLines(buildProfileLines(facts, now), facts, now, cfg).kept.filter((l) => !have.has(l.text.toLowerCase()) && !dropped.has(l.text.toLowerCase()));
  const lines = [...checked.kept, ...fresh];
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, renderProfile(lines), { mode: 0o600 });
  renameSync(tmp, path);
  d.ledger.setMeta(OPERATOR_PROFILE_META, now, now);
  d.ledger.recordEvent(OPERATOR_PROFILE_EVENT, {
    data: { kept: checked.kept.length, dropped: checked.dropped.length, added: fresh.length, reasons: checked.dropped.map((x) => `${x.line.source}: ${x.reason}`).slice(0, 20) },
  });
  return true;
}

/** The facts from the ledger and the instruction files (`~/` = `home`, a relative path under `root`); read only. The
 *  decision statuses are looked up for the `decision:` sources the current file names. */
export function readProfileFacts(d: { ledger: Pick<Ledger, "correctionsSince" | "decisionById">; cfg: OperatorModelCfg; root: string; home: string }): ProfileFacts {
  const files: ProfileFacts["files"] = [];
  for (const f of d.cfg.instructionFiles) {
    const path = f.startsWith("~/") ? resolve(d.home, f.slice(2)) : resolve(d.root, f);
    try {
      files.push({ path, text: readFileSync(path, "utf8") });
    } catch { /* a missing file gives no lines, and its lines are dropped by the check */ }
  }
  const decisions = new Map<string, string>();
  const current = d.cfg.file ? resolve(d.root, d.cfg.file) : "";
  if (current && existsSync(current)) {
    for (const l of parseProfile(readFileSync(current, "utf8"))) {
      if (!l.source.startsWith("decision:")) continue;
      const id = l.source.slice("decision:".length);
      const row = d.ledger.decisionById(id);
      if (row) decisions.set(id, row.status);
    }
  }
  return { corrections: d.ledger.correctionsSince(0), files, decisions };
}

/** The reader the daemon wires: the block from the live config and the file, read on each fresh start. */
export function fileProfileReader(cfg: () => OperatorModelCfg, root: string): () => string | undefined {
  return () => {
    const c = cfg();
    if (!c.file) return undefined;
    const path = resolve(root, c.file);
    return operatorProfileBlock(c, () => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
  };
}
