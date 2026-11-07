import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMemoryForget, handleCommand } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cmdcor-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const strip = (s: string) => s.replace(/[⁦⁩]/g, "");
const note = `---\nname: n\ndescription: old\nmetadata:\n  type: user\n---\nbody\n`;

function folder(name: string, notes: Record<string, string>, index?: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [f, t] of Object.entries(notes)) writeFileSync(join(dir, f), t);
  if (index !== undefined) writeFileSync(join(dir, "MEMORY.md"), index);
  return dir;
}

function setup(opts: { admin?: boolean; remember?: any; autoMemory?: any } = {}) {
  const dir = folder("alpha", { "a.md": note }, "# Index\n\n- [a](a.md)\n- [b](b.md)\n");
  const ledger = openLedger(":memory:");
  const forgotten: Array<[string, string]> = [];
  const remembered: any[] = [];
  const history: any = {
    remember: opts.remember ?? ((e: any) => { remembered.push(e); return { ok: true, ref: "mem:7", duplicate: false }; }),
    forget: async (ref: string, reason: string) => { forgotten.push([ref, reason]); return { ok: true }; },
  };
  const deps: any = {
    registry: createRegistry(), ledger, trust: openTrustStore(":memory:"), history,
    neoFolder: root,
    cfg: { providers: { ownWork: "claude" }, ...(opts.autoMemory ? { autoMemory: opts.autoMemory } : {}) },
    memory: { repos: () => [{ project: "alpha", dir }, { project: "beta", dir: undefined }], company: "alpha" },
    isAdmin: () => opts.admin !== false,
  };
  return { dir, ledger, deps, forgotten, remembered };
}

describe("/memory forget (M.5)", () => {
  test("gives a Remove card; nothing is removed until the tap", () => {
    const { dir, deps } = setup();
    const r = handleCommand("/memory forget alpha a.md because stale", 1, deps)!;
    expect(r.memoryForget).toMatchObject({ project: "alpha", file: "a.md", reason: "because stale" });
    expect(r.text).toContain("a.md");
    expect(existsSync(join(dir, "a.md"))).toBe(true);
  });
  test("a non-admin is refused, and no card", () => {
    const { deps } = setup({ admin: false });
    const r = handleCommand("/memory forget alpha a.md", 1, deps)!;
    expect(r.memoryForget).toBeUndefined();
    expect(r.text).toContain("Admin only");
  });
  test("unknown project, off, unknown note, bad name, usage", () => {
    const { deps } = setup();
    expect(handleCommand("/memory forget nope a.md", 1, deps)!.text).toContain("No tracked project");
    expect(handleCommand("/memory forget beta a.md", 1, deps)!.text).toContain("auto-memory is off");
    expect(handleCommand("/memory forget alpha zz.md", 1, deps)!.memoryForget).toBeUndefined();
    expect(handleCommand("/memory forget alpha ../x.md", 1, deps)!.memoryForget).toBeUndefined();
    expect(handleCommand("/memory forget alpha", 1, deps)!.text).toContain("Usage");
  });
  test("the tap moves the file to the trash, drops its index lines, forgets the history entry and records two events", async () => {
    const { dir, ledger, deps, forgotten } = setup();
    const card = handleCommand("/memory forget alpha a.md", 1, deps)!.memoryForget!;
    const text = await applyMemoryForget(card, deps, 5_000);
    expect(existsSync(join(dir, "a.md"))).toBe(false);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).not.toContain("(a.md)");
    expect(readdirSync(join(root, "data/memory-trash/alpha")).some((f) => f.endsWith("-a.md"))).toBe(true);
    expect(forgotten[0]![0]).toBe("memory:alpha/a.md");
    expect(ledger.listEvents({ kind: "memory_write" })[0]!.data).toMatchObject({ project: "alpha", file: "MEMORY.md" });
    expect(ledger.listEvents({ kind: "memory_forget" })[0]!.data).toMatchObject({ project: "alpha", file: "a.md" });
    expect(text).toContain("a.md");
  });
  test("a second tap does nothing and says why", async () => {
    const { ledger, deps } = setup();
    const card = handleCommand("/memory forget alpha a.md", 1, deps)!.memoryForget!;
    await applyMemoryForget(card, deps, 1);
    const again = await applyMemoryForget(card, deps, 2);
    expect(again).toContain("already gone");
    expect(ledger.listEvents({ kind: "memory_forget" }).length).toBe(1);
  });
  test("a tap after the file changed does nothing", async () => {
    const { dir, deps } = setup();
    const card = handleCommand("/memory forget alpha a.md", 1, deps)!.memoryForget!;
    writeFileSync(join(dir, "a.md"), note + "more\n");
    const text = await applyMemoryForget(card, deps, 1);
    expect(text).toContain("changed");
    expect(existsSync(join(dir, "a.md"))).toBe(true);
  });
  test("a non-admin tap is refused", async () => {
    const { dir, deps } = setup();
    const card = handleCommand("/memory forget alpha a.md", 1, deps)!.memoryForget!;
    deps.isAdmin = () => false;
    expect(await applyMemoryForget(card, deps, 1, 1)).toContain("Admin only");
    expect(existsSync(join(dir, "a.md"))).toBe(true);
  });
});

