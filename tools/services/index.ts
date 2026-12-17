// Operator commands only. The explicit read verb is the only path to the shared HTTPS transport.
import { z } from "zod";
import { webhookKey } from "../../src/engine/service-signals";
import { isAbsolute } from "node:path";
import { input } from "../connections";
import { servicePlan } from "../../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../../src/engine/service-evidence";
import { findSecret } from "../../src/engine/secret-patterns";

function run(args: string[]) {
  const root = process.cwd();
  const explicit = args[0] === "--store-dir";
  const directory = explicit ? args[1] : undefined;
  if (explicit && (!directory || !isAbsolute(directory))) throw Error("invalid directory");
  const [verb, ...params] = args.slice(explicit ? 2 : 0);
  if (verb === "summary" && params.length === 1) return readServiceSummary(root, params[0]!, Date.now(), directory);
  const secret = () => z.strictObject({ value: z.string() }).parse(input()).value;
  if (verb === "webhook-key" && !params.length) return { keySha256: webhookKey(secret()) };
  const file = params[0];
  if (!file) throw Error("invalid arguments");
  const selection = input(file);
  if (verb === "plan" && params.length === 1) {
    const descriptor = servicePlan(selection).connection;
    if (findSecret(JSON.stringify(descriptor))) throw Error("invalid service selection");
    return descriptor;
  }
  const revision = Number(params[1]);
  if (!Number.isSafeInteger(revision) || revision <= 0) throw Error("invalid arguments");
  const options = { selection, revision, root, directory };
  if (verb === "event" && params.length === 3 && params[2])
    return captureService(options, { webhook: input(params[2]), secret: secret() });
  if (verb === "read" && params.length === 2) return captureService(options, { live: true });
  if (verb === "import" && (params.length === 4 || params.length === 5) && params.every(Boolean)) {
    return captureService(options, { receipt: input(params[2]), response: input(params[3]),
      ...(params[4] ? { issue: input(params[4]) } : {}) });
  }
  throw Error("invalid arguments");
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await run(process.argv.slice(2)))); }
  catch (error) {
    // Files, provider bodies and parser errors may contain private data. Emit only controlled failure reasons.
    const safe = ["Solo disables connected reads", "invalid service selection", "service pin changed or disabled",
      "invalid or stale service receipt", "invalid or mismatched service response", "invalid or stale issue reference",
      "invalid or stale webhook", "selection requires local evidence", "invalid or stale issue reference or supplemental evidence",
      "older service evidence", "conflicting service evidence", "service read unavailable", "service storage limit"];
    const reason = error instanceof Error && safe.includes(error.message) ? error.message : "service command refused";
    console.log(JSON.stringify({ ok: false, reason }));
    process.exitCode = 1;
  }
}
