// Operator-owned input and state only. No default project, home directory or daemon ledger.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export class Refusal extends Error {}
export function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refusal(reason);
}
export const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const checkout = realpathSync(join(import.meta.dir, "../.."));

export function privateDir(path: string, create = false) {
  const dir = resolve(path);
  requireFact(dir !== checkout && !dir.startsWith(checkout + sep), "Use private storage outside this checkout.");
  if (create) {
    requireFact(realpathSync(dirname(dir)) === dirname(dir), "Use a real parent directory.");
    mkdirSync(dir, { mode: 0o700 });
  }
  const st = lstatSync(dir);
  requireFact(st.isDirectory() && realpathSync(dir) === dir && st.uid === process.getuid?.() && (st.mode & 0o077) === 0,
    "Use an owned, non-symlink directory with mode 0700.");
  return dir;
}
export function privateInput(path: string) {
  privateDir(dirname(resolve(path)));
  const st = lstatSync(path);
  requireFact(st.isFile() && st.nlink === 1 && st.uid === process.getuid?.() && (st.mode & 0o077) === 0,
    "Use an owned, private regular file with mode 0600.");
  return path;
}
export function boundedRead(path: string, limit = 1_048_576) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    requireFact(st.isFile() && st.size <= limit, "Expected a bounded regular file.");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
export function readPrivate(path: string): unknown {
  return JSON.parse(boundedRead(privateInput(path), 4_194_304));
}
export function savePrivate(path: string, value: unknown) {
  savePrivateText(path, JSON.stringify(value, null, 2) + "\n");
}
export function savePrivateText(path: string, data: string) {
  privateDir(dirname(resolve(path)));
  if (existsSync(path)) privateInput(path);
  const tmp = path + "." + randomUUID() + ".tmp";
  requireFact(Buffer.byteLength(data) <= 4_194_304, "Private state size limit reached.");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}
export function locked<T>(dir: string, fn: () => T): T {
  const path = join(privateDir(dir), "writer.lock");
  const fd = openSync(path, "wx", 0o600);
  try { return fn(); }
  finally { closeSync(fd); unlinkSync(path); }
}
export function fail(e: unknown) {
  console.error(e instanceof Refusal ? e.message : "Check the command, input format, directory permissions and writer lock.");
  process.exitCode = 2;
}
