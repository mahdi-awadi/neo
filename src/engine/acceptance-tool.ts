/**
 * The `acceptance` tool contract (ADR-0115, spec §5): the worker states its done contract before the first code
 * edit. Pure module like `report-tool.ts`: the SDK-level shape, the description and the reply text. The handler
 * (validation, `mergeProposal`, storage) lives in dispatch.
 */
import { z, type ZodRawShape } from "zod";
import type { AcceptanceItem } from "./acceptance";

export const ACCEPTANCE_TOOL = "acceptance";

export const ACCEPTANCE_DESCRIPTION =
  "State what done means, as your first call, before any code edit. Send your whole list of items. " +
  "A big order's planner registers its plan's acceptance criteria here. Kinds: required-auto (Neo runs `check`, " +
  "an argv), required-tester (Neo's tester checks it in the running app; surface ui or api; visible for user text), " +
  "required-human (the operator confirms), info (never blocks). After your first edit: additions only, marked late. " +
  "Resend each item with its id. Max 10 items.";

/** SDK-level shape: types only and permissive; `parseAcceptance` applies every rule. */
export const ACCEPTANCE_ARGS: ZodRawShape = {
  items: z.array(z.object({
    id: z.string().optional().describe("The item's id (a2) when you send an existing item again."),
    text: z.string().describe("1-300 chars: what must be true."),
    kind: z.string().describe("required-auto, required-tester, required-human or info."),
    check: z.array(z.string()).optional().describe("required-auto only: the argv Neo runs."),
    surface: z.string().optional().describe("required-tester only: ui or api."),
    visible: z.boolean().optional().describe("required-tester only: user-facing text, so every locale is checked."),
  })).describe("Your full list of acceptance items."),
};

/** The reply: every item as `<id> <kind> <phase>`, plain text, ids and counts stay as written (LTR-safe). */
export function acceptanceReply(items: AcceptanceItem[], f: { codeEdited: boolean }): string {
  const lines = items.map((i) => `${i.id} ${i.kind} ${i.phase ?? "agreed"}`);
  const head = `Recorded ${items.length} items.`;
  const tail = f.codeEdited
    ? "You have edited code: additions only. A later item is marked late."
    : "Edit code now. After your first edit you can add items only.";
  return [head, ...lines, tail].join("\n");
}
