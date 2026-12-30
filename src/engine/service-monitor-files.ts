// The operator filesystem boundary. Private files are never resolved through worker paths.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

function refused(): never { throw Error("unsafe service monitor path"); }

export function containsPath(parent: string, child: string) {
  const relativePath = relative(parent, child);
  return relativePath !== ".." && !relativePath.startsWith(".." + sep);
}

export function privateMonitorDirectory(path: string) {
  if (path === sep || resolve(path) !== path) refused();
  const uid = process.geteuid?.();
  let current = sep as string;
  for (const part of path.slice(1).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) && (stat.uid !== 0 || !(stat.mode & 0o1000)))) refused();
    if (current === path && (stat.uid !== uid || (stat.mode & 0o777) !== 0o700)) refused();
  }
}

function privateMonitorFile(path: string, optional = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat && optional) return;
  if (!stat?.isFile() || stat.uid !== BigInt(process.geteuid?.() ?? -1) || stat.nlink !== 1n ||
    (stat.mode & 0o777n) !== 0o600n) refused();
  return stat;
}

export function monitorDatabaseIdentity(path: string) {
  if (resolve(path) !== path) refused();
  privateMonitorDirectory(dirname(path));
  const file = privateMonitorFile(path)!;
  for (const sidecar of ["-wal", "-shm", "-journal"]) privateMonitorFile(path + sidecar, true);
  return [file.dev, file.ino].join(":");
}

export function readPrivateMonitorFile(path: string, limit: number) {
  if (resolve(path) !== path) refused();
  privateMonitorDirectory(dirname(path));
  const stamp = (file: ReturnType<typeof privateMonitorFile>) =>
    [file?.dev, file?.ino, file?.ctimeNs, file?.mtimeNs, file?.size].join(":");
  const file = privateMonitorFile(path)!;
  if (file.size < 1n || file.size > BigInt(limit)) refused();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = stamp(file);
    if (stamp(fstatSync(fd, { bigint: true })) !== identity) refused();
    const bytes = Buffer.alloc(Number(file.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) refused();
      offset += n;
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== identity || stamp(privateMonitorFile(path)) !== identity) refused();
    return { identity, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } finally { closeSync(fd); }
}
