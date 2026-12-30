// ADR-0094 final review: the instruction check never blocks on a special file (item 2), hashes the
// high-value files first and compares honestly when the cap cuts (item 7), and marks a failed git list (item 12).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INSTRUCTION_FILES_CFG, instructionChanges, snapshotFsWith, snapshotInstructions, type SnapshotFs } from "../src/engine/instruction-files";

const cfg = DEFAULT_INSTRUCTION_FILES_CFG;
const withCap = (check: Partial<typeof cfg.check>) => ({ ...cfg, check: { ...cfg.check, ...check } });

describe("item 2: no special file blocks the check", () => {
  test("snapshots and later memory checks cannot wait on a FIFO (run in a child, with a deadline)", async () => {
    const root = mkdtempSync(join(tmpdir(), "if-fifo-"));
    try {
      const p = join(root, "p");
      mkdirSync(join(p, "memory"), { recursive: true });
      mkdirSync(join(p, ".claude", "rules"), { recursive: true });
      const fifo = join(root, "pipe");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      symlinkSync(fifo, join(p, "CLAUDE.md"));
      // A procfs file reports as a regular file yet blocks a read forever (the real hang).
      symlinkSync(existsSync("/proc/kmsg") ? "/proc/kmsg" : fifo, join(p, "memory", "x.md"));
      symlinkSync(existsSync("/sys/kernel/tracing/trace_pipe") ? "/sys/kernel/tracing/trace_pipe" : fifo, join(p, ".claude", "rules", "r.md"));
      writeFileSync(join(p, "AGENTS.md"), "real");
      const code = `import { snapshotInstructions, DEFAULT_INSTRUCTION_FILES_CFG } from ${JSON.stringify(join(import.meta.dir, "../src/engine/instruction-files"))};
        import { openLedger } from ${JSON.stringify(join(import.meta.dir, "../src/engine/ledger"))};
        import { createRegistry } from ${JSON.stringify(join(import.meta.dir, "../src/engine/registry"))};
        import { engineDrafts, readAttentionCfg } from ${JSON.stringify(join(import.meta.dir, "../src/engine/producers/engine"))};
        const s = snapshotInstructions(${JSON.stringify(p)}, DEFAULT_INSTRUCTION_FILES_CFG, undefined, ${JSON.stringify(root)});
        const ledger = openLedger(":memory:");
        const cfg = { ...readAttentionCfg(undefined), companyFolder: "/company", approvalRemindMs: 120000 };
        ledger.recordEvent("memory_write", { data: { project: "p", file: "pipe", sha256: "prior" } });
        ledger.recordEvent("instruction_files_changed", { folder: "/p", data: { project: "p", paths: [${JSON.stringify(fifo)}] } });
        const drafts = engineDrafts({ ledger, registry: createRegistry(), cfg }, Date.now());
        if (!drafts.some(d => d.kind === "instruction_changed")) throw Error("missing change");
        console.log(JSON.stringify([...s.hashes.keys()]));`;
      const child = Bun.spawn(["bun", "--no-env-file", "-e", code], { stdout: "pipe", stderr: "pipe" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([
        child.exited.then(() => "exited"),
        new Promise<string>((r) => { timer = setTimeout(() => r("blocked"), 8000); }),
      ]);
      clearTimeout(timer);
      if (done === "blocked") child.kill();
      expect(done).toBe("exited");
      const keys = JSON.parse(await new Response(child.stdout).text()) as string[];
      expect(keys).toContain(join(p, "AGENTS.md"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test("a symlink retarget is a change, even with the same bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "if-link-"));
    try {
      const p = join(root, "p");
      mkdirSync(p);
      writeFileSync(join(root, "a.md"), "same");
      writeFileSync(join(root, "b.md"), "same");
      symlinkSync(join(root, "a.md"), join(p, "CLAUDE.md"));
      const before = snapshotInstructions(p, cfg, undefined, root);
      unlinkSync(join(p, "CLAUDE.md"));
      symlinkSync(join(root, "b.md"), join(p, "CLAUDE.md"));
      const after = snapshotInstructions(p, cfg, undefined, root);
      expect(instructionChanges(before, after).changed).toEqual([join(p, "CLAUDE.md")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("item 12: git ls-files failure", () => {
  test("a failed file list (ENOBUFS) is marked truncated; a non-repo is not", () => {
    const failing = snapshotFsWith((_f, args) => (args[0] === "rev-parse" ? "true\n" : undefined));
    expect(snapshotInstructions("/nonexistent-p", cfg, failing, "/nonexistent-h").truncated).toBe(true);
    const norepo = snapshotFsWith(() => undefined);
    expect(snapshotInstructions("/nonexistent-p", cfg, norepo, "/nonexistent-h").truncated).toBe(false);
    const ok = snapshotFsWith((_f, args) => (args[0] === "rev-parse" ? "true\n" : "CLAUDE.md\0"));
    expect(ok.gitFiles("/x")).toEqual(["CLAUDE.md"]);
  });
});

/** A fake over a path -> text map. */
function fake(files: Record<string, string>): SnapshotFs {
  return {
    list: (dir, depth) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && f.slice(dir.length + 1).split("/").length <= depth).sort(),
    stat: (path) => (path in files ? { size: files[path]!.length, mtimeMs: 1 } : undefined),
    read: (path) => (path in files ? Buffer.from(files[path]!) : undefined),
    gitFiles: () => [],
  };
}

describe("item 7: priority files first, honest comparison when truncated", () => {
  const mem = "/h/.claude/projects/-p/memory";
  const base = (): Record<string, string> => {
    const f: Record<string, string> = { "/h/.codex/config.toml": "c", "/h/.claude/settings.json": "s", [`${mem}/MEMORY.md`]: "idx", "/p/CLAUDE.md": "p" };
    for (let i = 0; i < 268; i++) f[`${mem}/m${String(i).padStart(3, "0")}.md`] = `m${i}`;
    return f;
  };
  const small = withCap({ maxFiles: 50 });

  test("the high-value files are hashed even when the memory folder is bigger than the cap", () => {
    const snap = snapshotInstructions("/p", small, fake(base()), "/h");
    for (const k of ["/h/.codex/config.toml", "/h/.claude/settings.json", `${mem}/MEMORY.md`, "/p/CLAUDE.md"]) expect(snap.hashes.has(k)).toBe(true);
    expect(snap.truncated).toBe(true);
    expect(snap.hashes.size).toBeLessThanOrEqual(50);
  });

  test("a new early-sorting file under a truncated cap makes no false 'removed'; a priority change still shows", () => {
    const before = snapshotInstructions("/p", small, fake(base()), "/h");
    const files = base();
    files[`${mem}/00-new.md`] = "n";
    files["/h/.codex/config.toml"] = "changed";
    const after = snapshotInstructions("/p", small, fake(files), "/h");
    const c = instructionChanges(before, after);
    expect(c.removed).toEqual([]);
    expect(c.added).toEqual([]);
    expect(c.changed).toEqual(["/h/.codex/config.toml"]);
  });

  test("a new or removed PRIORITY file is still reported when truncated", () => {
    const files = base();
    delete files["/p/CLAUDE.md"];
    const before = snapshotInstructions("/p", small, fake(files), "/h");
    const after = snapshotInstructions("/p", small, fake(base()), "/h");
    expect(instructionChanges(before, after).added).toEqual(["/p/CLAUDE.md"]);
    expect(instructionChanges(after, before).removed).toEqual(["/p/CLAUDE.md"]);
  });

  test("the directory walk is capped too (maxListed) and says truncated", () => {
    const root = mkdtempSync(join(tmpdir(), "if-walk-"));
    try {
      const p = join(root, "p");
      mkdirSync(join(p, "memory"), { recursive: true });
      for (let i = 0; i < 10; i++) writeFileSync(join(p, "memory", `n${i}.md`), String(i));
      const snap = snapshotInstructions(p, withCap({ maxListed: 3 }), undefined, root);
      expect(snap.truncated).toBe(true);
      expect(snap.hashes.size).toBeLessThanOrEqual(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
