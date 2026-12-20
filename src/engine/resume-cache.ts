// The SDK's first call supplies the cache observation in the common case.
// The transcript is a fallback. Capture a byte boundary without reading the
// entire conversation on the interactive path.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "./encode-cwd";

export type ResumeCacheProbe = () => number | undefined;

/** Skip malformed and unrelated records. A measured zero is a real miss. */
export function assistantCacheRead(line: string): number | undefined {
  try {
    const obj = JSON.parse(line);
    if (obj?.type !== "assistant") return undefined;
    const tokens = obj.message?.usage?.cache_read_input_tokens;
    return Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined;
  } catch { return undefined; }
}

// Keep a short change detector, never the text or an open descriptor. File
// identity alone cannot detect an in-place truncate followed by regrowth.
export function transcriptBoundary(fd: number, offset: number) {
  const end = Buffer.alloc(Math.min(128, offset));
  if (end.length && readSync(fd, end, 0, end.length, offset - end.length) !== end.length) return undefined;
  return { stamp: Bun.hash(end), partial: offset > 0 && end.at(-1) !== 10 };
}

function firstAppended(fd: number, offset: number, end: number, partial: boolean): number | undefined {
  const buffer = Buffer.alloc(Math.min(64 * 1024, end - offset));
  let parts: Buffer[] = [];
  while (offset < end) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
    if (!n) return undefined;
    offset += n;
    let start = 0;
    while (start < n) {
      const newline = buffer.subarray(0, n).indexOf(10, start);
      const stop = newline < 0 ? n : newline;
      if (!partial) {
        const segment = buffer.subarray(start, stop);
        if (newline < 0 && offset < end) {
          parts.push(Buffer.from(segment));
          break;
        }
        const line = parts.length ? Buffer.concat([...parts, segment]) : segment;
        const tokens = assistantCacheRead(line.toString("utf8"));
        if (tokens !== undefined) return tokens;
        parts = [];
      }
      if (newline < 0) break;
      partial = false;
      start = newline + 1;
    }
  }
  return undefined;
}

export function captureResumeCache(
  folder: string, sessionId: string, opts: { projectsDir?: string } = {},
): ResumeCacheProbe | undefined {
  if (!folder || !sessionId || sessionId.includes("/")) return undefined;
  const path = join(opts.projectsDir ?? join(homedir(), ".claude", "projects"), encodeCwd(folder), `${sessionId}.jsonl`);
  function inspect<T>(fn: (fd: number, file: { size: number; dev: number; ino: number }) => T): T | undefined {
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const file = fstatSync(fd);
        return file.isFile() ? fn(fd, file) : undefined;
      } finally { closeSync(fd); }
    } catch { return undefined; }
  }
  return inspect((fd, { size, dev, ino }) => {
    const mark = transcriptBoundary(fd, size);
    if (!mark) return undefined;
    return () => inspect((next, file) => {
      if (file.dev !== dev || file.ino !== ino || file.size <= size) return undefined;
      if (transcriptBoundary(next, size)?.stamp !== mark.stamp) return undefined;
      return firstAppended(next, size, file.size, mark.partial);
    });
  });
}
