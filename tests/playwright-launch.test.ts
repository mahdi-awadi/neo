import { expect, test } from "bun:test";
import { playwrightMcpLaunch } from "../src/engine/dispatch";

// Live probe 2026-11-19 (tester-planted-defect): as root, Chromium refused to start ("sandbox failure as root"), so
// the tester saw nothing rendered and every item stayed "unknown". Chromium cannot sandbox as root; only then add
// --no-sandbox. A non-root engine keeps the browser sandbox.
test("the Playwright MCP launch disables the Chromium sandbox only when the engine runs as root", () => {
  expect(playwrightMcpLaunch(0)).toEqual({ command: "playwright-mcp", args: ["--headless", "--isolated", "--no-sandbox"] });
  expect(playwrightMcpLaunch(1000)).toEqual({ command: "playwright-mcp", args: ["--headless", "--isolated"] });
  expect(playwrightMcpLaunch(undefined)).toEqual({ command: "playwright-mcp", args: ["--headless", "--isolated"] });
});
