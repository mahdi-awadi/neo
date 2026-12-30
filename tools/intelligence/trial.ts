/** Operator-side offline projections. Files imported here never enter a worker prompt or memory store. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { acceptanceDigest } from "../../src/engine/acceptance";
import { SUB_CHAT } from "../../src/engine/chats";
import { gitHead } from "../../src/engine/codebase-memory";
import type { Ledger } from "../../src/engine/ledger";
import { runCommand, runCommandBaseEnv } from "../../src/engine/run-command";
import { findSecret } from "../../src/engine/secret-patterns";
import { canDelegatePortfolio, portfolioPlan, portfolioScope, readPortfolio } from "../../src/engine/workspace-portfolio";
import { exactPortfolioProof, matchingPortfolioTodo } from "../../src/engine/workspace-portfolio-view";
import { projectSerena, readTrialSources, sourcePath, stillCurrent, symbolName } from "./serena-import";

const digest = (record: unknown) => createHash("sha256").update(JSON.stringify(record)).digest("hex");
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(s => !findSecret(s));
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const shared = {
  environment: z.literal("dev"),
  project: z.string().regex(/^[\w.-]{1,100}$/),
  taskId: id,
  requestId: id,
  stamp: hash,
  revision: z.number().int().nonnegative(),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
};
const intent = z.discriminatedUnion("tool", [
  z.strictObject({ ...shared, tool:z.literal("serena"), path:sourcePath, symbol:symbolName,
    files:z.array(sourcePath).min(1).max(8) }),
  z.strictObject({ ...shared, tool:z.literal("hindsight"),
    bank:z.string().regex(/^neo-dev-[a-f0-9]{16}$/),
    query:z.string().min(1).max(160).refine(s => !/[\p{Cc}\p{Cf}]/u.test(s) && !findSecret(s)) }),
]);
export type TrialRequest = z.infer<typeof intent>;
type RecallRequest = Extract<TrialRequest, {tool:"hindsight"}>;
const capture = z.strictObject({ request:intent, response:z.unknown() });
const recall = z.object({ results:z.array(z.object({document_id:z.unknown()})).max(32) });
const lessonId = /^neo-lesson-[a-f0-9]{64}$/;
export const MAX_TRIAL_INPUT_BYTES = 64 * 1024;
const unavailable = {ok:false, reason:"unavailable"} as const;

export interface TrialHost {
  ledger: Ledger;
  workRoot: string;
  folder: string;
  source: "fixture" | "imported";
  /** A host-side switch. An imported request cannot enable the trial. */
  enabled?: boolean;
  solo: () => boolean;
  admitted: () => boolean;
  signal?: AbortSignal;
}

function readScope(host: TrialHost, request: TrialRequest) {
  if (host.enabled !== true || host.signal?.aborted || host.solo() !== false || host.admitted() !== true) throw Error("Trial unavailable");
  const scope = portfolioScope(request.project, host.folder);
  if (!scope || scope.stamp !== request.stamp || !canDelegatePortfolio(scope, host.workRoot)) throw Error("Checkout changed");
  const saved = readPortfolio(host.ledger, scope);
  const task = saved.roadmap.tasks.find(t => t.id === request.taskId);
  if (saved.revision !== request.revision || !task || task.blocker || ["paused","retired"].includes(saved.roadmap.stage)) {
    throw Error("Task unavailable");
  }
  return { scope, saved };
}

async function currentScope(host: TrialHost, request: TrialRequest) {
  readScope(host, request);
  if (await gitHead(host.folder) !== request.head) throw Error("HEAD changed");
  return readScope(host, request);
}

