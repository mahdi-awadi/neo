// ADR-0093 review fixes (security review, 2026-11-07): the customer sandbox, tool list, memory, git, reads.
import { test, expect } from "bun:test";
import { runOrder } from "../src/engine/session-runner";
import { customerSandbox, CUSTOMER_SANDBOX_REFUSAL } from "../src/engine/customer-session";
import type { Order } from "../src/types";

const order = (): Order => ({ id: "o1", source: "neo", folder: "/tmp/x", task: "t", chatId: 1, createdAt: 1 });
const h = { onMessage: () => {}, onEscalation: async () => "deny" as const };
function capture() {
  const seen: Array<Record<string, unknown>> = [];
  const q = (args: { prompt: unknown; options: Record<string, unknown> }) => {
    seen.push(args.options);
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  return { seen, q };
}

test("CH.1 customer sandbox is preserved; an ordinary operator receives only public network intent", async () => {
  const { seen, q } = capture();
  const sb = customerSandbox({ cwd: "/tmp/x", writable: ["/tmp/x"], home: "/home/neo" });
  await runOrder(order(), h, { query: q as never, sandbox: sb });
  expect(seen[0]!.sandbox).toEqual(sb);
  await runOrder(order(), h, { query: q as never });
  expect(seen[1]!.sandbox).toEqual({ network: { allowedDomains: ["*"] } });
});

test("CH.2 the customer sandbox is on, fails closed, allows no unsandboxed command, writes only where told, reads not the home dir", () => {
  const sb = customerSandbox({ cwd: "/work/wt", writable: ["/work/wt", "/p/.git/objects"], home: "/home/neo" });
  expect(sb.enabled).toBe(true);
  expect(sb.failIfUnavailable).toBe(true);
  expect(sb.allowUnsandboxedCommands).toBe(false);
  expect(sb.autoAllowBashIfSandboxed).toBe(false);
  expect(sb.filesystem?.allowWrite).toEqual(["/work/wt", "/p/.git/objects"]);
  expect(sb.filesystem?.denyRead).toContain("/home/neo");
  expect(sb.filesystem?.allowRead).toContain("/work/wt");
  expect(sb.network?.allowedDomains).toEqual([]);
});

test("CH.3 a customer run blocks reads and writes outside the working folder", async () => {
  const { seen, q } = capture();
  await runOrder(order(), h, { query: q as never, blockOutsideWrites: true });
  expect((seen[0]!.settings as { permissions?: unknown }).permissions).toEqual({
    blockWritesOutsideWorkingDirectories: true,
    blockReadsOutsideWorkingDirectories: true,
  });
  expect(CUSTOMER_SANDBOX_REFUSAL).toContain("sandbox");
});
