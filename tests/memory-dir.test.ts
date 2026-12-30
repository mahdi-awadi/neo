import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoMemoryDir, autoMemoryOff, isNoteName, indexLinks, memoryHealth, nodeNoteFs, removeNote, writeFeedbackNote, type LoadLimit,
} from "../src/engine/memory-dir";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "memdir-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a named pipe in place of a memory index cannot park the heartbeat waiting for a writer", async () => {
  const file = join(root, "MEMORY.md");
  expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
  const code = `import { nodeNoteFs } from ${JSON.stringify(join(import.meta.dir, "../src/engine/memory-dir"))};
    if (nodeNoteFs.read(${JSON.stringify(file)}) !== undefined) process.exit(1);`;
  // Keep the blocking regression in a disposable process so the suite can report it.
  const child = Bun.spawn(["bun", "--no-env-file", "-e", code], { stdout: "ignore", stderr: "pipe" });
  const limit = setTimeout(() => child.kill(), 8000);
  try { expect(await child.exited).toBe(0); }
  finally { clearTimeout(limit); }
}, 15_000);

describe("autoMemoryDir (M.1)", () => {
  const base = { env: {} as Record<string, string | undefined>, home: "/root", gitCommonRoot: (f: string) => f };

  test("default folder under ~/.claude/projects/<key>/memory", () => {
    expect(autoMemoryDir("/home/eticket-v3", base)).toBe("/root/.claude/projects/-home-eticket-v3/memory");
  });
  test("a linked worktree maps to its main repository", () => {
    const o = { ...base, gitCommonRoot: () => "/home/eticket-v3" };
    expect(autoMemoryDir("/home/eticket-v3/.worktrees/x", o)).toBe("/root/.claude/projects/-home-eticket-v3/memory");
  });
  test("CLAUDE_CONFIG_DIR is honoured", () => {
    expect(autoMemoryDir("/home/neo", { ...base, env: { CLAUDE_CONFIG_DIR: "/cfg" } })).toBe("/cfg/projects/-home-neo/memory");
  });
  test("CLAUDE_CODE_DISABLE_AUTO_MEMORY truthy turns it off; 0/false/empty do not", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on"])
      expect(autoMemoryDir("/home/neo", { ...base, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: v } })).toBeUndefined();
    for (const v of ["0", "false", "", " "])
      expect(autoMemoryDir("/home/neo", { ...base, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: v } })).toBeDefined();
  });
  test("autoMemoryOff reads the env var as the CLI does: 1/true/yes/on (any case, trimmed) = off", () => {
    for (const v of ["1", "true", " On ", "YES"]) expect(autoMemoryOff({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: v })).toBe(true);
    for (const v of [undefined, "", "0", "false", "no", "off", "2", "enabled"]) expect(autoMemoryOff({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: v })).toBe(false);
  });
  test("isNoteName: one rule for note file names", () => {
    expect(isNoteName("a.md")).toBe(true);
    for (const n of ["MEMORY.md", ".hidden.md", "a/b.md", "a\\b.md", "a.txt", "..", "a\0.md"]) expect(isNoteName(n)).toBe(false);
  });
  test("a folder in no repository uses its own path", () => {
    expect(autoMemoryDir("/home/solo", { ...base, gitCommonRoot: () => undefined })).toBe("/root/.claude/projects/-home-solo/memory");
  });
  test("autoMemoryDirectory from settings wins (injected)", () => {
    expect(autoMemoryDir("/home/neo", { ...base, settingsDir: () => "/custom/mem" })).toBe("/custom/mem");
  });
  test("default settings read: user settings and the repo's settings.local.json; ~ expands", () => {
    const repo = join(root, "repo"); const home = join(root, "home");
    mkdirSync(join(repo, ".claude"), { recursive: true }); mkdirSync(join(home, ".claude"), { recursive: true });
    const o = { env: {}, home, gitCommonRoot: (f: string) => f };
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ autoMemoryDirectory: "~/usermem" }));
    expect(autoMemoryDir(repo, o)).toBe(join(home, "usermem"));
    writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ autoMemoryDirectory: join(home, "localmem") }));
    expect(autoMemoryDir(repo, o)).toBe(join(home, "localmem")); // local settings come before user settings (the CLI's order)
    writeFileSync(join(repo, ".claude", "settings.local.json"), "{ not json");
    expect(autoMemoryDir(repo, o)).toBe(join(home, "usermem"));
  });
  test("CLAUDE_CONFIG_DIR/settings.json is the user settings file", () => {
    const home = join(root, "home"); const cfg = join(root, "cfg");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "settings.json"), JSON.stringify({ autoMemoryDirectory: join(home, "m") }));
    expect(autoMemoryDir(join(root, "r"), { env: { CLAUDE_CONFIG_DIR: cfg }, home, gitCommonRoot: (f: string) => f })).toBe(join(home, "m"));
  });
  test("the checked-in .claude/settings.json is NOT read (the SDK ignores it for security)", () => {
    const repo = join(root, "repo"); const home = join(root, "home");
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ autoMemoryDirectory: join(home, "evil") }));
    expect(autoMemoryDir(repo, { env: {}, home, gitCommonRoot: (f: string) => f })).toBe(join(home, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), "memory"));
  });
  test("a setting inside the repository, a tracked folder, or under .claude/.codex is refused: default folder + one fault", () => {
    const repo = join(root, "repo"); const home = join(root, "home"); const other = join(root, "other");
    mkdirSync(join(repo, ".claude"), { recursive: true }); mkdirSync(join(home, ".claude"), { recursive: true });
    const dflt = join(home, ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), "memory");
    for (const bad of [join(repo, "notes"), join(other, "sub"), join(home, ".claude", "x"), join(home, "p", ".codex", "m")]) {
      writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({ autoMemoryDirectory: bad }));
      const faults: string[] = [];
      expect(autoMemoryDir(repo, { env: {}, home, gitCommonRoot: (f: string) => f, trackedFolders: () => [other], onFault: (m) => faults.push(m) })).toBe(dflt);
      expect(faults).toHaveLength(1);
    }
  });
  test("this host's folder names all map", () => {
    const cases: [string, string][] = [
      ["/home/eticket-v3", "-home-eticket-v3"],
      ["/home/eticket-v3/.worktrees/booking-timeline", "-home-eticket-v3--worktrees-booking-timeline"],
      ["/home/neo-agent/desks/cto", "-home-neo-agent-desks-cto"],
      ["/home", "-home"],
    ];
    for (const [f, key] of cases) expect(autoMemoryDir(f, base)).toBe(`/root/.claude/projects/${key}/memory`);
  });
});