async function git(host: TrialHost, request: TrialRequest, args: string[]) {
  readScope(host, request);
  const env = runCommandBaseEnv();
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const result = await runCommand(["git", ...args], {
    cwd:host.folder, replaceEnv:true, env:{ ...env, GIT_TERMINAL_PROMPT:"0", GIT_NO_REPLACE_OBJECTS:"1",
      GIT_NO_LAZY_FETCH:"1", GIT_ALLOW_PROTOCOL:"", GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1" },
    maxOutputChars:32_768, timeoutMs:750, signal:host.signal,
  });
  if (result.exit !== 0 || result.timedOut || result.truncated) throw Error("Git read unavailable");
  readScope(host, request);
  return result.stdout;
}

export const hindsightBank = (stamp: string) => `neo-dev-${stamp.slice(0,16)}`;
function lessons(host: TrialHost, request: RecallRequest, { scope, saved }: ReturnType<typeof readScope>) {
  if (request.bank !== hindsightBank(scope.stamp)) throw Error("Bank changed");
  const ledger = host.ledger;
  const policy = ledger.acceptedPolicy(scope.folder);
  if (!policy) return [];
  const tasks = new Map(saved.roadmap.tasks.map(t => [t.id, t]));
  return saved.links.flatMap(link => {
    const task = tasks.get(link.taskId)!;
    const plan = "plan" in link ? portfolioPlan(ledger, scope, link.plan) : undefined;
    const todoId = "todoId" in link ? link.todoId : plan?.todoId;
    const todo = todoId !== undefined ? ledger.todoById(todoId) : undefined;
    if (!matchingPortfolioTodo(scope, task, todo, plan?.id) || !todo.orderId) return [];
    if (ledger.orderById(todo.orderId)?.chatId !== SUB_CHAT) return [];
    const proof = exactPortfolioProof(ledger, scope, todo, task, policy);
    if (!proof?.verified) return [];
    const lesson = { taskId:task.id, todoId:todo.id, checkedRevision:proof.checkedRevision,
      verificationId:proof.verificationId, workKind:task.workKind };
    return [{ ...lesson, documentId:`neo-lesson-${digest([request.bank, lesson, policy.hash, acceptanceDigest(todo.acceptance)])}` }];
  });
}

async function verifiedLessons(host: TrialHost, request: RecallRequest) {
  const candidates = lessons(host, request, await currentScope(host, request));
  // A bounded trial cohort. Proofs off the admitted history are ineligible, even if a stale ledger still says done.
  if (candidates.length > 32) throw Error("Trial cohort too large");
  const revisions = new Set(candidates.map(x => x.checkedRevision));
  const reachable = new Set([request.head]);
  for (const revision of revisions) {
    if (revision === request.head) continue;
    try {
      await git(host, request, ["merge-base", "--is-ancestor", revision, request.head]);
      reachable.add(revision);
    } catch { /* Missing or rewritten history cannot prove a lesson. */ }
  }
  const prior = new Set(candidates.map(x => x.documentId));
  return lessons(host, request, await currentScope(host, request))
    .filter(x => prior.has(x.documentId) && reachable.has(x.checkedRevision));
}

/** Export compact facts suitable for an explicitly authorized offline comparison, never a retain operation. */
export async function verifiedLessonCatalog(host: TrialHost, approved: unknown) {
  try {
    const request = intent.parse(approved);
    if (request.tool !== "hindsight") return unavailable;
    return {ok:true as const, source:host.source, lessons:await verifiedLessons(host, request)};
  } catch { return unavailable; }
}

export async function runIntelligenceTrial(host: TrialHost, approved: unknown, imported: string) {
  try {
    if (Buffer.byteLength(imported) > MAX_TRIAL_INPUT_BYTES) return unavailable;
    const request = intent.parse(approved);
    const body = capture.parse(JSON.parse(imported));
    if (JSON.stringify(body.request) !== JSON.stringify(request)) return unavailable;
    if (request.tool === "hindsight") {
      const result = recall.parse(JSON.parse(z.string().max(MAX_TRIAL_INPUT_BYTES).parse(body.response)));
      const allowed = new Set((await verifiedLessons(host, request)).map(row => row.documentId));
      const ids = new Set<string>();
      let rejected = 0;
      for (const entry of result.results) {
        const value = entry.document_id;
        if (typeof value !== "string" || !lessonId.test(value) || !allowed.has(value)) rejected++;
        else ids.add(value);
      }
      return {ok:true as const, source:host.source, documentIds:[...ids], rejected};
    }
    await currentScope(host, request);
    const paths = new Set(request.files);
    if (!paths.has(request.path) || paths.size !== request.files.length) return unavailable;
    const files = await readTrialSources(host.folder, request.head, request.files, args => git(host, request, args));
    const projected = projectSerena(body.response, files, request.path, request.symbol);
    // HEAD alone cannot detect an edited or replaced working file.
    await currentScope(host, request);
    if (!stillCurrent(host.folder, files)) return unavailable;
    return {ok:true as const, source:host.source, ...projected};
  } catch { return unavailable; }
}
