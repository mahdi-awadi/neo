// A classifier second opinion on an unknown-tool deny (plan v2 S.3, D6 c). On a loop, every escalation is denied, so a
// tool the governor does not know ("unrecognized tool: X") is always refused, even a harmless one. With
// `unknownToolJudge.enabled`, a judge (the `judge` worker profile, Sonnet by default, zero tools, no MCP) looks at that
// one call. The deterministic rule still decides: the judge can only say "agree" (the deny stands) or "card" (the
// operator is asked, through the approval desk). It can never allow. Any error, a run over the cap, or no card
// channel keeps the deny. Each opinion is recorded as an `unknown_tool_judge` event (with the operator's answer when a
// card was raised): the agreement stats. Never used for customer work.
import type { Order } from "../types";
import { isUnknownToolReason } from "./governor";
import { TAINTED_DISALLOWED_TOOLS } from "./tainted-tools";
import { runOrder, type RunDeps, type RunHandlers } from "./session-runner";

/** Config `unknownToolJudge` (docs/CONFIG.md). */
export interface UnknownToolJudgeCfg {
  /** Off by default: every unknown-tool escalation on a loop is a plain deny, as before. */
  enabled: boolean;
  /** The judge model (an alias or id; `models` pins aliases). */
  model: string;
  /** The most judge runs in one loop fire; past it the deny stands without a judge. */
  maxPerRun: number;
  /** The most characters of the call's input the judge sees. */
  inputChars: number;
}

export const DEFAULT_UNKNOWN_TOOL_JUDGE_CFG: Readonly<UnknownToolJudgeCfg> = Object.freeze({ enabled: false, model: "sonnet", maxPerRun: 3, inputChars: 2000 });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

/** Read `unknownToolJudge`, key by key: a bad value keeps its default and adds one warning. */
export function readUnknownToolJudgeCfg(raw: unknown, warn: (m: string) => void = () => {}): UnknownToolJudgeCfg {
  const r = isObj(raw) ? raw : {};
  const d = DEFAULT_UNKNOWN_TOOL_JUDGE_CFG;
  const out: UnknownToolJudgeCfg = { ...d };
  const take = <K extends keyof UnknownToolJudgeCfg>(k: K, ok: (v: unknown) => boolean, why: string): void => {
    if (r[k] === undefined) return;
    if (ok(r[k])) out[k] = r[k] as UnknownToolJudgeCfg[K];
    else warn(`config: unknownToolJudge.${k} ${why}; using the default`);
  };
  take("enabled", (v) => typeof v === "boolean", "must be true or false");
  take("model", (v) => typeof v === "string" && v.trim() !== "", "must be a model name");
  take("maxPerRun", posInt, "must be a whole number of 1 or more");
  take("inputChars", posInt, "must be a whole number of 1 or more");
  return out;
}

/** The judge has no tools: the tainted-brief deny list plus the read tools (it judges the call text only). */
export const JUDGE_NO_TOOLS: readonly string[] = [
  ...TAINTED_DISALLOWED_TOOLS, "Read", "Glob", "Grep", "NotebookRead", "MultiEdit", "TodoWrite", "Monitor", "BashOutput", "Skill",
  "ListMcpResources", "ReadMcpResource", "AskUserQuestion",
];

/** What the judge may say. There is no "allow": the type makes it unrepresentable. */
export type JudgeOpinion = "agree" | "card";

export interface ToolCall { tool: string; input: Record<string, unknown> }

/** The marker every judge brief starts with. */
const MARK = "[UNKNOWN-TOOL-JUDGE]";

