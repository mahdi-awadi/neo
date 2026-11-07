// WCCA W7 T28 (spec §9.8, M.9): tools/memory/admin.ts. `status` lists folders and health; `migrate-agent-memory`
// and `strays` change nothing without --apply, do what they list with it, and change nothing on a rerun.
// Temp folders only (home, config dir, Neo folder and trash all under one temp root).
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeNoteFs } from "../src/engine/memory-dir";
import { runMemoryAdmin, type MemoryAdminCtx } from "../tools/memory/admin";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const keyOf = (p: string) => p.replace(/[^A-Za-z0-9]/g, "-");

function rig() {
  const root = mkdtempSync(join(tmpdir(), "mem-admin-"));
  roots.push(root);
  const home = join(root, "home");
  const neo = join(root, "work", "neo");
  const other = join(root, "work", "other");
  for (const d of [home, neo, other]) mkdirSync(d, { recursive: true });
  const out: string[] = [];
  const events: unknown[] = [];
  const ctx: MemoryAdminCtx = {
    neoDir: neo, repos: [neo, other],
    cfg: { indexMaxLines: 200, indexMaxBytes: 25_000, nearRatio: 0.9, trashDir: "data/memory-trash" },
    env: {}, home, fs: nodeNoteFs, gitCommonRoot: () => undefined,
    recordEvent: (d) => events.push(d), out: (l) => out.push(l), now: () => Date.UTC(2026, 10, 7, 12, 0, 0),
  };
  const folder = (key: string) => join(home, ".claude", "projects", key, "memory");
  const note = (dir: string, file: string, type = "project", extra = "") => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), `---\nname: ${file}\ndescription: "d ${file}"\nmetadata:\n  type: ${type}\n---\nbody ${extra}\n`);
  };
  const snapshot = (dir: string): string[] => {
    const walk = (d: string): string[] => !existsSync(d) ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : [`${join(d, e.name)}=${readFileSync(join(d, e.name), "utf8")}`]);
    return walk(dir).sort();
  };
  return { root, ctx, out, events, neo, other, home, folder, note, snapshot, run: (...a: string[]) => runMemoryAdmin(a, ctx) };
}

test("status lists each tracked folder with its health and the folders of no tracked repository", () => {
  const r = rig();
  r.note(r.folder(keyOf(r.neo)), "a.md", "feedback");
  writeFileSync(join(r.folder(keyOf(r.neo)), "MEMORY.md"), "- [a](a.md)\n- [gone](gone.md)\n");
  r.note(r.folder("-home-old-thing"), "z.md");
  expect(r.run("status")).toBe(0);
  const text = r.out.join("\n");
  expect(text).toContain("neo: 1 note(s) (feedback 1)");
  expect(text).toContain("1 dangling");
  expect(text).toContain("other: no memory folder");
  expect(text).toContain("-home-old-thing: 1 note(s)");
  expect(r.events).toEqual([]);
});

test("status says when auto-memory is off", () => {
  const r = rig();
  r.ctx.env = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
  r.run("status");
  expect(r.out.join("\n")).toContain("auto-memory is off");
});

test("strays: dry run lists and changes nothing", () => {
  const r = rig();
  r.note(r.folder("-tmp-abc"), "s.md");
  r.note(r.folder("-home-keep"), "k.md");
  const before = r.snapshot(r.root);
  expect(r.run("strays")).toBe(0);
  expect(r.out.join("\n")).toContain("would move -tmp-abc: 1 note(s)");
  expect(r.out.join("\n")).not.toContain("-home-keep");
  expect(r.snapshot(r.root)).toEqual(before);
  expect(r.events).toEqual([]);
});

