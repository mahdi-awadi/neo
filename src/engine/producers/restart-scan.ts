import { createBackgroundReader } from "../background-reader";
import { engineTimeouts } from "../limits";
import type { BuildCheck, IntegrationGap, RestartDeps, restartDrafts, restartReport } from "./restart";

type Facts = Omit<RestartDeps, "run">;
type Drafts = ReturnType<typeof restartDrafts>;

/** The periodic refresh can involve several consecutive git commands. Run the
 * same producer as /gated in isolation. Only the daemon touches the ledger. */
export function createRestartScan(
  snapshot: () => Facts,
  publish: (result: Drafts) => void,
  reader = createBackgroundReader<Facts, ReturnType<typeof restartReport>>(
    new URL("./restart-scan-worker.ts", import.meta.url), { gitReadMs: engineTimeouts().gitReadMs },
  ),
) {
  let running = false;
  let closed = false;
  let latest: IntegrationGap | undefined;
  let checked: BuildCheck | undefined;
  return {
    gap: () => latest,
    check: (): BuildCheck | undefined => checked,
    async tick() {
      if (running || closed) return;
      running = true;
      try {
        const result = await reader.read(snapshot());
        if (closed) return;
        latest = result === "error" ? undefined : result.gap;
        checked = result === "error" ? undefined
          : { ...(result.gap ? { gap: result.gap } : {}), ...(result.current ? { current: true } : {}), checkedAt: Date.now() };
        publish(result === "error" ? result : result.drafts);
      } catch (error) {
        latest = undefined;
        checked = undefined;
        if (!closed) throw error;
      } finally { running = false; }
    },
    close() {
      if (closed) return;
      closed = true;
      latest = undefined;
      checked = undefined;
      reader.close();
    },
  };
}
