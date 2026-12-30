import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemonData } from "../src/engine/daemon-data";

test("the daemon creates private storage and protects existing databases and sidecars without rewriting them", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-data-"));
  const data = join(root, "data");
  try {
    ensureDaemonData(root);
    expect(statSync(data).mode & 0o777).toBe(0o700);
    chmodSync(data, 0o755);
    const wal = join(data, "ledger.db-wal");
    writeFileSync(wal, "pending");
    const inode = statSync(wal).ino;
    ensureDaemonData(root);
    ensureDaemonData(root);
    expect(statSync(data).mode & 0o777).toBe(0o700);
    expect(statSync(wal).ino).toBe(inode);
    expect(readFileSync(wal, "utf8")).toBe("pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a data symlink cannot change permissions on an unrelated directory", () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-link-"));
  const target = join(root, "shared");
  try {
    mkdirSync(target);
    chmodSync(target, 0o755);
    symlinkSync(target, join(root, "data"));
    expect(() => ensureDaemonData(root)).toThrow();
    expect(statSync(target).mode & 0o777).toBe(0o755);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
