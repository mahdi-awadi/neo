import { parentPort, workerData } from "node:worker_threads";
import { git } from "../git-read";
import { restartReport, type RestartDeps } from "./restart";

parentPort!.on("message", (d: Omit<RestartDeps, "run">) => {
  try {
    parentPort!.postMessage(restartReport({ ...d, run: (folder, args) => git(folder, args, workerData.gitReadMs) }));
  } catch { parentPort!.postMessage(null); }
});
