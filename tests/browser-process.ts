import { expect, test } from "bun:test";
import { chromium, type Browser, type LaunchOptions } from "playwright-core";
import { runCommandBaseEnv } from "../src/engine/run-command";

/** The browser of every test: Playwright's own headless build of the same Chromium version. The full build paints at
 * screen speed also when nobody looks, so its pages wait two to three times longer. It is used when the headless build
 * is not installed, or with NEO_TEST_BROWSER=full. */
export async function launchTestBrowser(opts: LaunchOptions = {}): Promise<Browser> {
  if (process.env.NEO_TEST_BROWSER !== "full") {
    try {
      return await chromium.launch(opts);
    } catch (e) {
      if (!String(e).includes("Executable doesn't exist")) throw e;
    }
  }
  return chromium.launch({ ...opts, executablePath: chromium.executablePath() });
}

// In a long Bun run a prior browser can leave the next one disconnected
// without resolving Playwright's pending calls. Keep the affected demos,
// their loopback servers and their entire browser lifecycle in a child.
export function inBrowserProcess(file: string): boolean {
  return process.env.NEO_BROWSER_TEST_FILE === file;
}

/** Leave single-file runs alone. In a combined run Bun.argv[1] is the first
 * file. A later suite gets a fresh runner for each selected browser case.
 * The ordinary filter, skip and per-case limits apply to the real body. */
export function browserTests(file: string, available: boolean) {
  const direct = inBrowserProcess(file) || Bun.argv[1] === file;
  const register = test.skipIf(!available);
  // Use the child's limit for direct runs too. Playwright's own waits can
  // exceed Bun's five seconds, which closes the browser for every later case.
  function check(title: string, body: () => Promise<void>, timeout = 30_000) {
    if (direct) {
      register(title, body, timeout);
      return;
    }
    // The parent also waits for startup and the browser setup/teardown hooks.
    const deadline = timeout + 30_000;
    register(title, () => runBrowserProcess(file, deadline, 1, title), deadline + 10_000);
  }
  return { run: direct && available, check };
}

export function runBrowserProcess(file: string, timeout: number, expected: number, title?: string): void {
  const filter = title ? ["-t", "^" + title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$"] : [];
  // The parent has no work to serve while this test runs. A synchronous
  // wait collects the child even when the shared runner misses its exit.
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "test", "--timeout", "30000", ...filter, file], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    timeout, maxBuffer: 20_000,
    env: {
      ...runCommandBaseEnv(),
      NEO_BROWSER_TEST_FILE: file,
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      ...(process.env.NEO_TEST_BROWSER ? { NEO_TEST_BROWSER: process.env.NEO_TEST_BROWSER } : {}),
      ...(process.env.NEO_SHOTS_DIR ? { NEO_SHOTS_DIR: process.env.NEO_SHOTS_DIR } : {}),
    },
  });
  const output = result.stderr.toString() + result.stdout.toString();
  if (!result.success) throw new Error(`Browser process failed (${result.exitCode}):\n${output}`);
  // A missing browser cache or an unmatched title can still exit zero.
  expect(output).toMatch(new RegExp(`^\\s*${expected} pass$`, "m"));
  expect(output).not.toMatch(/^\s*[1-9]\d* skip$/m);
}