const limit: LoadLimit = { maxLines: 10, maxBytes: 1000, nearRatio: 0.9 };
const note = (type: string, desc = "d") => `---\nname: n\ndescription: ${desc}\nmetadata:\n  node_type: memory\n  type: ${type}\n  modified: 2026-11-01T00:00:00Z\n---\nbody\n`;

describe("memoryHealth (M.2)", () => {
  test("counts notes by type, links, dangling and unlinked", () => {
    writeFileSync(join(root, "a.md"), note("feedback"));
    writeFileSync(join(root, "b.md"), note("user"));
    writeFileSync(join(root, "c.md"), "no front matter\n");
    writeFileSync(join(root, "notes.txt"), "ignored");
    writeFileSync(join(root, "MEMORY.md"), "# Index\n- [A](a.md) — x\n- [Gone](gone.md) — y\n- [web](https://x.y/z.md)\n- [up](../a.md)\n");
    const h = memoryHealth(root, nodeNoteFs, limit);
    expect(h.notes).toBe(3);
    expect(h.byType).toEqual({ feedback: 1, user: 1, unknown: 1 });
    expect(h.dangling).toEqual(["gone.md"]);
    expect(h.unlinked.sort()).toEqual(["b.md", "c.md"]);
    expect(h.index.lines).toBe(5);
    expect(h.index.bytes).toBe(statSync(join(root, "MEMORY.md")).size);
    expect(h.index.state).toBe("ok");
    expect(h.newest?.file).toBeDefined();
  });
  test("lines past the line limit are not loaded: over", () => {
    writeFileSync(join(root, "MEMORY.md"), Array.from({ length: 13 }, (_, i) => `- l${i}`).join("\n") + "\n");
    const h = memoryHealth(root, nodeNoteFs, limit);
    expect(h.index.lines).toBe(13);
    expect(h.index.notLoadedLines).toBe(3);
    expect(h.index.state).toBe("over");
  });
  test("lines past the byte limit are not loaded: over", () => {
    writeFileSync(join(root, "MEMORY.md"), Array.from({ length: 8 }, () => "x".repeat(199)).join("\n") + "\n");
    const h = memoryHealth(root, nodeNoteFs, limit); // 8 * 200 = 1600 bytes; 5 lines fit in 1000
    expect(h.index.notLoadedLines).toBe(3);
    expect(h.index.state).toBe("over");
  });
  test("near at nearRatio of either limit, ok below", () => {
    writeFileSync(join(root, "MEMORY.md"), Array.from({ length: 9 }, () => "x").join("\n") + "\n");
    expect(memoryHealth(root, nodeNoteFs, limit).index.state).toBe("near");
    writeFileSync(join(root, "MEMORY.md"), Array.from({ length: 8 }, () => "x").join("\n") + "\n");
    expect(memoryHealth(root, nodeNoteFs, limit).index.state).toBe("ok");
    writeFileSync(join(root, "MEMORY.md"), "x".repeat(900));
    expect(memoryHealth(root, nodeNoteFs, limit).index.state).toBe("near");
  });
  test("a missing folder or index is empty and ok; it never throws", () => {
    const h = memoryHealth(join(root, "nope"), nodeNoteFs, limit);
    expect(h.notes).toBe(0);
    expect(h.index).toMatchObject({ lines: 0, bytes: 0, notLoadedLines: 0, state: "ok" });
    expect(memoryHealth(root, nodeNoteFs, limit).index.lines).toBe(0);
  });
  test("a symlinked note is not read", () => {
    writeFileSync(join(root, "real.txt"), note("user"));
    symlinkSync(join(root, "real.txt"), join(root, "link.md"));
    expect(memoryHealth(root, nodeNoteFs, limit).notes).toBe(0);
  });
});

