import { parentPort, workerData } from "node:worker_threads";
import { createUsageMeter } from "./usage";

const meter = createUsageMeter(workerData);
parentPort!.on("message", (now: number) => {
  try { parentPort!.postMessage(meter.snapshot(now)); }
  catch { parentPort!.postMessage(null); }
});
