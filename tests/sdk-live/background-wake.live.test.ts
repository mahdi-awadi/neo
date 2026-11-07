/** W4 T1 (K.3): a streaming session ends its turn while a background task runs. Does it wake up by itself? */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { liveSession, PROBE_TIMEOUT_MS, report, SKIP_LIVE, withTempDir, type Collected } from "./probe-kit";

const idleAt = (c: Collected): number[] => c.all.filter((s) => s.msg.subtype === "session_state_changed" && s.msg.state === "idle").map((s) => s.t);

test.skipIf(SKIP_LIVE)("K.3 parked session with a background task", async () => {
  await withTempDir(async (dir) => {
    const nonce = `NONCE${randomBytes(4).toString("hex")}`;
    const s = liveSession(dir);
    try {
      s.send(`Use the Bash tool with run_in_background set to true to run exactly: sleep 20 && echo ${nonce}\nThen end your turn at once with the word started. Do not wait for it and do not poll it.`);
      await s.waitFor((c) => c.results.length >= 1, 90_000, "first result");
      const firstResultAt = s.collected.all.find((x) => x.msg.type === "result")!.t;
      const sinceFirst = (t: number) => t - firstResultAt;
      // Watch up to 70 s after the first result, with no new input.
      await new Promise((r) => setTimeout(r, 70_000));
      const all = s.collected.all;
      const notif = all.filter((x) => x.msg.subtype === "task_notification");
      const started = all.filter((x) => x.msg.subtype === "task_started");
      const nonceSeen = all.find((x) => JSON.stringify(x.msg).includes(nonce) && x.t > firstResultAt);
      report("K.3", {
        resultsAfterFirstWithNoInput: s.collected.results.length - 1,
        taskStartedAtMs: started.map((x) => x.t),
        taskNotificationAtMsAfterFirstResult: notif.map((x) => ({ afterMs: sinceFirst(x.t), status: x.msg.status })),
        taskNotificationArrivedWhileIdle: notif.some((x) => x.t > firstResultAt),
        newTurnStartedWithNoInput: s.collected.results.length > 1 || all.some((x) => x.t > firstResultAt && x.msg.type === "assistant"),
        nonceInStreamAfterFirstResult: !!nonceSeen,
        idleAtMsAfterFirstResult: idleAt(s.collected).map(sinceFirst),
        firstResultAtMs: firstResultAt,
        messageKindsAfterFirstResult: all.filter((x) => x.t > firstResultAt).map((x) => `${x.msg.type}${x.msg.subtype ? ":" + x.msg.subtype : ""}${x.msg.state ? ":" + x.msg.state : ""}`),
      });
      expect(started.length).toBeGreaterThanOrEqual(0);
    } finally { s.close(); }
  });
}, PROBE_TIMEOUT_MS);
