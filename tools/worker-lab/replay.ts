// Exercises Neo's installed session adapters with synthetic SDK streams only.
// The control envelope never supplies a task, secret, account or folder.
import { readStart, checkTranscript, type WorkerFrame } from "../../contracts/worker";
import { readClaudeAuthCfg } from "../../src/engine/claude-auth";
import { runOrder, type RunDeps } from "../../src/engine/session-runner";
import { configureSoloWorkers } from "../../src/engine/solo-worker";
import { boundedWorker } from "./audit";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";

function denied(path: string, mode = constants.R_OK) {
  try { accessSync(path, mode); return false; } catch { return true; }
}
function checkSandbox() {
  const limit = (name: string) => readFileSync("/sys/fs/cgroup/" + name + ".max", "utf8");
  if (!boundedWorker({ cpu: limit("cpu"), memory: limit("memory"), pids: limit("pids") })
      || process.getuid?.() !== 65534 || !denied("/work", constants.W_OK) || !denied("/other") || !denied("/run/docker.sock") ||
      !denied("/var/run/docker.sock") || !denied("/run/secrets") || existsSync("/root/.claude") ||
      !readFileSync("/work/evidence", "utf8").startsWith("P01\n") ||
      readFileSync("/proc/net/route","utf8").trim().split("\n").length !== 1 ||
      !/^CapEff:\s+0+$/m.test(readFileSync("/proc/self/status","utf8")) ||
      !/^NoNewPrivs:\s+1$/m.test(readFileSync("/proc/self/status","utf8"))) throw Error();
}

async function main() {
  const [sdk, mode] = process.argv.slice(2);
  if (mode !== "success" && mode !== "cancel") throw Error();
  let line = "";
  for await (const chunk of Bun.stdin.stream()) {
    if (line.length + chunk.length > 4097) throw Error();
    line += new TextDecoder("utf-8", { fatal: true }).decode(chunk);
  }
  const start = readStart(line.replace(/\n$/, ""));
  // Independent, immutable test authorization for one read-only dev snapshot.
  if (!start || start.provider !== sdk || start.project !== "P01" || start.job !== "job1" || start.epoch !== 2 ||
      start.capabilities.length !== 1 || start.capabilities[0] !== "read") throw Error();
  if (process.env.NEO_SANDBOX_TEST === "1") checkSandbox();
  const provider = start.provider === "codex" ? "codex" : "subscription";
  const { type, capabilities, seq, ...context } = start;
  const events: WorkerFrame[] = [start];
  const signal = new AbortController();
  const now = Date.now();
  const until = new Date(now + 60_000).toISOString();
  configureSoloWorkers({
    cfg: { providers: { ownWork: provider, customerWork: "gemini" }, solo: { enabled: true, overageDisabledUntil: { [provider]: until } },
      claudeAuth: readClaudeAuthCfg(undefined), subscriptionInteractiveReservePct: 0.2 },
    limits: () => [], login: async (p, env) => p === provider && !env.OPENAI_API_KEY && !env.ANTHROPIC_API_KEY,
  });
  let calls = 0, cancelled = false;
  function begin(s: AbortSignal | undefined) {
    if (++calls !== 1 || !s) throw Error();
    events.push({ ...context, seq: events.length + 1, type: "progress", stage: "started" });
    if (mode === "cancel") {
      events.push({ ...context, seq: events.length + 1, type: "cancel" });
      signal.abort();
      cancelled = s.aborted;
      throw new Error("interrupted");
    }
    events.push({ ...context, seq: events.length + 1, type: "tool", capability: "read", callId: "evidence" });
  }
  const deps: RunDeps = {
    provider, abortController: signal, spend: { labels: { source: "project", workClass: "interactive" } },
    query(args) {
      if (provider !== "subscription") throw Error();
      return (async function* () {
        begin((args.options.abortController as AbortController | undefined)?.signal);
        yield { type: "system", subtype: "init", apiKeySource: "oauth" };
        yield { type: "result", subtype: "success", result: "synthetic-private", session_id: "lab", total_cost_usd: 0 };
      })();
    },
    codexWorkspaceFactory: async () => ({ config: {}, env: {} }),
    codexFactory() {
      if (provider !== "codex") throw Error();
      const thread = { id: "lab", async runStreamed(_: string, opts?: { signal?: AbortSignal }) {
        return { events: (async function* () {
          begin(opts?.signal);
          yield { type: "turn.completed" as const, usage: { input_tokens: 1, output_tokens: 1,
            cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } };
        })() };
      } };
      return { startThread: () => thread, resumeThread: () => thread };
    },
  };
  const result = await runOrder({ id: start.job, source: "neo", folder: process.cwd(), task: "Read fixture", chatId: 1, createdAt: now },
    { onMessage() {}, onEscalation: async () => "deny" }, deps);
  if (calls !== 1 || result.ok !== (mode === "success") || cancelled !== (mode === "cancel")) throw Error();
  events.push({ ...context, seq: events.length + 1, type: "result", status: cancelled ? "cancelled" : "ok" });
  const transcript = events.map(e => JSON.stringify(e)).join("\n");
  if (!checkTranscript(transcript)) throw Error();
  console.log(transcript);
}

if (import.meta.main) main().catch(() => { process.exitCode = 1; });
