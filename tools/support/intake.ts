import { importSupportIssue } from "../../src/engine/support-issue";

if (import.meta.main) {
  const [verb, manifest, alias, inbox, ...extra] = process.argv.slice(2);
  try {
    if (verb !== "import-issue" || !manifest || !alias || !inbox || extra.length) throw Error();
    console.log(JSON.stringify(importSupportIssue(manifest, alias, inbox)));
  } catch {
    console.error(JSON.stringify({ ok: false, code: "held" }));
    process.exitCode = 1;
  }
}
