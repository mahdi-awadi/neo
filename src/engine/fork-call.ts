// A `fork` helper call (plan P2 2.3, v2 M.2): the `Agent` (or former `Task`) tool with `subagent_type: "fork"` copies
// the caller's whole conversation into the helper. One reading of the call, shared by the engine's governor rule and
// the operator's optional direct guard (ADR-0113 0.6). A leaf module: no imports.

/** The tools that start a helper agent (the SDK's current and former name). */
export const HELPER_SPAWN_TOOL_NAMES: readonly string[] = ["Agent", "Task"];

/** `"fork"` for a fork helper call, `"malformed"` for a helper call whose `subagent_type` is present but not a string,
 *  else undefined (an absent type is the CLI's default helper, not a fork). */
export function isForkCall(tool: string, input: unknown): "fork" | "malformed" | undefined {
  if (!HELPER_SPAWN_TOOL_NAMES.includes(tool)) return undefined;
  const type = input && typeof input === "object" ? (input as { subagent_type?: unknown }).subagent_type : undefined;
  if (type === undefined) return undefined;
  if (typeof type !== "string") return "malformed";
  return type === "fork" ? "fork" : undefined;
}
