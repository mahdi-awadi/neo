/**
 * The `cause` tool (WCCA W2, spec 2026-11-06-wcca-w2-find-the-bug.md §3.6, §5.1; ADR-0086).
 *
 * Pure normaliser plus a filesystem checker. `CAUSE_ARGS` only types the call; `normalizeCause`
 * applies every rule and returns all problems at once, like `normalizeClaim` in report-tool.ts.
 * Not wired into dispatch here.
 */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { z, type ZodRawShape } from "zod";
import { realish } from "./bash-walk";
import { CAUSE_LIMITS, OBSERVATION_KINDS, type CauseInput, type CauseRow, type Observation, type SuspectedCause } from "./cause";
import { resolveProject } from "./project-folder";
import { findSecret } from "./secret-patterns";
import { matchesAny } from "./verify-profile";

export const CAUSE_TOOL = "cause";

export const CAUSE_DESCRIPTION =
  "Before you change code for this bug, state what you believe is wrong. Give the file and line, the condition, " +
  "the first wrong state, why it is upstream of the symptom, a distinguishing experiment, the hypotheses you " +
  "rejected, and at least one observation (log, trace, test or repro: where it is plus a short quoted excerpt). " +
  "If you find no defect, send noDefectFound with your observations instead. Neo marks the cause supported only " +
  "when your regression test fails on the base commit and passes at your last commit. A second call is a new revision.";

const obsShape = z.object({ kind: z.string(), ref: z.string(), excerpt: z.string() });

/** SDK-level shape: types only and permissive; the domain rules live in `normalizeCause`. */
export const CAUSE_ARGS: ZodRawShape = {
  status: z.string().optional().describe("Must be `suspected`. Neo sets `supported` itself."),
  file: z.string().optional().describe("Path relative to the run folder (or to `project`'s folder)."),
  line: z.number().optional().describe("Line in that file, 1 or more."),
  project: z.string().optional().describe("Another project's name, when the cause lives there."),
  condition: z.string().optional(),
  firstWrongState: z.string().optional(),
  whyUpstream: z.string().optional(),
  observations: z.array(obsShape).optional().describe(`kind: ${OBSERVATION_KINDS.join(", ")}.`),
  distinguishingExperiment: z.string().optional(),
  rejected: z.array(z.string()).optional(),
  noDefectFound: z.object({ summary: z.string(), observations: z.array(obsShape) }).optional()
    .describe("Send this instead of the fields above when you find no defect."),
};

export interface CauseCheckCtx {
  folder: string; testGlobs: string[]; scratchGlobs: string[];
  projectFolder(name: string): string | undefined;
  lineCount(abs: string): number | undefined;
  isFile(abs: string): boolean;
}

export type CauseTarget = { project: string; folder: string; file: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Problem text for a path that breaks the shared rules; undefined when it is fine. */
function pathProblem(label: string, p: string): string | undefined {
  if (p.includes("\0")) return `${label} must not contain a NUL character`;
  if (isAbsolute(p)) return `${label} must be a relative path`;
  if (p.split(/[\\/]/).includes("..")) return `${label} must not contain a .. segment`;
  return undefined;
}

function text(raw: Record<string, unknown>, key: string, max: number, problems: string[]): string {
  const v = raw[key];
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < 1 || s.length > max) problems.push(`${key} must be 1-${max} chars (got ${s.length})`);
  return s;
}

