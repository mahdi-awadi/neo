// Fixed expectations for this disposable replay only. Never accept a job from a user or provider.
import { checkTranscript, readStart } from "../../contracts/worker";

export function boundedWorker(limits: { cpu: string; memory: string; pids: string }): boolean {
  const positive = (s: string) => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s));
  const cpu = limits.cpu.trim().split(/\s+/);
  const memory = limits.memory.trim(), pids = limits.pids.trim();
  return cpu.length === 2 && cpu.every(positive) && Number(cpu[0]) <= Number(cpu[1])
    && positive(memory) && Number(memory) <= 256 * 1024 * 1024 && positive(pids) && Number(pids) <= 64;
}

export function expectedTrace(input: string, sdk: string, mode: string): boolean {
  if (!checkTranscript(input) || (mode !== "success" && mode !== "cancel")) return false;
  const lines = input.trimEnd().split("\n");
  if (lines.length !== 4) return false;
  const first = readStart(lines[0]!);
  const step = JSON.parse(lines[1]!), action = JSON.parse(lines[2]!), result = JSON.parse(lines[3]!);
  return first?.provider === sdk && first.project === "P01" && first.job === "job1" && first.epoch === 2
    && first.capabilities.length === 1 && first.capabilities[0] === "read"
    && step.type === "progress" && step.stage === "started"
    && (mode === "cancel" ? action.type === "cancel" && result.status === "cancelled"
      : action.type === "tool" && action.capability === "read" && result.status === "ok");
}

if (import.meta.main) {
  const [sdk, mode] = process.argv.slice(2);
  if (!sdk || !mode || !expectedTrace(await Bun.stdin.text(), sdk, mode)) process.exitCode = 1;
}
