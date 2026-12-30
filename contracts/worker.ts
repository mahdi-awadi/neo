// The v1 scheduler boundary carries metadata only. No prompts, credentials,
// executable commands, provider diagnostics or arbitrary result text.
import { z } from "zod";

const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/);
const cap = z.enum(["read", "test", "write"]);
const base = z.strictObject({
  v: z.literal(1), job: name, project: name, epoch: z.number().int().positive(),
  seq: z.number().int().min(1).max(4096), provider: z.enum(["claude", "codex"]), billing: z.literal("subscription"),
});
const schema = z.discriminatedUnion("type", [
  base.extend({ type: z.literal("start"), capabilities: z.array(cap).max(3).refine(a => a.length === new Set(a).size) }),
  base.extend({ type: z.literal("progress"), stage: z.enum(["started","checking"]) }),
  base.extend({ type: z.literal("tool"), callId: name, capability: cap }),
  base.extend({ type: z.literal("cancel") }),
  base.extend({ type: z.literal("result"), status: z.enum(["ok","failed","cancelled"]) }),
]);
export type WorkerFrame = z.infer<typeof schema>;
type Start = Extract<WorkerFrame, { type: "start" }>;

// Canonical, compact NDJSON. For this ASCII vocabulary every valid sender
// round-trips. This rejects duplicate names, escaped keys and lossy numeric values.
function frame(line: string): WorkerFrame | undefined {
  if (line.length > 4096) return;
  try {
    const raw = JSON.parse(line);
    return JSON.stringify(raw) === line ? schema.safeParse(raw).data : undefined;
  } catch { return; }
}
export function readStart(line: string): Start | undefined {
  const start = frame(line);
  if (start?.type === "start" && start.seq === 1) return start;
}
export function checkTranscript(input: string): boolean {
  if (input.length > 4 * 1024 * 1024) return false;
  const lines = input.replace(/\n$/, "").split("\n");
  if (lines.length < 2 || lines.length > 4096) return false;
  const start = readStart(lines[0]!);
  if (!start) return false;
  const used = new Set<string>();
  let cancelled = false;
  for (let i = 1; i < lines.length; i++) {
    const f = frame(lines[i]!);
    if (!f || f.seq !== i + 1 || start.job !== f.job || start.project !== f.project ||
        start.epoch !== f.epoch || start.provider !== f.provider) return false;
    if (f.type === "result") return i === lines.length - 1 && (f.status === "cancelled") === cancelled;
    if (cancelled || f.type === "start") return false;
    if (f.type === "cancel") cancelled = true;
    if (f.type === "tool") {
      if (!start.capabilities.includes(f.capability) || used.has(f.callId)) return false;
      used.add(f.callId);
    }
  }
  return false;
}