describe("/correct (M.6)", () => {
  test("writes the note, the index line under the heading at the top, the remembered entry and the typed row", () => {
    const { dir, ledger, deps, remembered } = setup();
    const r = handleCommand("/correct alpha never use the mock database in tests", 1, deps)!;
    const files = readdirSync(dir).filter((f) => f.startsWith("feedback_"));
    expect(files.length).toBe(1);
    expect(readFileSync(join(dir, files[0]!), "utf8")).toContain("Operator correction (");
    const idx = readFileSync(join(dir, "MEMORY.md"), "utf8");
    expect(idx.indexOf("## Operator corrections")).toBeGreaterThanOrEqual(0);
    expect(idx.indexOf("## Operator corrections")).toBeLessThan(idx.indexOf("- [a](a.md)"));
    expect(idx).toContain(`(${files[0]})`);
    expect(remembered[0]).toMatchObject({ by: "operator", project: "alpha", text: "never use the mock database in tests" });
    const rows = ledger.correctionsSince(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "typed", project: "alpha", note: files[0], ref: "mem:7", groupKey: "text|alpha" });
    expect(ledger.listEvents({ kind: "memory_write" }).length).toBeGreaterThanOrEqual(1);
    expect(ledger.listEvents({ kind: "correction_recorded" }).length).toBe(1);
    expect(r.text).toContain(files[0]!);
    expect(r.text).toContain("mem:7");
  });
  test("without a project word it goes to the company repository", () => {
    const { dir, deps } = setup();
    handleCommand("/correct always run the tests before saying done", 1, deps);
    expect(readdirSync(dir).some((f) => f.startsWith("feedback_always"))).toBe(true);
  });
  test("the reply form takes the project and the thread of the replied message", () => {
    const { dir, ledger, deps } = setup();
    deps.memory.repos = () => [{ project: "alpha", dir }, { project: "gamma", dir: folder("gamma", {}, "") }];
    const root1 = ledger.insertMessage({ chatId: 1, role: "assistant", content: "hi", at: 1, project: "gamma", channelMsgId: 55, threadId: 5 });
    deps.replyTo = { chatId: 1, channelMsgId: 55 };
    const r = handleCommand("/correct stop asking twice", 1, deps)!;
    const gamma = readdirSync(join(root, "gamma")).filter((f) => f.startsWith("feedback_"));
    expect(gamma.length).toBe(1);
    expect(readFileSync(join(root, "gamma", gamma[0]!), "utf8")).toContain("thread m5");
    expect(r.text).toContain(gamma[0]!);
    expect(ledger.correctionsSince(0)[0]!.project).toBe("gamma");
    expect(root1).toBeDefined();
  });
  test("secret-shaped text writes nothing", () => {
    const { dir, ledger, deps, remembered } = setup();
    const r = handleCommand("/correct alpha use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH", 1, deps)!;
    expect(r.text).toMatch(/not stored|secret/i);
    expect(readdirSync(dir).filter((f) => f.startsWith("feedback_"))).toEqual([]);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).not.toContain("Operator corrections");
    expect(remembered).toEqual([]);
    expect(ledger.correctionsSince(0)).toEqual([]);
  });
  test("an index over the limit still gets the line, and the reply says so", () => {
    const { dir, deps } = setup({ autoMemory: { indexMaxLines: 3 } });
    const r = handleCommand("/correct alpha keep replies short please", 1, deps)!;
    expect(readdirSync(dir).some((f) => f.startsWith("feedback_keep"))).toBe(true);
    expect(strip(r.text)).toContain("/memory tidy alpha");
  });
  test("a non-admin is refused; empty text gives usage; off project is refused", () => {
    const a = setup({ admin: false });
    expect(handleCommand("/correct alpha x y z", 1, a.deps)!.text).toContain("Admin only");
    const { deps } = setup();
    expect(handleCommand("/correct", 1, deps)!.text).toContain("Usage");
    expect(handleCommand("/correct beta never do that", 1, deps)!.text).toContain("auto-memory is off");
  });
});
