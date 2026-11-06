// The `ask_operator` MCP tool: the ONE structured way a worker raises a BLOCKING decision to the
// operator. Extracted from `neoMcpServers` (dispatch.ts) so a loop worker (WCCA W2 §4.5) can get the
// same tool, alone, without any other `neo` tool. It never raises a decision itself: the caller passes
// `raise` (dispatch's `raiseOperatorDecision`, the one path for decisions), so there is no second
// implementation and no import cycle.
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { checkDecision, DECISION_LIMITS, MAX_OPTIONS, type DecisionInput, type StructuredAsk } from "./structured-question";
import type { Cause } from "./ledger";

/** Order-id marker of a decision raised by a loop worker: `loop:<name>`. No order has such an id, so a
 *  loop decision is never found by an order lookup; `answerDecision` reads it to never resume anything. */
export const LOOP_DECISION_PREFIX = "loop:";
export const loopDecisionMarker = (name: string): string => `${LOOP_DECISION_PREFIX}${name}`;
export const isLoopDecision = (d: { orderId?: string }): boolean => d.orderId?.startsWith(LOOP_DECISION_PREFIX) === true;

export interface AskOperatorEnv {
  /** `raiseOperatorDecision` bound to the caller's deps. */
  raise: (params: { project?: string; folder?: string; orderId?: string; sessionId?: string; chatId: number; question: string; spec: StructuredAsk; cause?: Cause }) => Promise<string>;
  replyChat: number;
  folder: string;
  projectName?: string;
  orderId?: string;
  sessionId?: string;
  /** Where the decision is filed; a string is a refusal text. */
  causeFor: (thread: string | undefined, title: string) => Cause | string | undefined;
  /** Set only for the dispatcher (it serves many threads): adds the optional `thread` argument. */
  threadArg?: z.ZodTypeAny;
  /** A loop worker: the decision is marked `loop:<name>`, and the answer reaches the next fire. */
  loopName?: string;
}

const BASE_DESCRIPTION =
  "Raise ONE decision the operator must make before this work can proceed (e.g. \"Postgres or Mongo?\", \"which design?\", \"I need the prod API key\"). " +
  "BEFORE you call this, challenge yourself: (1) trace the real root cause in the code, not the symptom; (2) determine the correct industry-standard fix, not the quickest patch; (3) criticize your own options and drop any that are only workarounds. " +
  "Escalate ONLY a decision that is genuinely the operator's: product/UX policy, cost, an irreversible or external action, or a real trade-off between two sound options. If there is one correct standard fix, do it and report — do NOT ask. " +
  "Raise exactly one decision per call — never bundle several; call ask_operator once per decision. " +
  "WRITE THE CARD FOR A NON-TECHNICAL READER who has not seen your work, in the operator's language when you know it: a plain `title` (the question), a `context` that says what is happening and why a choice is needed, 2–5 `options` each with a short plain `label` (it is a button) and an `explanation` of what happens if it is picked — its effect and its risk or cost — and `recommended` (one of the labels + a one-line reason). " +
  "No ADR numbers, code names, file paths or abbreviations unless you explain them in brackets right after; labels must be plain words. The engine rejects a card that breaks these rules and tells you what to rewrite. " +
  "It goes to the operator's Decisions channel and is tracked until they answer. Set `multiSelect: true` when the operator may pick SEVERAL options (they tap each, then Submit). ";
const SESSION_TAIL =
  "After calling this, CHECK-POINT your work (commit green work / write a WIP note) and STOP — their answer will resume this session as a follow-up message. Do NOT guess a default and continue.";
const LOOP_TAIL =
  "After calling this, STOP this run: nothing resumes it. The answer is written into the brief of this loop's next fire. Do NOT guess a default and continue.";

export function askOperatorTool(env: AskOperatorEnv): SdkMcpToolDefinition<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const loop = env.loopName !== undefined;
  return tool(
    "ask_operator",
    BASE_DESCRIPTION + (loop ? LOOP_TAIL : SESSION_TAIL),
    {
      title: z.string().describe(`the question, in plain words (at most ${DECISION_LIMITS.title} characters)`),
      context: z
        .string()
        .describe(`what is happening and why a decision is needed, for someone who has not seen your work (at most ${DECISION_LIMITS.context} characters)`),
      options: z
        .array(
          z.object({
            label: z.string().describe(`short plain button text (at most ${DECISION_LIMITS.label} characters, no code names)`),
            explanation: z
              .string()
              .describe(`what happens if the operator picks this: its effect, and its risk or cost (at most ${DECISION_LIMITS.explanation} characters)`),
          }),
        )
        .describe(`2–${MAX_OPTIONS} defensible options, each explained`),
      recommended: z
        .object({
          option: z.string().describe("exactly one of the option labels"),
          reason: z.string().describe(`one line: why you recommend it (at most ${DECISION_LIMITS.reason} characters)`),
        })
        .describe("the option you advise; the decision still stays with the operator"),
      multiSelect: z
        .boolean()
        .optional()
        .describe("set true when the operator may choose SEVERAL of the options (tap each, then Submit); default single choice"),
      // Only the dispatcher serves many threads at once, so only it names one (ADR-0053).
      ...(env.threadArg ? { thread: env.threadArg } : {}),
    },
    async (args: DecisionInput & { thread?: string }) => {
      // The engine's gate (ADR-0049): a card the operator could not understand is bounced back with
      // every problem named, so the worker rewrites it — nothing is raised or posted.
      const checked = checkDecision(args);
      if (!checked.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                "Not raised — the operator could not decide from this card. Rewrite it for a non-technical reader and call ask_operator again:\n" +
                checked.problems.map((p) => `- ${p}`).join("\n"),
            },
          ],
        };
      }
      const spec = checked.ask;
      const cause = env.causeFor(env.threadArg ? args.thread : undefined, spec.title ?? args.title);
      if (typeof cause === "string") return { isError: true, content: [{ type: "text" as const, text: cause }] };
      const id = await env.raise({
        project: env.projectName,
        folder: env.folder,
        ...(env.sessionId ? { sessionId: env.sessionId } : {}),
        orderId: env.loopName !== undefined ? loopDecisionMarker(env.loopName) : env.orderId,
        chatId: env.replyChat,
        question: spec.title ?? args.title,
        spec,
        cause,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: loop
              ? `Raised with the operator (decision #${id.slice(0, 8)}). STOP this run now. The answer will be in this loop's next fire. Do not assume a default.`
              : `Raised with the operator (decision #${id.slice(0, 8)}). Check-point your work (commit green work / write a WIP note) and STOP — ` +
                `the operator's answer will resume this session as a follow-up. Do not assume a default.`,
          },
        ],
      };
    },
  );
}