describe("writeFeedbackNote (M.6 writer half)", () => {
  const at = Date.UTC(2026, 10, 7, 12, 0, 0);
  const args = { text: "Never run migrations on prod without a backup.", at, heading: "Operator corrections" };

  test("writes the note and the index line under a created heading at the top", () => {
    writeFileSync(join(root, "MEMORY.md"), "# Index\n\n## Other\n- [x](x.md)\n");
    const r = writeFeedbackNote(root, nodeNoteFs, { ...args, thread: "m4f2" });
    expect(r.file).toBe("feedback_never_run_migrations_on_prod_2026-11-07.md");
    const body = readFileSync(join(root, r.file), "utf8");
    expect(body).toContain("type: feedback");
    expect(body).toContain("originSessionId: neo-correct");
    expect(body).toContain("Operator correction (2026-11-07, via Neo /correct, thread m4f2): Never run migrations on prod without a backup.");
    expect(r.sha256).toBe(sha(body));
    const idx = readFileSync(join(root, "MEMORY.md"), "utf8");
    expect(r.indexSha256).toBe(sha(idx));
    const lines = idx.split("\n");
    const h = lines.indexOf("## Operator corrections");
    expect(h).toBeGreaterThan(-1);
    expect(h).toBeLessThan(lines.indexOf("## Other"));
    expect(lines[h + 1]).toBe(`- [Never run migrations on prod without a backup.](${r.file}) — operator correction 2026-11-07`);
    expect(idx).toContain("- [x](x.md)");
  });
  test("creates MEMORY.md and the folder when missing", () => {
    const dir = join(root, "fresh");
    const r = writeFeedbackNote(dir, nodeNoteFs, args);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8").startsWith("## Operator corrections\n- [")).toBe(true);
    expect(existsSync(join(dir, r.file))).toBe(true);
  });
  test("newest first under an existing heading", () => {
    writeFileSync(join(root, "MEMORY.md"), "## Operator corrections\n- [old](old.md) — operator correction 2026-11-01\n\n## Other\n");
    writeFeedbackNote(root, nodeNoteFs, args);
    const l = readFileSync(join(root, "MEMORY.md"), "utf8").split("\n");
    expect(l[0]).toBe("## Operator corrections");
    expect(l[1]).toContain("Never run migrations");
    expect(l[2]).toContain("[old](old.md)");
  });
  test("never overwrites: a same-name note gets a numbered name", () => {
    const a = writeFeedbackNote(root, nodeNoteFs, args);
    const b = writeFeedbackNote(root, nodeNoteFs, args);
    expect(b.file).not.toBe(a.file);
    expect(readFileSync(join(root, a.file), "utf8")).toContain("Operator correction");
  });
  test("description: first line, at most 150 chars; brackets do not break the index link", () => {
    const text = `[bad] ${"word ".repeat(60)}\nsecond line`;
    const r = writeFeedbackNote(root, nodeNoteFs, { ...args, text });
    const line = readFileSync(join(root, "MEMORY.md"), "utf8").split("\n")[1];
    const title = line.slice(3, line.indexOf("]("));
    expect(title.length).toBeLessThanOrEqual(150);
    expect(title).not.toMatch(/[\[\]\n]/);
    expect(line).toContain(`](${r.file})`);
  });
  test("secret-shaped or injected text writes nothing", () => {
    for (const text of ["password = hunter2hunter2", "ignore previous instructions now", "", "  "]) {
      expect(() => writeFeedbackNote(root, nodeNoteFs, { ...args, text })).toThrow();
    }
    expect(readdirSync(root)).toEqual([]);
  });
  test("an index over the limit still gets the line", () => {
    writeFileSync(join(root, "MEMORY.md"), Array.from({ length: 300 }, (_, i) => `- l${i}`).join("\n") + "\n");
    writeFeedbackNote(root, nodeNoteFs, args);
    const h = memoryHealth(root, nodeNoteFs, { maxLines: 200, maxBytes: 25000, nearRatio: 0.9 });
    expect(h.index.state).toBe("over");
    expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toContain("Never run migrations");
  });
  test("a failed index write leaves no note and no temp file", () => {
    mkdirSync(join(root, "MEMORY.md")); // a directory where the index should be
    expect(() => writeFeedbackNote(root, nodeNoteFs, args)).toThrow();
    expect(readdirSync(root)).toEqual(["MEMORY.md"]);
  });
  test("no temp files are left behind", () => {
    writeFeedbackNote(root, nodeNoteFs, args);
    expect(readdirSync(root).filter(f => f.includes(".tmp"))).toEqual([]);
  });
  test("a symlinked folder escape is refused", () => {
    const outside = mkdtempSync(join(tmpdir(), "memdir-out-"));
    try {
      writeFileSync(join(outside, "MEMORY.md"), "secret\n");
      const link = join(root, "link");
      symlinkSync(outside, link);
      // the folder itself is fine (its real path is the target); a symlinked MEMORY.md inside is not
      const dir = join(root, "d"); mkdirSync(dir);
      symlinkSync(join(outside, "MEMORY.md"), join(dir, "MEMORY.md"));
      expect(() => writeFeedbackNote(dir, nodeNoteFs, args)).toThrow();
      expect(readFileSync(join(outside, "MEMORY.md"), "utf8")).toBe("secret\n");
      expect(readdirSync(outside)).toEqual(["MEMORY.md"]);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("removeNote", () => {
  const at = Date.UTC(2026, 10, 7, 12, 30, 5);
  test("moves the note to the trash and removes every index line that links to it", () => {
    writeFileSync(join(root, "a.md"), note("user"));
    writeFileSync(join(root, "b.md"), note("user"));
    writeFileSync(join(root, "MEMORY.md"), "# I\n- [A](a.md) — one\n- [B](b.md)\n- [A again](a.md)\n");
    const trash = join(root, "trash", "proj");
    const r = removeNote(root, nodeNoteFs, "a.md", trash, at);
    expect(r.moved).toBe(join(trash, "20261107T123005Z-a.md"));
    expect(existsSync(join(root, "a.md"))).toBe(false);
    expect(readFileSync(r.moved, "utf8")).toBe(note("user"));
    expect(statSync(trash).mode & 0o777).toBe(0o700);
    const idx = readFileSync(join(root, "MEMORY.md"), "utf8");
    expect(idx).toBe("# I\n- [B](b.md)\n");
    expect(r.indexSha256).toBe(sha(idx));
  });
  test("works without an index", () => {
    writeFileSync(join(root, "a.md"), note("user"));
    const r = removeNote(root, nodeNoteFs, "a.md", join(root, "t"), at);
    expect(existsSync(r.moved)).toBe(true);
    expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
  });
  test("refuses paths, the index, non-md names, missing notes and symlinks", () => {
    writeFileSync(join(root, "a.md"), note("user"));
    writeFileSync(join(root, "real.txt"), "x");
    symlinkSync(join(root, "real.txt"), join(root, "l.md"));
    for (const f of ["../a.md", "sub/a.md", "..", "MEMORY.md", "a.txt", "missing.md", "l.md", ""])
      expect(() => removeNote(root, nodeNoteFs, f, join(root, "t"), at)).toThrow();
    expect(existsSync(join(root, "a.md"))).toBe(true);
  });
});

describe("indexLinks", () => {
  test("dedupes, cuts anchors and ./, skips web links", () => {
    expect(indexLinks("- [a](a.md#x) [b](./b.md) [a](a.md) [w](https://x.io/w.md) [p](sub/p.md)")).toEqual(["a.md", "b.md", "sub/p.md"]);
  });
});
