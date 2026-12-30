// Local-only operator commands. A schema is data. A candidate gets no access
// to its evaluator, the journal of decisions or any project's files.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { resolveSchemaFact, schemaFactLine } from "../../src/engine/source-record";
import { createCorrectionTrial, lessons, suggestionSchema } from "../../src/engine/correction-trial";
import { reviewCandidates } from "../../src/engine/corrections";
import { skillCandidates } from "../../src/engine/skill-proposals";
import type { SkillVerdict } from "../../src/engine/skill-gate";
import { openLedger } from "../../src/engine/ledger";
import { CORRECTIONS_DEFAULTS, LEARN_DEFAULTS } from "../../src/engine/learn-cfg";
import { id, utc } from "./events";
import { boundedRead, digest, fail, locked, privateInput, readPrivate, requireFact, savePrivate } from "./private";

const scope = { project: id, approvalRef: id, validUntil: utc };
const source = z.strictObject({
  ...scope, root: z.string().refine(isAbsolute), manifest: z.string().regex(/^(?:[\w@-][\w.-]*\/)*package\.json$/),
  packageName: z.string(), url: z.string().regex(/^repo:\/(?:[\w@-][\w.-]*\/)*[\w-][\w.-]*\.json$/),
  field: z.string(), maxAgeMs: z.int().positive(),
  pin: z.strictObject({ version: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
});
const cacheSchema = z.record(z.string(), z.strictObject({ value: z.unknown(), updatedAt: z.number() }));
export function checkSource(dir: string, request: unknown, now: number, refresh = false) {
  const q = source.parse(request);
  requireFact(Date.parse(q.validUntil) > now, "Source approval expired.");
  const root = resolve(q.root);
  requireFact(root !== sep && realpathSync(root) === root, "Choose an approved, non-symlink package directory.");
  const read = (path: string) => {
    const file = resolve(root, path);
    requireFact(file.startsWith(root + sep) && realpathSync(file) === file, "Source outside the approved directory.");
    return boundedRead(file);
  };
  return locked(dir, () => {
    const file = join(dir, "sources.json");
    const cache = existsSync(file) ? cacheSchema.parse(readPrivate(file)) : {};
    const key = (k: string) => digest(JSON.stringify([root, q.manifest, k]));
    let reads = 0;
    const fact = resolveSchemaFact({ ...q, now, manifest: read(q.manifest) }, {
      refresh, pin: q.pin, ledger: {
        getMeta: k => cache[key(k)],
        setMeta: (k, value, updatedAt) => {
          cache[key(k)] = { value, updatedAt };
          savePrivate(file, cache);
        },
      },
      readApproved: url => { reads++; return read(url.slice("repo:/".length)); },
    });
    return { fact, reads, context: schemaFactLine(q.project, fact).join("\n") };
  });
}

/** Run once on demand. A refused source cannot influence another entry or force a refresh. */
export function sweepSources(dir: string, input: unknown, now: number) {
  const list = z.array(z.unknown()).min(1).max(50).parse(input);
  const result = { known: 0, unknown: 0, refused: 0, reads: 0, items: [] as Array<{ index: number; status: string; context?: string }> };
  for (const [index, query] of list.entries()) {
    try {
      const reading = checkSource(dir, query, now);
      result[reading.fact.status]++;
      result.reads += reading.reads;
      result.items.push({ index, status: reading.fact.status, context: reading.context });
    } catch {
      result.refused++;
      result.items.push({ index, status: "refused" });
    }
  }
  return result;
}

const lesson = z.enum(["reproduce-first", "check-callers"]);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const reviewSchema = z.strictObject({
  ...scope, folder: z.string().refine(isAbsolute), cohort: id,
  live: z.strictObject({ sha: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/), cfgHash: hash }),
  classified: z.array(z.strictObject({ id: z.int().positive(), lesson })).min(2).max(100),
  previous: lesson.optional(),
});
const commands = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("propose"), suggestion: suggestionSchema }),
  z.strictObject({ type: z.literal("score") }),
  z.strictObject({ type: z.literal("approve"), reviewer: id, digest: hash }),
  z.strictObject({ type: z.literal("reject"), reviewer: id }),
  z.strictObject({ type: z.literal("revert"), reviewer: id }),
  z.strictObject({ type: z.literal("rule"), project: id }),
]);
const scoreRecord = z.strictObject({
  result: z.enum(["won", "lost", "none"]), why: z.string(), liveRate: z.number().optional(), trialRate: z.number().optional(),
  liveTokens: z.number().optional(), trialTokens: z.number().optional(),
});
const stateSchema = z.strictObject({
  suggestion: suggestionSchema, proposedAt: z.int(), expiresAt: z.int(), reviewHash: hash, previous: lesson.optional(),
  status: z.enum(["pending", "review", "approved", "rejected", "reverted", "expired", "invalidated"]),
  scoreDigest: hash.optional(), events: z.array(z.strictObject({
    at: z.int(), action: id, reviewer: id.optional(), digest: hash.optional(), score: scoreRecord.optional(),
  })),
});
type State = z.infer<typeof stateSchema>;
type Review = z.infer<typeof reviewSchema>;
interface Result {
  status: State["status"];
  candidate?: { slug: string; text: string; cfgHash: string };
  lesson?: keyof typeof lessons;
  text?: string;
  expiresAt?: number;
  score?: SkillVerdict;
  digest?: string;
}

