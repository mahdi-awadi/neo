import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { transcriptBoundary } from "./resume-cache";

/** A JSON key for usage is either literal or contains a Unicode escape.
 * This only rules out unrelated lines. Always parse and validate candidates. */
export function mayContainUsage(line: string): boolean {
  return line.includes('"usage"') || line.includes("\\u");
}

const usageKey = Buffer.from('"usage"');
const escapePrefix = Buffer.from("\\u");

/** Match the same candidates before decoding large tool results. The reader
 * joins fragments first. Advance both searches past a matched line so each
 * byte is scanned a bounded number of times, even for many escaped keys. */
export function decodeUsageLines(block: Buffer): string {
  const lines: string[] = [];
  let key = block.indexOf(usageKey);
  let escape = block.indexOf(escapePrefix);
  while (key >= 0 || escape >= 0) {
    const match = key < 0 ? escape : escape < 0 ? key : Math.min(key, escape);
    const start = block.lastIndexOf(10, match) + 1;
    const end = block.indexOf(10, match);
    lines.push(block.toString("utf8", start, end < 0 ? block.length : end));
    if (end < 0) break;
    if (key >= 0 && key < end) key = block.indexOf(usageKey, end + 1);
    if (escape >= 0 && escape < end) escape = block.indexOf(escapePrefix, end + 1);
  }
  return lines.join("\n");
}

export interface TranscriptState<T> {
  dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number;
  stamp: ReturnType<typeof Bun.hash>;
  /** The next read begins immediately after the last complete newline. */
  offset: number;
  complete: T;
  /** Includes a valid last record without a newline, replaced on the next append. */
  current: T;
}

/** Fold complete lines separately from the last provisional line. A new copy
 * keeps a failed read from corrupting an existing cursor. Missing files and
 * I/O errors are handled by each caller. Never keep raw lines in the cursor. */
export function readTranscript<T>(file: string, previous: TranscriptState<T> | undefined, fold: {
  copy: (prior?: T) => T;
  add: (target: T, text: string) => void;
  decode?: (block: Buffer, target: T) => string;
}): TranscriptState<T> | undefined {
  const stat = lstatSync(file);
  if (!stat.isFile()) return undefined;
  if (previous && stat.dev === previous.dev && stat.ino === previous.ino && stat.size === previous.size &&
    stat.mtimeMs === previous.mtimeMs && stat.ctimeMs === previous.ctimeMs) return previous;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return undefined;
    const { dev, ino, size, mtimeMs, ctimeMs } = opened;
    const mark = transcriptBoundary(fd, size);
    if (!mark) return undefined;
    const append = previous && previous.dev === dev && previous.ino === ino && size > previous.size &&
      transcriptBoundary(fd, previous.size)?.stamp === previous.stamp;
    const complete = fold.copy(append ? previous.complete : undefined);
    let offset = append ? previous.offset : 0;
    let pos = offset;
    const buffer = Buffer.alloc(Math.min(256 * 1024, size - pos));
    const pending: Buffer[] = [];
    const add = (target: T, block: Buffer) => fold.add(target, fold.decode ? fold.decode(block, target) : block.toString("utf8"));
    while (pos < size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (!n) return undefined;
      const chunk = buffer.subarray(0, n);
      const boundary = chunk.lastIndexOf(10) + 1;
      if (boundary) {
        const lines = chunk.subarray(0, boundary);
        add(complete, pending.length ? Buffer.concat([...pending, lines]) : lines);
        pending.length = 0;
        offset = pos + boundary;
      }
      if (boundary < n) pending.push(Buffer.from(chunk.subarray(boundary)));
      pos += n;
    }
    const current = pending.length ? fold.copy(complete) : complete;
    if (pending.length) add(current, Buffer.concat(pending));
    return { dev, ino, size, mtimeMs, ctimeMs, stamp: mark.stamp, offset, complete, current };
  } finally { closeSync(fd); }
}
