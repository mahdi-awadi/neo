import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

/** Protect the dedicated directory before opening SQLite, including WAL files
 * and migration backups. Never change the target of a data directory symlink. */
export function ensureDaemonData(root: string): void {
  const path = join(root, "data");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const dir = fstatSync(fd);
    if (!dir.isDirectory() || dir.uid !== process.geteuid?.()) {
      throw new Error("Neo requires a data directory owned by the daemon account.");
    }
    if ((dir.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}
