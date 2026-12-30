// The SDK's first call supplies the cache observation in the common case.
// The transcript is a fallback. Capture a byte boundary without reading the
// entire conversation on the interactive path.
import { readSync } from "node:fs";
import { inspectTranscript, sessionTranscriptPath, transcriptBoundary } from "./transcript-reader";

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
  const path = sessionTranscriptPath(folder, sessionId, opts.projectsDir);
  if (!path) return undefined;
  return inspectTranscript(path, (fd, { size, dev, ino }) => {
    const mark = transcriptBoundary(fd, size);
    if (!mark) return undefined;
    return () => inspectTranscript(path, (next, file) => {
      if (file.dev !== dev || file.ino !== ino || file.size <= size) return undefined;
      if (transcriptBoundary(next, size)?.stamp !== mark.stamp) return undefined;
      return firstAppended(next, size, file.size, mark.partial);
    });
  });
}
