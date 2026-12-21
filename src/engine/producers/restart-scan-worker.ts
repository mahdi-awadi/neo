import { parentPort, workerData } from "node:worker_threads";
import { git } from "../git-read";
import { restartDrafts, type RestartDeps } from "./restart";

parentPort!.on("message", (d: Omit<RestartDeps, "run">) => {
  try {
    parentPort!.postMessage(restartDrafts({ ...d, run: (folder, args) => git(folder, args, workerData.gitReadMs) }));
  } catch { parentPort!.postMessage(null); }
});