test("strays --apply moves the notes to the trash and records events; a rerun changes nothing", () => {
  const r = rig();
  r.note(r.folder("-tmp-abc"), "s.md");
  writeFileSync(join(r.folder("-tmp-abc"), "MEMORY.md"), "- [s](s.md)\n");
  r.note(r.folder("-home-keep"), "k.md");
  expect(r.run("strays", "--apply")).toBe(0);
  const trash = join(r.neo, "data/memory-trash", "-tmp-abc");
  expect(readdirSync(trash).some((f) => f.endsWith("-s.md"))).toBe(true);
  expect(existsSync(join(r.folder("-tmp-abc"), "s.md"))).toBe(false);
  expect(existsSync(join(r.folder("-home-keep"), "k.md"))).toBe(true);
  expect(r.events).toHaveLength(2);
  expect(r.events[0]).toMatchObject({ project: "-tmp-abc", file: "s.md", action: "stray_trashed", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(r.events[1]).toMatchObject({ project: "-tmp-abc", file: "MEMORY.md", action: "stray_trashed", sha256: createHash("sha256").update("").digest("hex") });
  const after = r.snapshot(r.root);
  r.out.length = 0;
  expect(r.run("strays", "--apply")).toBe(0);
  expect(r.snapshot(r.root)).toEqual(after);
  expect(r.events).toHaveLength(2);
  expect(r.out.join("\n")).toContain("no stray");
});

test("strays ignores a tmp folder of a tracked repository", () => {
  const r = rig();
  r.ctx.repos = ["/tmp/tracked"];
  r.note(r.folder("-tmp-tracked"), "s.md");
  r.run("strays", "--apply");
  expect(existsSync(join(r.folder("-tmp-tracked"), "s.md"))).toBe(true);
});

function oldMemory(r: ReturnType<typeof rig>) {
  const dir = join(r.neo, "agent", "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "projects.md"), "# Projects list\n\nbody one\n");
  writeFileSync(join(dir, "company.md"), "- **company**: the rules\n");
  return dir;
}

test("migrate-agent-memory: dry run lists and changes nothing", () => {
  const r = rig();
  oldMemory(r);
  const before = r.snapshot(r.root);
  expect(r.run("migrate-agent-memory")).toBe(0);
  const text = r.out.join("\n");
  expect(text).toContain("would migrate agent/memory/projects.md");
  expect(text).toContain('"Projects list"');
  expect(r.snapshot(r.root)).toEqual(before);
  expect(r.events).toEqual([]);
});

test("migrate-agent-memory --apply writes project notes with index lines and trashes the originals; a rerun changes nothing", () => {
  const r = rig();
  const src = oldMemory(r);
  expect(r.run("migrate-agent-memory", "--apply")).toBe(0);
  const dir = r.folder(keyOf(r.neo));
  const note = readFileSync(join(dir, "projects.md"), "utf8");
  expect(note).toContain("type: project");
  expect(note).toContain('description: "Projects list"');
  expect(note).toContain("body one");
  const index = readFileSync(join(dir, "MEMORY.md"), "utf8");
  expect(index).toContain("(projects.md)");
  expect(index).toContain("(company.md)");
  expect(index.trim().split("\n")).toHaveLength(2);
  expect(readdirSync(src)).toEqual([]);
  expect(readdirSync(join(r.neo, "data/memory-trash/agent-memory")).sort()).toHaveLength(2);
  expect(r.events).toHaveLength(4); // a note event and an index event per note
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  expect(r.events).toContainEqual(expect.objectContaining({ file: "projects.md", action: "migrated", sha256: sha(note) }));
  expect(r.events).toContainEqual(expect.objectContaining({ file: "MEMORY.md", action: "migrated", sha256: sha(index) }));
  const after = r.snapshot(r.root);
  r.out.length = 0;
  expect(r.run("migrate-agent-memory", "--apply")).toBe(0);
  expect(r.snapshot(r.root)).toEqual(after);
  expect(r.events).toHaveLength(4);
});

test("migrate-agent-memory never overwrites an existing note", () => {
  const r = rig();
  oldMemory(r);
  const dir = r.folder(keyOf(r.neo));
  r.note(dir, "projects.md", "user", "keep me");
  r.run("migrate-agent-memory", "--apply");
  expect(readFileSync(join(dir, "projects.md"), "utf8")).toContain("keep me");
  expect(readFileSync(join(dir, "projects-2.md"), "utf8")).toContain("body one");
});

test("migrate-agent-memory skips a secret-shaped file and leaves it in place", () => {
  const r = rig();
  const src = join(r.neo, "agent", "memory");
  mkdirSync(src, { recursive: true });
  writeFileSync(src + "/leak.md", "# Keys\nkey sk-ant-api03-" + "A".repeat(60) + "\n");
  expect(r.run("migrate-agent-memory", "--apply")).toBe(1);
  expect(existsSync(join(src, "leak.md"))).toBe(true);
  expect(existsSync(join(r.folder(keyOf(r.neo)), "leak.md"))).toBe(false);
  expect(r.events).toEqual([]);
});

test("bad usage returns 2 and changes nothing", () => {
  const r = rig();
  expect(r.run("nope")).toBe(2);
  expect(r.run("status", "--apply")).toBe(2);
  expect(r.run("strays", "--bogus")).toBe(2);
});
