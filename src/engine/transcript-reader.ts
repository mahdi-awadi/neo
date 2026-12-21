import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { transcriptBoundary } from "./resume-cache";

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
    while (pos < size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (!n) return undefined;
      const chunk = buffer.subarray(0, n);
      const boundary = chunk.lastIndexOf(10) + 1;
      if (boundary) {
        const lines = chunk.subarray(0, boundary);
        fold.add(complete, (pending.length ? Buffer.concat([...pending, lines]) : lines).toString("utf8"));
        pending.length = 0;
        offset = pos + boundary;
      }
      if (boundary < n) pending.push(Buffer.from(chunk.subarray(boundary)));
      pos += n;
    }
    const current = pending.length ? fold.copy(complete) : complete;
    if (pending.length) fold.add(current, Buffer.concat(pending).toString("utf8"));
    return { dev, ino, size, mtimeMs, ctimeMs, stamp: mark.stamp, offset, complete, current };
  } finally { closeSync(fd); }
}