function gate(dir: string, state: State, review: Review, at: number) {
  requireFact(digest(JSON.stringify(review)) === state.reviewHash, "The approved evaluation scope changed.");
  const ledger = openLedger(privateInput(join(dir, "ledger.db")), { readonly: true });
  const { project, folder, live, cohort } = review;
  const cfg = CORRECTIONS_DEFAULTS;
  const rows = ledger.correctionsSince(state.proposedAt - cfg.lookbackDays * 86_400_000, { project })
    .filter(r => r.at <= state.proposedAt && (!r.folder || r.folder === folder));
  const ids = review.classified.map(r => r.id);
  requireFact(ids.length === new Set(ids).size, "Duplicate correction classification.");
  const group = reviewCandidates(rows, [], cfg, state.proposedAt)
    .find(g => state.suggestion.evidence.every(i => g.rows.some(r => r.id === i)));
  requireFact(group, "A fresh repeated correction group is required.");
  const skills = LEARN_DEFAULTS.skills;
  const verified = skillCandidates({ ledger, cfg: skills, now: state.proposedAt }).filter(v => v.project === project && v.folder === folder);
  const entries = ledger.goldenEntries(cohort).filter(r => r.project === project);
  const held = new Set(entries.map(r => r.todoId));
  const runs = ledger.replayRunsByHarness(cohort).filter(r => held.has(r.todoId) && r.harnessSha === live.sha);
  const trial = createCorrectionTrial(state.suggestion, {
    ledger: { goldenEntries: () => entries, replayRunsByHarness: () => runs, recordEvent: () => {} },
    cohort, live, verified, skills, now: () => at, previous: review.previous,
    classified: new Map(review.classified.map(c => [c.id, c.lesson])),
    review: { cfg, now: state.proposedAt, rows: new Map(group.rows.map(r => [r.id, r])), gateIds: new Set(ids),
      proposals: [], policyRules: false, raisedThisRun: 0 },
  });
  requireFact(!("refused" in trial), "The correction gate refused this evidence.");
  const selected = runs.filter(r => r.harnessCfg === live.cfgHash || r.harnessCfg === trial.candidate.cfgHash);
  requireFact(selected.every(r => r.endedAt !== undefined && r.startedAt !== undefined && r.startedAt <= r.endedAt
    && r.endedAt <= at && (r.harnessCfg === live.cfgHash || r.startedAt >= state.proposedAt)),
    "Replay timing is missing or outside this trial.");
  const score = trial.evaluate();
  const fingerprint = digest(JSON.stringify([state.reviewHash, state.suggestion, trial.candidate, entries, selected, score]));
  return { trial, score, fingerprint };
}

