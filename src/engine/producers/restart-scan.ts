import { createBackgroundReader } from "../background-reader";
import { engineTimeouts } from "../limits";
import type { RestartDeps, restartDrafts } from "./restart";

type Facts = Omit<RestartDeps, "run">;
type Drafts = ReturnType<typeof restartDrafts>;

/** The periodic refresh can involve several consecutive git commands. Run the
 * same producer as /gated in isolation. Only the daemon touches the ledger. */
export function createRestartScan(
  snapshot: () => Facts,
  publish: (result: Drafts) => void,
  reader = createBackgroundReader<Facts, Drafts>(
    new URL("./restart-scan-worker.ts", import.meta.url), { gitReadMs: engineTimeouts().gitReadMs },
  ),
) {
  let running = false;
  let closed = false;
  return {
    async tick() {
      if (running || closed) return;
      running = true;
      try {
        const result = await reader.read(snapshot());
        if (!closed) publish(result);
      } catch (error) {
        if (!closed) throw error;
      } finally { running = false; }
    },
    close() {
      if (closed) return;
      closed = true;
      reader.close();
    },
  };
}
