import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { openLedger } from "../../src/engine/ledger";
import { connectionSolo } from "../../src/engine/connection-client";
import { input } from "../connections";
import { runIntelligenceTrial, verifiedLessonCatalog } from "./trial";

const solo = () => connectionSolo(resolve(import.meta.dir, "../.."));
const unavailable = {ok:false, reason:"unavailable"};
async function run(args: string[]) {
  const [enable, action, workRoot, folder, snapshot, approval, capture] = args;
  if (enable !== "--enable" || !workRoot || !folder || !snapshot || !approval ||
      (action === "import" ? !capture || args.length !== 7 : action !== "lessons" || args.length !== 6)) return unavailable;
  // This tool opens only an explicit operator-provided disposable snapshot. Existing ledger readers
  // require its current schema; the running database and worker runtime are never discovered here.
  const file = lstatSync(snapshot);
  if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0 ||
      realpathSync(snapshot) !== snapshot || solo()) return unavailable;
  const approved: unknown = input(approval);
  const approvedText = JSON.stringify(approved);
  const ledger = openLedger(snapshot, {readonly:true});
  try {
    const host = { ledger, workRoot, folder, enabled:true, source:"imported" as const, solo,
      admitted:() => JSON.stringify(input(approval)) === approvedText };
    return action === "lessons" ? await verifiedLessonCatalog(host, approved) :
      await runIntelligenceTrial(host, approved, JSON.stringify(input(capture!)));
  } finally { ledger.close?.(); }
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2)).catch(() => unavailable);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