export function correction(dir: string, request: unknown, now: number): Result {
  const cmd = commands.parse(request);
  return locked(dir, () => {
    const file = join(dir, "lesson.json");
    const readReview = () => reviewSchema.parse(readPrivate(join(dir, "review.json")));
    let state: State;
    if (cmd.type === "propose") {
      requireFact(!existsSync(file), "Use a new private directory for each trial.");
      const review = readReview();
      requireFact(cmd.suggestion.project === review.project && Date.parse(review.validUntil) > now, "Review scope missing or expired.");
      state = {
        suggestion: cmd.suggestion, proposedAt: now, reviewHash: digest(JSON.stringify(review)), previous: review.previous,
        expiresAt: Math.min(Date.parse(review.validUntil), now + CORRECTIONS_DEFAULTS.probationDays * 86_400_000),
        status: "pending", events: [],
      };
    } else {
      state = stateSchema.parse(readPrivate(file));
      requireFact(now >= (state.events.at(-1)?.at ?? state.proposedAt), "Check the clock.");
    }
    function save(action: string, reviewer?: string, scoreDigest?: string, score?: SkillVerdict) {
      state.events.push({ at: now, action, reviewer, digest: scoreDigest, score });
      savePrivate(file, state);
    }
    const response = (selected?: keyof typeof lessons): Result => ({
      status: state.status, expiresAt: state.expiresAt, ...(selected && { lesson: selected, text: lessons[selected] }),
    });
    if (cmd.type === "rule") requireFact(cmd.project === state.suggestion.project, "Out of scope.");
    if (cmd.type === "revert" || cmd.type === "reject") {
      requireFact(cmd.type === "revert" ? state.status === "approved" : ["pending", "review"].includes(state.status),
        "This action does not apply to the trial.");
      state.status = cmd.type === "revert" ? "reverted" : "rejected";
      save(cmd.type, cmd.reviewer);
      return response(state.previous);
    }
    if (["pending", "review", "approved"].includes(state.status) && now >= state.expiresAt) {
      state.status = "expired";
      save("expire");
    }
    if (cmd.type === "rule") {
      if (state.status !== "approved") return response(state.previous);
      try {
        const { fingerprint, score } = gate(dir, state, readReview(), now);
        if (state.scoreDigest === fingerprint && score.result === "won") return response(state.suggestion.lesson);
      } catch { /* Missing scope, evidence or readable snapshot disables the isolated overlay. */ }
      state.status = "invalidated";
      save("invalidate");
      return response(state.previous);
    }
    requireFact(state.status === "pending" || state.status === "review", "Trial closed or expired.");
    const { trial, score, fingerprint } = gate(dir, state, readReview(), now);
    if (cmd.type === "propose") {
      save("propose");
      return { ...response(state.previous), candidate: trial.candidate };
    }
    if (cmd.type === "approve") {
      requireFact(state.status === "review" && state.scoreDigest === cmd.digest && fingerprint === cmd.digest
        && trial.review("approve", cmd.reviewer), "Score missing, changed or ineligible.");
      state.status = "approved";
      save("approve", cmd.reviewer, fingerprint);
      return response(state.suggestion.lesson);
    }
    state.status = score.result === "won" ? "review" : "pending";
    state.scoreDigest = fingerprint;
    save("score", undefined, fingerprint, score);
    return { ...response(), score, digest: fingerprint };
  });
}

if (import.meta.main) {
  try {
    const [type, dir, arg, reviewer] = process.argv.slice(2);
    if (type === "sweep") {
      const r = sweepSources(dir!, readPrivate(arg!), Date.now());
      console.log(JSON.stringify(r, null, 2));
      if (r.unknown || r.refused) process.exitCode = 1;
    } else if (type === "schema" || type === "refresh") {
      const r = checkSource(dir!, readPrivate(arg!), Date.now(), type === "refresh");
      console.log(JSON.stringify(r, null, 2));
      if (r.fact.status !== "known") process.exitCode = 1;
    } else {
      const cmd = type === "propose" ? { type, suggestion: readPrivate(arg!) } : type === "score" ? { type }
        : type === "approve" ? { type, digest: arg, reviewer } : type === "rule" ? { type, project: arg } : { type, reviewer: arg };
      const r = correction(dir!, cmd, Date.now());
      console.log(JSON.stringify(r, null, 2));
      if (r.status === "invalidated" || r.status === "expired" || (r.score && r.score.result !== "won")) process.exitCode = 1;
    }
  } catch (error) { fail(error); }
}
