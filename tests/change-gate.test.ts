// The change gate (ADR-0114 T9, spec §11): a pure checkCommit, plus the surfaces file it reads.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkCommit, type GateInput, type Surface, type Coverage } from "../tools/change-gate";

const surfaces = JSON.parse(readFileSync(new URL("../tools/change-gate/surfaces.json", import.meta.url), "utf8")) as Surface[];
const KEY_A = "aaaaaaaaaaaa.cccccccccccc";
const KEY_B = "bbbbbbbbbbbb.cccccccccccc";
const KEY_PARTIAL = "dddddddddddd.cccccccccccc";
const baseline: Coverage = { cohort: "golden-v1", baseline: true, full: [KEY_A, KEY_B] };
const noBaseline: Coverage = { cohort: "golden-v1", baseline: false, full: [] };
const ID = `golden-v1@${KEY_A}..${KEY_B}`;

const rulesChange = (extra: Partial<GateInput> = {}): GateInput => ({
  message: "feat: tweak rules",
  files: [{ path: "src/engine/standing-rules.ts", diff: "@@ -1 +1 @@\n-old\n+new\n" }, ...(extra.files ?? [])],
  ...(extra.message !== undefined ? { message: extra.message } : {}),
});

describe("change gate", () => {
  test("no surface hit passes silently", () => {
    const r = checkCommit({ message: "docs", files: [{ path: "README.md", diff: "+x\n" }] }, surfaces, "auto", baseline);
    expect(r).toEqual({ level: "pass", messages: [] });
  });
  test("standing-rules change with no trailer warns before a baseline", () => {
    const r = checkCommit(rulesChange(), surfaces, "auto", noBaseline);
    expect(r.level).toBe("warn");
    expect(r.messages.join(" ")).toContain("standing-rules");
  });
  test("standing-rules change with no trailer blocks after a baseline", () => {
    expect(checkCommit(rulesChange(), surfaces, "auto", baseline).level).toBe("block");
  });
  test("Replay-Compare in a staged ADR passes", () => {
    const adr = { path: "docs/adr/0200-x.md", diff: `+Replay-Compare: ${ID}\n` };
    expect(checkCommit(rulesChange({ files: [adr] }), surfaces, "auto", baseline).level).toBe("pass");
    expect(checkCommit(rulesChange({ message: `x\n\nReplay-Compare: ${ID}\n` }), surfaces, "auto", baseline).level).toBe("pass");
  });
  test("an unparseable id blocks after a baseline", () => {
    const m = rulesChange({ message: "x\n\nReplay-Compare: nonsense\n" });
    expect(checkCommit(m, surfaces, "auto", baseline).level).toBe("block");
    expect(checkCommit(m, surfaces, "auto", noBaseline).level).toBe("warn");
  });
  test("an id naming a partial harness blocks", () => {
    const m = rulesChange({ message: `x\n\nReplay-Compare: golden-v1@${KEY_A}..${KEY_PARTIAL}\n` });
    expect(checkCommit(m, surfaces, "auto", baseline).level).toBe("block");
  });
  test("removal passes only when hunks only delete", () => {
    const only = { message: "x\n\nReplay-Exempt: removal\n", files: [{ path: "src/engine/standing-rules.ts", diff: "@@ -1,2 +0,0 @@\n-a\n-b\n" }] };
    expect(checkCommit(only, surfaces, "auto", baseline).level).toBe("pass");
    const mixed = { ...only, files: [{ path: "src/engine/standing-rules.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" }] };
    expect(checkCommit(mixed, surfaces, "auto", baseline).level).toBe("block");
  });
  test("behind-knob passes only when docs/CONFIG.md adds the key", () => {
    const msg = "x\n\nReplay-Exempt: behind-knob workerContext.newThing\n";
    const yes = rulesChange({ message: msg, files: [{ path: "docs/CONFIG.md", diff: "+| `workerContext.newThing` | off |\n" }] });
    expect(checkCommit(yes, surfaces, "auto", baseline).level).toBe("pass");
    const no = rulesChange({ message: msg, files: [{ path: "docs/CONFIG.md", diff: "-| `workerContext.newThing` | off |\n" }] });
    expect(checkCommit(no, surfaces, "auto", baseline).level).toBe("block");
    expect(checkCommit(rulesChange({ message: msg }), surfaces, "auto", baseline).level).toBe("block");
  });
  test("not-worker-behaviour needs 20+ chars", () => {
    const ok = rulesChange({ message: "x\n\nReplay-Exempt: not-worker-behaviour: only a comment and a rename of a helper\n" });
    expect(checkCommit(ok, surfaces, "auto", baseline).level).toBe("pass");
    const short = rulesChange({ message: "x\n\nReplay-Exempt: not-worker-behaviour: too short\n" });
    expect(checkCommit(short, surfaces, "auto", baseline).level).toBe("block");
  });
  test("unreadable ledger warns in auto", () => {
    expect(checkCommit(rulesChange(), surfaces, "auto", undefined).level).toBe("warn");
  });
  test("mode off passes", () => {
    expect(checkCommit(rulesChange(), surfaces, "off", baseline)).toEqual({ level: "pass", messages: [] });
  });
  test("package.json SDK line is a surface; other lines are not", () => {
    const sdk = { message: "bump", files: [{ path: "package.json", diff: '-    "@anthropic-ai/claude-agent-sdk": "1.0.0",\n+    "@anthropic-ai/claude-agent-sdk": "1.0.1",\n' }] };
    expect(checkCommit(sdk, surfaces, "auto", baseline).level).toBe("block");
    const other = { message: "bump", files: [{ path: "package.json", diff: '-    "left-pad": "1.0.0",\n+    "left-pad": "1.0.1",\n' }] };
    expect(checkCommit(other, surfaces, "auto", baseline).level).toBe("pass");
  });
});
