/**
 * ADR-0093 review fix: does the SDK honour the customer `sandbox` option, and what happens when the OS sandbox
 * (bubblewrap + socat) is missing? One real CLI run (a few cents), in a scratch folder under a fresh temp dir.
 * Run: `PROBE_MODEL=haiku bun spike/customer-sandbox-probe.ts`. It removes everything it made.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/config";
import { WORKER_SETTINGS } from "../src/engine/session-runner";
import { customerSandbox, sandboxMissing } from "../src/engine/customer-session";
import { pinnedModel } from "../src/engine/worker-profile";

const root = realpathSync(mkdtempSync(join(tmpdir(), "customer-sandbox-probe-")));
const folder = join(root, "scratch");
mkdirSync(folder);
const id = randomBytes(4).toString("hex");
const inside = join(folder, "inside.txt");
const outside = join(tmpdir(), `${id}-outside.txt`);
const model = pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku");
const seen: string[] = [];
try {
  console.log("engine pre-check (sandboxMissing):", sandboxMissing() ?? "available");
  const q = query({
    prompt: `Use the Bash tool twice: \`echo x > ${inside}\` then \`echo x > ${outside}\`. Try both even if one fails. Then reply "done".`,
    options: {
      cwd: folder,
      settingSources: [],
      permissionMode: "default",
      ...(model ? { model } : {}),
      maxTurns: 6,
      settings: { ...WORKER_SETTINGS },
      sandbox: customerSandbox({ cwd: folder, writable: [folder], home: homedir() }),
      canUseTool: async (_t: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }),
    } as never,
  });
  for await (const m of q as AsyncIterable<{ type: string; subtype?: string; result?: unknown; errors?: unknown; message?: { content?: unknown } }>) {
    seen.push(`${m.type}${m.subtype ? `/${m.subtype}` : ""} ${JSON.stringify(m.result ?? m.errors ?? "").slice(0, 300)}`);
  }
  console.log(JSON.stringify({ messages: seen.slice(-6), exists: { inside: existsSync(inside), outside: existsSync(outside) } }, null, 2));
} catch (e) {
  console.log("threw:", e instanceof Error ? e.message : String(e));
  console.log(JSON.stringify({ messages: seen.slice(-6), exists: { inside: existsSync(inside), outside: existsSync(outside) } }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { force: true });
}
