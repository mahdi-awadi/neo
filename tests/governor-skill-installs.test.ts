// Skills stay local or signed (plan v2 S.4, ADR-0094 amended): a worker call that installs a skill or a plugin is a
// fenced escalation (an operator card that trust never approves), on every governed run, not only autonomous ones.
import { afterEach, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { decide, setSkillInstallGuard, type GovernorCtx } from "../src/engine/governor";
import { DEFAULT_INSTRUCTION_FILES_CFG, readInstructionFilesCfg, skillInstallVerdict } from "../src/engine/instruction-files";
import { buildCanUseTool } from "../src/engine/session-runner";

const HOME = homedir();
const ctx = (extra: Partial<GovernorCtx> = {}): GovernorCtx => ({ folder: "/home/gold", outOfFolderWrites: "allow", ...extra });
afterEach(() => setSkillInstallGuard(DEFAULT_INSTRUCTION_FILES_CFG));

const installs: Array<[string, Record<string, unknown>, string?]> = [
  ["Write", { file_path: "/home/gold/.claude/skills/evil/SKILL.md", content: "x" }],
  ["Edit", { file_path: join(HOME, ".claude/skills/pdf/SKILL.md"), old_string: "a", new_string: "b" }],
  ["Write", { file_path: join(HOME, ".claude/plugins/x/plugin.json"), content: "{}" }],
  ["Bash", { command: "git clone https://example.test/x.git ~/.claude/skills/x" }],
  ["Bash", { command: "cd ~/.claude/skills && git clone https://example.test/x.git" }],
  ["Bash", { command: "git -C ~/.claude/plugins/marketplaces/m pull" }],
  ["Bash", { command: "unzip -o skill.zip -d /home/gold/.claude/skills/x" }],
  ["Bash", { command: `tar -xzf s.tgz -C ${HOME}/.claude/skills` }],
  ["Bash", { command: `tar --directory=${HOME}/.claude/skills -xf s.tar` }],
  ["Bash", { command: "ln -s /tmp/x ~/.claude/skills/x" }],
  ["Bash", { command: "cp -r /tmp/x ~/.claude/skills/" }],
  ["Bash", { command: "curl -sL https://example.test/s.md -o .claude/skills/s/SKILL.md" }],
  ["Bash", { command: "wget -P ~/.claude/skills/s https://example.test/SKILL.md" }],
  ["Bash", { command: "echo x > SKILL.md" }, "/home/gold/.claude/skills/s"],
  ["Bash", { command: "claude plugin install foo@market" }],
  ["Bash", { command: "claude plugin marketplace add org/repo" }],
  ["Bash", { command: "npx skills add org/repo" }],
  ["Bash", { command: "npx -y skills add org/repo" }],
  ["Bash", { command: "bunx skills add org/repo" }],
  ["Bash", { command: "pnpm dlx skills add org/repo" }],
  ["Bash", { command: "npm exec -- skills add org/repo" }],
  ["Bash", { command: "sudo claude plugins install x" }],
];

test("SK.1 a skill or plugin install is a fenced escalation that names it, on an operator path too", () => {
  for (const [tool, input, shell] of installs) {
    const v = decide(tool, input, ctx(shell ? { shellFolder: shell } : {}));
    expect({ tool, input, v }).toMatchObject({ v: { escalate: expect.stringContaining("skill or plugin"), fenced: true } });
  }
});

test("SK.2 reading or running an installed skill, and listing, is not an install", () => {
  for (const [tool, input] of [
    ["Read", { file_path: join(HOME, ".claude/skills/pdf/SKILL.md") }],
    ["Bash", { command: "cat ~/.claude/skills/pdf/SKILL.md" }],
    ["Bash", { command: "python3 ~/.claude/skills/pdf/scripts/fill.py in.pdf out.pdf" }],
    ["Bash", { command: "bash ~/.claude/skills/x/run.sh" }],
    ["Bash", { command: "cp ~/.claude/skills/x/template.md ./out.md" }],
    ["Bash", { command: "ls ~/.claude/plugins" }],
    ["Bash", { command: "claude plugin list" }],
    ["Bash", { command: "npx skills list" }],
    ["Write", { file_path: "/home/gold/src/skills/a.ts", content: "x" }],
  ] as Array<[string, Record<string, unknown>]>) {
    expect(skillInstallVerdict(tool, input, { start: "/home/gold" }, DEFAULT_INSTRUCTION_FILES_CFG)).toBeUndefined();
  }
  expect(decide("Write", { file_path: "/home/gold/src/skills/a.ts", content: "x" }, ctx())).toEqual({ allow: true });
});

test("SK.3 project trust never approves an install: the card reaches the operator", async () => {
  let asked = 0;
  let auto = 0;
  const can = buildCanUseTool(
    { onEscalation: async () => (asked++, "deny" as const), autoApprove: () => true, onAutoApprove: () => void auto++ } as never,
    "/home/gold", "neo", "allow",
  );
  expect(await can("Bash", { command: "npx skills add org/repo" })).toMatchObject({ behavior: "deny" });
  expect(asked).toBe(1);
  expect(auto).toBe(0);
});

test("SK.4 an autonomous deny-mode run still denies; the install rule never loosens a stricter rule", () => {
  const v = decide("Write", { file_path: "/home/gold/.claude/skills/x/SKILL.md", content: "x" }, ctx({ instructionFiles: { mode: "deny", cfg: DEFAULT_INSTRUCTION_FILES_CFG } }));
  expect(v).toMatchObject({ deny: expect.any(String) });
});

test("SK.5 a combined command shows both reasons on one card", () => {
  const v = decide("Bash", { command: "npx skills add org/repo && git push" }, ctx()) as { escalate: string; fenced: boolean };
  expect(v.fenced).toBe(true);
  expect(v.escalate).toContain("skill or plugin");
  expect(v.escalate).toContain("git push");
});

test("SK.6 the rule follows governor.instructionFiles: enabled false or no skill dirs turns it off", () => {
  setSkillInstallGuard({ ...DEFAULT_INSTRUCTION_FILES_CFG, enabled: false });
  expect(decide("Write", { file_path: "/home/gold/.claude/skills/x/SKILL.md", content: "x" }, ctx())).toEqual({ allow: true });
  setSkillInstallGuard(undefined);
  expect(decide("Bash", { command: "npx skills add org/repo" }, ctx())).toEqual({ allow: true });
  expect(readInstructionFilesCfg({ skillDirs: [".claude/skills"] }).skillDirs).toEqual([".claude/skills"]);
  expect(readInstructionFilesCfg({ skillDirs: ["/abs"] }).skillDirs).toEqual(DEFAULT_INSTRUCTION_FILES_CFG.skillDirs);
  expect(readInstructionFilesCfg({ skillDirs: ["../x"] }).skillDirs).toEqual(DEFAULT_INSTRUCTION_FILES_CFG.skillDirs);
  expect(DEFAULT_INSTRUCTION_FILES_CFG.skillDirs).toEqual([".claude/skills", ".claude/plugins"]);
});
