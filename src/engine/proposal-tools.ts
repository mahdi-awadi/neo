// The loop-only proposal tools (WCCA W7 T27/T31, ADR-0100, spec §3.6, §9.7). Zod in, text out, never a throw. A tool only
// SUGGESTS: the engine's check (`checkTidy`) decides, and the operator's Apply is what changes anything. These tools
// are attached to the proposer loops' own MCP server and to no other run (dispatch, consult, ingress never get them).
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { nodeNoteFs } from "./memory-dir";
import { RULE_PROPOSAL_KINDS } from "./learn-cfg";
import { raiseRuleProposal, raiseTidyProposal, readSnapshot, type ProposalDeps } from "./proposals";

export const PROPOSE_MEMORY_EDIT = "propose_memory_edit";

export const PROPOSE_MEMORY_EDIT_DESCRIPTION =
  "Propose a smaller auto-memory for the project of this run. Give the NEW index text (`index`), the notes to remove " +
  "(`remove`, plain .md file names) and the notes to rewrite in full (`rewrite`). The engine checks it: it never " +
  "removes or rewrites a note of a protected type, every remaining note must stay linked from the index, the index " +
  "must fit the load limit and the total size must not grow. A refusal comes back with its reason; fix it and call " +
  "again. Nothing changes until the operator applies the proposal.";

const shape = {
  project: z.string().describe("the project of this run (as the gate output names it)"),
  index: z.string().describe("the complete new MEMORY.md text"),
  remove: z.array(z.string()).describe("note file names to remove"),
  rewrite: z.array(z.object({ file: z.string(), text: z.string() })).describe("notes to rewrite: file name and the complete new text"),
  why: z.string().describe("why this is safe and smaller, in plain words (at most 600 characters)"),
};
const schema = z.object(shape);

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const refused = (reason: string) => text(`Refused: ${reason}`);

/** `propose_memory_edit`. `project` is the project of the running fire (the gate's choice, read at call time): the
 *  worker cannot name another one. */
export function proposeMemoryEditTool(deps: ProposalDeps, project: () => string): SdkMcpToolDefinition<typeof shape> {
  return tool(PROPOSE_MEMORY_EDIT, PROPOSE_MEMORY_EDIT_DESCRIPTION, shape, async (raw: unknown) => {
    try {
      const gate = project().trim();
      if (!gate) return refused("no memory-tidy run is in progress");
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return refused(`the arguments are not valid (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})`);
      const target = deps.targets().find((t) => t.project === gate && t.memoryDir);
      if (!target?.memoryDir) return refused(`${gate} has no auto-memory folder`);
      const before = readSnapshot(target.memoryDir, deps.fs ?? nodeNoteFs, gate);
      const r = raiseTidyProposal(deps, parsed.data, before);
      return r.ok ? text(`Proposal recorded (${r.text}). Nothing changes until the operator applies it.`) : refused(r.text);
    } catch (e) {
      return refused(`the proposal could not be checked (${e instanceof Error ? e.message : String(e)})`);
    }
  });
}

// ------------------------------------------------------------------------------------------------------ propose_rule

export const PROPOSE_RULE = "propose_rule";

export const PROPOSE_RULE_DESCRIPTION =
  "Propose ONE enforceable rule or check that would have prevented a repeated operator correction. `kind` is " +
  "`rule_line` (a line for a `.claude/rules/<name>.md` file: `rule`), `check` (a command that must pass: `check`) or " +
  "`policy_rule` (ask or deny a tool pattern: `policy`; never allow). `evidence` lists the correction numbers (the #ids " +
  "in the review output) that justify it, at least the minimum the review states, all of one project. The engine checks " +
  "it, and for a check it runs the command at the project's HEAD: a check that fails there is refused. A refusal comes " +
  "back with its reason. Nothing changes until the operator applies the proposal. Never propose a memory line.";

const ruleShape = {
  project: z.string().describe("the project the corrections belong to (as the review output names it)"),
  kind: z.enum(RULE_PROPOSAL_KINDS),
  rule: z.object({ file: z.string(), text: z.string(), paths: z.array(z.string()).optional() }).optional().describe("for rule_line: the rule file (.claude/rules/<name>.md), the one rule, optional path globs it applies to"),
  check: z.object({ name: z.string(), run: z.array(z.string()) }).optional().describe("for check: a name and the command as a list of strings"),
  policy: z.object({ tool: z.string(), pattern: z.string(), effect: z.enum(["ask", "deny"]) }).optional().describe("for policy_rule: the tool, the pattern and ask or deny"),
  why: z.string().describe("why this would have prevented the corrections, in plain words"),
  evidence: z.array(z.number().int()).describe("the correction numbers backing it"),
};
const ruleSchema = z.object(ruleShape);

/** `propose_rule`. The fire's gate output is the only evidence it accepts (the run marker); a proposal is checked in
 *  code, never trusted. */
export function proposeRuleTool(deps: ProposalDeps): SdkMcpToolDefinition<typeof ruleShape> {
  return tool(PROPOSE_RULE, PROPOSE_RULE_DESCRIPTION, ruleShape, async (raw: unknown) => {
    try {
      const parsed = ruleSchema.safeParse(raw);
      if (!parsed.success) return refused(`the arguments are not valid (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")})`);
      const r = await raiseRuleProposal(deps, parsed.data);
      return r.ok ? text(`Proposal recorded (${r.text}). Nothing changes until the operator applies it.`) : refused(r.text);
    } catch (e) {
      return refused(`the proposal could not be checked (${e instanceof Error ? e.message : String(e)})`);
    }
  });
}
