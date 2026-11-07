/** W5 T24 (spec 6): does an `export` in one Bash call reach the next one? Record the answer in docs/sdk-notes.md. */
import { test } from "bun:test";
import { randomBytes } from "node:crypto";
import { liveSession, PROBE_TIMEOUT_MS, report, SKIP_LIVE, withTempDir } from "./probe-kit";

test.skipIf(SKIP_LIVE)("T24 an export in one Bash call, read in the next", async () => {
  await withTempDir(async (dir) => {
    const nonce = `NONCE${randomBytes(4).toString("hex")}`;
    const s = liveSession(dir);
    try {
      s.send(`Use the Bash tool twice, as two separate calls. First: export NEO_PROBE=${nonce}. Second: echo "seen=[$NEO_PROBE]". Then end your turn.`);
      await s.waitFor((c) => c.results.length >= 1, 90_000, "first result");
      const text = JSON.stringify(s.collected.all.map((x) => x.msg));
      report("T24", { exportReachedNextCall: text.includes(`seen=[${nonce}]`), nonceSeen: text.includes(nonce) });
    } finally {
      await s.close();
    }
  });
}, PROBE_TIMEOUT_MS);
