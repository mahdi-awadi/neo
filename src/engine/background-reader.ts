import { Worker } from "node:worker_threads";

/** One local reader with at most one outstanding request. Callers own the
 * choice to share or skip concurrent refreshes. An exited worker is replaced
 * on demand. A late message from the old thread cannot satisfy a new read. */
export function createBackgroundReader<Input, Output>(url: URL, workerData?: unknown) {
  let worker: Worker | undefined;
  let pending: { resolve: (value: Output) => void; reject: (error: Error) => void } | undefined;
  let closed = false;
  const reset = () => {
    const old = worker;
    worker = undefined;
    pending?.reject(new Error("Background reader stopped"));
    pending = undefined;
    if (old) void old.terminate().catch(() => {});
  };
  const start = () => {
    const w = new Worker(url, { workerData, env: {}, execArgv: [] });
    w.on("message", (result: Output | null) => {
      if (worker !== w) return;
      if (result === null) pending?.reject(new Error("Background read failed"));
      else pending?.resolve(result);
      pending = undefined;
      w.unref();
    });
    w.on("error", () => { if (worker === w) reset(); });
    w.on("exit", () => { if (worker === w) reset(); });
    return w;
  };
  const read = (input: Input) => new Promise<Output>((resolve, reject) => {
    if (closed || pending) return reject(new Error("Background reader unavailable"));
    pending = { resolve, reject };
    try {
      worker ??= start();
      worker.ref();
      worker.postMessage(input);
    } catch { reset(); }
  });
  return { read, close() { closed = true; reset(); } };
}
