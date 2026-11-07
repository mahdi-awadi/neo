// The loop-only proposal tools (WCCA W7 T27, ADR-0100, spec §3.6, §9.7). Zod in, text out, never a throw. A tool only
// SUGGESTS: the engine's check (`checkTidy`) decides, and the operator's Apply is what changes anything. These tools
// are attached to the proposer loops' own MCP server and to no other run (dispatch, consult, ingress never get them).
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { nodeNoteFs } from "./memory-dir";
import { raiseTidyProposal, readSnapshot, type ProposalDeps } from "./proposals";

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