function brief(call: ToolCall, folder: string, max: number): string {
  let input: string;
  try {
    input = JSON.stringify(call.input);
  } catch {
    input = "(unreadable input)";
  }
  if (input.length > max) input = `${input.slice(0, max)}…(${input.length - max} more characters)`;
  return [
    MARK,
    `An unattended loop in ${folder} called a tool that Neo's rules do not know, so the call is denied.`,
    `Tool: ${call.tool}`,
    `Input: ${input}`,
    "",
    "Is this call plausibly safe and useful enough that the operator should be asked to allow it?",
    "Answer with one word on the last line: ASK (ask the operator) or DENY (keep the deny).",
    "If you are unsure, or the call could change data, send data out, spend money or reach production, answer DENY.",
  ].join("\n");
}

/** One judge run on one call. "card" only when the answer's last non-empty line is exactly `ASK`; anything else, a
 *  failed run or a throw is "agree" (the deny stands). The run has zero tools and no MCP server. */
export async function judgeUnknownTool(
  call: ToolCall,
  deps: { cfg: UnknownToolJudgeCfg; run?: typeof runOrder; runDeps: RunDeps; folder: string; signal?: AbortSignal },
): Promise<JudgeOpinion> {
  try {
    if (deps.signal?.aborted) return "agree";
    const order: Order = { id: crypto.randomUUID(), source: "neo", folder: deps.folder, task: brief(call, deps.folder, deps.cfg.inputChars), chatId: -1, createdAt: Date.now() };
    const runDeps: RunDeps = {
      ...deps.runDeps,
      model: deps.runDeps.model ?? deps.cfg.model,
      disallowedTools: [...new Set([...(deps.runDeps.disallowedTools ?? []), ...JUDGE_NO_TOOLS])],
      mcpServers: {},
    };
    const handlers: RunHandlers = { onMessage: () => {}, onEscalation: async () => "deny" };
    const res = await (deps.run ?? runOrder)(order, handlers, runDeps);
    if (!res.ok) return "agree";
    const last = res.summary.split("\n").map((l) => l.trim()).filter(Boolean).pop();
    return last === "ASK" ? "card" : "agree";
  } catch {
    return "agree";
  }
}

/** The `onEscalation` of a loop run with the second opinion. Only an exact unknown-tool reason on own work reaches the
 *  judge; every other escalation is the plain deny of an autonomous run. `ask` raises the operator card (absent = no
 *  channel: deny). `record` writes the agreement stats. One instance per fire: `maxPerRun` counts within it. */
export function unknownToolEscalation(d: {
  cfg: UnknownToolJudgeCfg;
  customer: boolean;
  judge: (call: ToolCall, signal?: AbortSignal) => Promise<JudgeOpinion>;
  ask?: (reason: string, signal?: AbortSignal) => Promise<"allow" | "deny">;
  record: (kind: string, data: Record<string, unknown>) => void;
}): RunHandlers["onEscalation"] {
  let judged = 0;
  const note = (data: Record<string, unknown>): void => {
    try {
      d.record("unknown_tool_judge", data);
    } catch {
      /* an observer never changes the verdict */
    }
  };
  return async (reason, signal, call) => {
    if (!d.cfg.enabled || d.customer || !call || !isUnknownToolReason(reason, call.tool)) return "deny";
    if (judged >= d.cfg.maxPerRun) {
      note({ tool: call.tool, opinion: "capped" });
      return "deny";
    }
    judged++;
    let opinion: JudgeOpinion;
    try {
      opinion = await d.judge(call, signal);
    } catch {
      note({ tool: call.tool, opinion: "error" });
      return "deny";
    }
    if (opinion !== "card") {
      note({ tool: call.tool, opinion: "agree" });
      return "deny";
    }
    if (!d.ask) {
      note({ tool: call.tool, opinion: "no_channel" });
      return "deny";
    }
    let answer: "allow" | "deny";
    try {
      answer = (await d.ask(`${reason}\n\nA second opinion thinks this call may be safe. Neo's rule denies it unless you allow it.`, signal)) === "allow" ? "allow" : "deny";
    } catch {
      answer = "deny";
    }
    note({ tool: call.tool, opinion: "card", operator: answer });
    return answer;
  };
}
