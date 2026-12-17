import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkTranscript } from "../contracts/worker";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "../tools/scheduler-lab/fixtures", name + ".ndjson"), "utf8");
const stream = fixture("success");
test("the Go and TypeScript contracts accept exactly one bounded subscription lifecycle", () => {
  expect(checkTranscript(stream)).toBe(true);
  expect(checkTranscript(fixture("cancelled"))).toBe(true);
  const [start, progress, tool, finish] = stream.trim().split("\n");
  for (const bad of [
    "", stream.trimEnd() + "\n" + finish, stream.replace('"epoch":2','"epoch":3'), stream.replace('"epoch":2','"epoch":2,"epoch":2'),
    stream.replace('"seq":1','"seq":1.0'), stream.replace('"subscription"','"api"'), stream.replace('"P01"','"P02"'),
    stream.replace('"started"', '"running"'), stream.replace('"test"]','"read"]'), stream.replace('"test"]','"admin"]'),
    stream.replace('"capability":"test"','"capability":"write"'), stream.replace('"tool"', '"publish"'),
    stream.replace('"job1"','"job1","detail":"private"'), stream.replace('"status":"ok"', '"status":"cancelled"'),
    [start, progress, tool].join("\n"), [start, progress, tool, tool.replace('"seq":3', '"seq":4'),finish.replace('"seq":4','"seq":5')].join("\n"),
    fixture("cancelled").replace('"cancelled"', '"ok"'),
  ]) expect(checkTranscript(bad)).toBe(false);
});
function replay(provider: string, mode: string, input: string) {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../tools/worker-lab/replay.ts"), provider, mode],
    { env: { PATH: process.env.PATH!, HOME: "/tmp", OPENAI_API_KEY: "simulated-private", ANTHROPIC_API_KEY: "simulated-private" },
      stdin: Buffer.from(input), stdout:"pipe", stderr:"pipe", timeout: 8000 });
  const out = r.stdout.toString(), err = r.stderr.toString();
  expect(out + err).not.toContain("simulated-private");
  return { out, exit: r.exitCode };
}
for (const provider of ["claude","codex"]) {
  test("separate " + provider + " process supports cancellation and rejects foreign capabilities", () => {
    const input = JSON.stringify({ ...JSON.parse(stream.split("\n")[0]!), provider, capabilities: ["read"] });
    for (const mode of ["success", "cancel"]) {
      const { out, exit } = replay(provider, mode, input);
      expect(exit).toBe(0);
      expect(checkTranscript(out)).toBe(true);
      expect(JSON.parse(out.trim().split("\n").at(-1)!).status).toBe(mode === "success" ? "ok" : "cancelled");
    }
    for (const bad of [input.replace('"read"','"write"'), input.replace('"P01"', '"P02"'), input.replace("subscription", "api")]) {
      const r = replay(provider,"success",bad);
      expect(r.out).toBe("");
      expect(r.exit).not.toBe(0);
    }
  }, 30000);
}
