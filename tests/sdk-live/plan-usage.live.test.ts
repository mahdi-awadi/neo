/**
 * P0 T1 live probes (ADR-0113, spec §10 P1-P3): the experimental plan-usage control call.
 * Skipped unless NEO_SDK_LIVE=1. The probes never print a money value: `extra_usage` is reported by its keys only.
 * Each control call is wrapped, and `report()` runs before any `expect`, so a failed call still leaves its facts.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { allowAll, ALLOWED_TOOLS, liveSession, PROBE_TIMEOUT_MS, probeModel, report, SKIP_LIVE, withTempDir, type Collected } from "./probe-kit";

// The one place outside plan-usage.ts that names the method: this probe tests the SDK itself.
const METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});

async function callUsage(q: unknown): Promise<{ ms: number; answer?: Raw; error?: string }> {
  const fn = obj(q)[METHOD];
  if (typeof fn !== "function") return { ms: 0, error: "method missing" };
  const t = performance.now();
  try {
    const answer = obj(await (fn as (o: { skipBehaviors: boolean }) => Promise<unknown>).call(q, { skipBehaviors: true }));
    return { ms: Math.round(performance.now() - t), answer };
  } catch (e) {
    return { ms: Math.round(performance.now() - t), error: String(e) };
  }
}

/** Windows without money: utilization and reset per key, `model_scoped` by name, `extra_usage` by keys only. */
function windowsOf(answer: Raw | undefined): Raw {
  const rl = answer?.rate_limits;
  if (!rl || typeof rl !== "object") return { rate_limits: rl ?? "absent" };
  const out: Raw = {};
  for (const [k, v] of Object.entries(rl as Raw)) {
    if (k === "extra_usage") { out[k] = v && typeof v === "object" ? { keys: Object.keys(v as Raw) } : v; continue; }
    if (k === "model_scoped") {
      out[k] = Array.isArray(v) ? v.map((m) => ({ display_name: obj(m).display_name, utilization: obj(m).utilization, resets_at: obj(m).resets_at })) : v;
      continue;
    }
    out[k] = v && typeof v === "object" ? { utilization: obj(v).utilization, resets_at: obj(v).resets_at } : v;
  }
  return out;
}

const counts = (c: Collected) => ({
  assistant: c.all.filter((x) => x.msg.type === "assistant").length,
  results: c.results.length,
});

/** Assistant lines in the session's transcript (read-only), or undefined when the file is not found. */
function transcriptAssistantLines(sessionId: string | undefined): number | undefined {
  if (!sessionId) return undefined;
  const root = join(homedir(), ".claude", "projects");
  try {
    for (const d of readdirSync(root)) {
      const p = join(root, d, `${sessionId}.jsonl`);
      if (!existsSync(p)) continue;
      return readFileSync(p, "utf8").split("\n").filter((l) => l.includes('"type":"assistant"')).length;
    }
  } catch { /* not readable: unknown */ }
  return undefined;
}

const rateLimitEvents = (c: Collected) =>
  c.all.filter((x) => x.msg.type === "rate_limit_event").map((x) => {
    const i = obj(x.msg.rate_limit_info);
    return { type: i.rateLimitType, utilization: i.utilization, resetsAt: i.resetsAt, status: i.status };
  });

test.skipIf(SKIP_LIVE)("P1 plan usage on a session at rest returns windows and makes no model call", async () => {
  await withTempDir(async (dir) => {
    const s = liveSession(dir);
    try {
      s.send("Reply with the single word: ready");
      await s.waitFor((c) => c.results.length >= 1, 90_000, "turn 1");
      await s.waitFor((c) => c.all.some((x) => x.msg.subtype === "session_state_changed" && x.msg.state === "idle"), 30_000, "idle").catch(() => undefined);
      const before = counts(s.collected);
      const linesBefore = transcriptAssistantLines(s.collected.sessionId);
      const r = await callUsage(s.q);
      await new Promise((res) => setTimeout(res, 2_000));
      const after = counts(s.collected);
      const linesAfter = transcriptAssistantLines(s.collected.sessionId);
      report("P1", {
        latencyMs: r.ms, error: r.error, keys: r.answer ? Object.keys(r.answer) : undefined,
        subscription_type: r.answer?.subscription_type, rate_limits_available: r.answer?.rate_limits_available,
        behaviors: r.answer ? (r.answer.behaviors === null ? "null" : typeof r.answer.behaviors) : undefined,
        windows: windowsOf(r.answer), streamBefore: before, streamAfter: after, transcriptAssistantBefore: linesBefore, transcriptAssistantAfter: linesAfter,
      });
      expect(r.error).toBeUndefined();
      expect(after).toEqual(before);
    } finally { s.close(); }
  });
}, PROBE_TIMEOUT_MS);

test.skipIf(SKIP_LIVE)("P2 usage-call seven_day unit against a rate_limit_event", async () => {
  await withTempDir(async (dir) => {
    const s = liveSession(dir);
    try {
      s.send("Reply with the single word: ready");
      await s.waitFor((c) => c.results.length >= 1, 90_000, "turn 1");
      const r = await callUsage(s.q);
      const events = rateLimitEvents(s.collected);
      const week = obj(obj(r.answer?.rate_limits).seven_day);
      const sameWindow = events.filter((e) => e.type === "seven_day");
      const withNumber = sameWindow.find((e) => typeof e.utilization === "number");
      report("P2", {
        error: r.error, usageSevenDay: { utilization: week.utilization, resets_at: week.resets_at },
        events, verdict: withNumber ? "compare" : "inconclusive: no seven_day event with a number in this run",
      });
      expect(r.error).toBeUndefined();
    } finally { s.close(); }
  });
}, PROBE_TIMEOUT_MS);

test.skipIf(SKIP_LIVE)("P3 usage call after a one-shot result", async () => {
  await withTempDir(async (dir) => {
    // A one-shot query ends its stream after the result; the call is made inside the stream, on the result message.
    const q = query({ prompt: "Reply with the single word: ready", options: { cwd: dir, model: probeModel(), settingSources: [], permissionMode: "default", allowedTools: ALLOWED_TOOLS, canUseTool: allowAll } as never });
    let r: { ms: number; answer?: Raw; error?: string } | undefined;
    for await (const m of q as AsyncIterable<{ type: string }>) {
      if (m.type === "result" && !r) r = await callUsage(q);
    }
    const afterEnd = await callUsage(q);
    report("P3", {
      onResult: { latencyMs: r?.ms, error: r?.error, available: r?.answer?.rate_limits_available, windows: windowsOf(r?.answer) },
      afterStreamEnd: { latencyMs: afterEnd.ms, error: afterEnd.error },
    });
    expect(r?.error).toBeUndefined();
  });
}, PROBE_TIMEOUT_MS);
