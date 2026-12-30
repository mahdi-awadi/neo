import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBackgroundReader } from "../src/engine/background-reader";

test("local reads isolate the environment, recover from an exit and reject overlapping input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-reader-"));
  const file = join(dir, "fixture.ts");
  writeFileSync(file, `
    import { parentPort } from "node:worker_threads";
    parentPort!.on("message", (value: string) => {
      if (value === "exit") return process.exit(0);
      if (value === "hang") return;
      parentPort!.postMessage(value === "bad" ? null : process.env.NEO_TEST_READER_ENV || value);
    });
  `);
  const previous = process.env.NEO_TEST_READER_ENV;
  process.env.NEO_TEST_READER_ENV = "ambient";
  const reader = createBackgroundReader<string, string>(pathToFileURL(file));
  try {
    const first = reader.read("one");
    await expect(reader.read("two")).rejects.toThrow("unavailable");
    expect(await first).toBe("one");
    await expect(reader.read("bad")).rejects.toThrow("failed");
    await expect(reader.read("exit")).rejects.toThrow("stopped");
    expect(await reader.read("fresh")).toBe("fresh");
    const pending = reader.read("hang");
    reader.close();
    await expect(pending).rejects.toThrow("stopped");
    await expect(reader.read("late")).rejects.toThrow("unavailable");
  } finally {
    if (previous === undefined) delete process.env.NEO_TEST_READER_ENV;
    else process.env.NEO_TEST_READER_ENV = previous;
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