function observations(raw: unknown, label: string, ctx: CauseCheckCtx, problems: string[]): Observation[] {
  if (!Array.isArray(raw)) { problems.push(`${label} must be an array of 1-${CAUSE_LIMITS.observations} observations`); return []; }
  if (raw.length < 1 || raw.length > CAUSE_LIMITS.observations) {
    problems.push(`${label}: 1-${CAUSE_LIMITS.observations} observations are needed (got ${raw.length})`);
  }
  const out: Observation[] = [];
  raw.forEach((o, i) => {
    const at = `${label}[${i}]`;
    const kind = isObj(o) && typeof o.kind === "string" ? o.kind : "";
    const ref = isObj(o) && typeof o.ref === "string" ? o.ref.trim() : "";
    const excerpt = isObj(o) && typeof o.excerpt === "string" ? o.excerpt.trim() : "";
    if (!(OBSERVATION_KINDS as readonly string[]).includes(kind)) {
      return void problems.push(`${at}.kind must be one of: ${OBSERVATION_KINDS.join(", ")}`);
    }
    if (ref.length < 1 || ref.length > CAUSE_LIMITS.ref) return void problems.push(`${at}.ref must be 1-${CAUSE_LIMITS.ref} chars`);
    if (excerpt.length < 1 || excerpt.length > CAUSE_LIMITS.excerpt) {
      return void problems.push(`${at}.excerpt must be 1-${CAUSE_LIMITS.excerpt} chars`);
    }
    if (findSecret(ref) || findSecret(excerpt)) return void problems.push(`${at} holds a secret: quote it without the secret`);
    if (kind === "test" || kind === "repro") {
      const bad = pathProblem(`${at}.ref`, ref);
      if (bad) return void problems.push(bad);
      const globs = kind === "test" ? ctx.testGlobs : [...ctx.testGlobs, ...ctx.scratchGlobs];
      if (!matchesAny(ref.replace(/^\.\//, ""), globs)) {
        return void problems.push(`${at}.ref (a ${kind} observation) must match the ${kind === "test" ? "test globs" : "test or scratch globs"} (${globs.join(", ")})`);
      }
      if (!ctx.isFile(resolve(ctx.folder, ref))) return void problems.push(`${at}.ref must be an existing file (${ref})`);
    }
    out.push({ kind: kind as Observation["kind"], ref, excerpt });
  });
  return out;
}

export function normalizeCause(raw: unknown, ctx: CauseCheckCtx):
  { ok: true; cause: CauseInput; target?: CauseTarget } | { ok: false; problems: string[] } {
  if (!isObj(raw)) return { ok: false, problems: ["the cause must be an object: a suspected cause or noDefectFound"] };
  const problems: string[] = [];

  if (raw.noDefectFound !== undefined && raw.noDefectFound !== null) {
    if ("file" in raw || "line" in raw || "condition" in raw || raw.status !== undefined) {
      return { ok: false, problems: ["send either a suspected cause or noDefectFound, not both"] };
    }
    const nd = raw.noDefectFound;
    if (!isObj(nd)) return { ok: false, problems: ["noDefectFound must be an object with summary and observations"] };
    const summary = text(nd, "summary", CAUSE_LIMITS.summary, problems);
    if (summary && findSecret(summary)) problems.push("summary holds a secret: quote it without the secret");
    const obs = observations(nd.observations, "observations", ctx, problems);
    if (problems.length > 0) return { ok: false, problems };
    return { ok: true, cause: { noDefectFound: { summary, observations: obs } } };
  }

  const status = typeof raw.status === "string" ? raw.status.trim() : undefined;
  if (status === "supported") problems.push("Neo sets supported itself, after the reproduction gate passes");
  else if (status !== "suspected") problems.push("status must be exactly `suspected`");

  const condition = text(raw, "condition", CAUSE_LIMITS.condition, problems);
  const firstWrongState = text(raw, "firstWrongState", CAUSE_LIMITS.firstWrongState, problems);
  const whyUpstream = text(raw, "whyUpstream", CAUSE_LIMITS.whyUpstream, problems);
  const distinguishingExperiment = text(raw, "distinguishingExperiment", CAUSE_LIMITS.experiment, problems);
  for (const [k, v] of Object.entries({ condition, firstWrongState, whyUpstream, distinguishingExperiment })) {
    if (v && findSecret(v)) problems.push(`${k} holds a secret: quote it without the secret`);
  }

  const lineOk = typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line >= 1;
  if (!lineOk) problems.push("line must be a whole number, 1 or more");

  // Where the cause lives.
  let project: string | undefined;
  let targetFolder = ctx.folder;
  if (raw.project !== undefined && raw.project !== null) {
    const name = typeof raw.project === "string" ? raw.project.trim() : "";
    const f = name && !name.includes("/") && !name.includes("\0") ? ctx.projectFolder(name) : undefined;
    if (f) { project = name; targetFolder = f; } else problems.push(`project ${JSON.stringify(raw.project)} is not a known project`);
  }

  const file = typeof raw.file === "string" ? raw.file.trim().replace(/^\.\//, "") : "";
  let fileOk = false;
  if (file.length < 1 || file.length > CAUSE_LIMITS.file) problems.push(`file must be 1-${CAUSE_LIMITS.file} chars (got ${file.length})`);
  else {
    const bad = pathProblem("file", file);
    if (bad) problems.push(bad);
    else if (raw.project !== undefined && raw.project !== null && !project) { /* project already reported */ }
    else {
      const abs = resolve(targetFolder, file);
      if (abs !== targetFolder && !abs.startsWith(targetFolder + sep)) problems.push(`file ${file} must be inside the folder`);
      else if (!ctx.isFile(abs)) problems.push(`file ${file} must be an existing regular file inside the folder`);
      else {
        const lines = ctx.lineCount(abs);
        if (lines === undefined) problems.push(`file ${file} cannot be read (missing or too large)`);
        else if (lineOk && (raw.line as number) > lines) problems.push(`line ${raw.line} is past the end of ${file} (${lines} lines)`);
        else fileOk = true;
      }
    }
  }

  const obs = observations(raw.observations, "observations", ctx, problems);

  const rejIn = raw.rejected === undefined || raw.rejected === null ? [] : raw.rejected;
  const rejected: string[] = [];
  if (!Array.isArray(rejIn)) problems.push("rejected must be an array of strings");
  else {
    if (rejIn.length > CAUSE_LIMITS.rejected) problems.push(`rejected: at most ${CAUSE_LIMITS.rejected} items (got ${rejIn.length})`);
    rejIn.forEach((r, i) => {
      const s = typeof r === "string" ? r.trim() : undefined;
      if (s === undefined) return void problems.push(`rejected[${i}] must be a string`);
      if (s.length > CAUSE_LIMITS.rejectedChars) problems.push(`rejected[${i}]: at most ${CAUSE_LIMITS.rejectedChars} chars (got ${s.length})`);
      else if (findSecret(s)) problems.push(`rejected[${i}] holds a secret: quote it without the secret`);
      else if (s) rejected.push(s);
    });
  }

  if (problems.length > 0 || !fileOk) return { ok: false, problems: problems.length > 0 ? problems : ["the cause could not be checked"] };
  const cause: SuspectedCause = {
    status: "suspected", file, line: raw.line as number, condition, firstWrongState, whyUpstream,
    observations: obs, distinguishingExperiment, rejected,
  };
  if (project) cause.project = project;
  const folderName = ctx.folder.split(sep).filter(Boolean).pop() ?? "";
  return { ok: true, cause, target: { project: project ?? folderName, folder: targetFolder, file } };
}

/** The tool's reply (§5.1). */
export function causeReply(row: CauseRow, ctx: { mode: "observe" | "enforce" }): string {
  if (row.kind === "no_defect") {
    return "Recorded: no defect found (revision " + row.revision + "). End with `report` status `no_change_needed` and evidence; a reviewer must agree.";
  }
  const s = "noDefectFound" in row.body ? undefined : row.body;
  const where = `${row.causeProject ? `${row.causeProject}:` : ""}${row.file ?? s?.file ?? ""}:${row.line ?? s?.line ?? ""}`;
  const cond = s?.condition ?? "";
  const tail = ctx.mode === "enforce"
    ? "You may now edit code."
    : "Neo notes code edits made before a cause.";
  return `Cause recorded (revision ${row.revision}): ${where} — ${cond}\n${tail} ` +
    "Neo marks it supported only when your regression test fails on the base commit and passes at your last commit.";
}

/** Real checks against the disk. `isFile` resolves symlinks and keeps the file inside the folder it belongs to. */
export function fsCauseCheck(o: { folder: string; workRoot: string; testGlobs: string[]; scratchGlobs: string[]; maxBytes: number }): CauseCheckCtx {
  const within = (real: string, root: string): boolean => real === root || real.startsWith(root + sep);
  /** The folder `abs` is meant to be in: the run folder, else the project directory under the work root. */
  const rootOf = (abs: string): string | undefined => {
    if (within(abs, o.folder)) return o.folder;
    if (abs.startsWith(o.workRoot + sep)) {
      const name = abs.slice(o.workRoot.length + 1).split(sep)[0];
      return name ? resolve(o.workRoot, name) : undefined;
    }
    return undefined;
  };
  return {
    folder: o.folder, testGlobs: o.testGlobs, scratchGlobs: o.scratchGlobs,
    projectFolder: (name) => resolveProject(name, o.workRoot),
    isFile(abs) {
      try {
        const root = rootOf(abs);
        if (!root) return false;
        const real = realish(abs);
        if (!within(real, realish(root))) return false;
        return statSync(real).isFile() && !lstatSync(abs).isSymbolicLink();
      } catch { return false; }
    },
    lineCount(abs) {
      try {
        if (statSync(abs).size > o.maxBytes) return undefined;
        const buf = readFileSync(abs);
        if (buf.length > o.maxBytes) return undefined;
        let n = 0;
        for (const b of buf) if (b === 10) n++;
        return buf.length > 0 && buf[buf.length - 1] !== 10 ? n + 1 : n;
      } catch { return undefined; }
    },
  };
}
