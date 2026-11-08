import { describe, test, expect, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { realUpdateSys } from "../src/engine/update-sys";

// A minimal stdio MCP server: answers initialize, then tools/list with two tools.
const SERVER = `
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === 1) console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } }));
    if (m.id === 2) console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "a" }, { name: "b" }] } }));
  }
});
`;

test("probeMcp starts a stdio server, initializes it and counts its tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-probe-"));
  writeFileSync(join(dir, "server.js"), SERVER);
  const r = await realUpdateSys().probeMcp({ command: process.execPath, args: [join(dir, "server.js")] }, 10_000);
  expect(r).toEqual({ ok: true, tools: 2 });
});

test("probeMcp reports a server that never answers, and a command that does not exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-probe-"));
  writeFileSync(join(dir, "mute.js"), "setInterval(() => {}, 1000);");
  const mute = await realUpdateSys().probeMcp({ command: process.execPath, args: [join(dir, "mute.js")] }, 300);
  expect(mute.ok).toBe(false);
  expect(mute.error).toContain("no tools/list reply");
  const missing = await realUpdateSys().probeMcp({ command: "/nonexistent/neo-mcp", args: [] }, 300);
  expect(missing.ok).toBe(false);
});

test("exec returns the exit code and output, times out, and reports a missing binary as 127", async () => {
  const sys = realUpdateSys();
  expect(await sys.exec(["sh", "-c", "echo hi; exit 3"])).toMatchObject({ code: 3, out: "hi\n" });
  expect((await sys.exec(["sleep", "5"], { timeoutMs: 100 })).code).toBe(124);
  expect((await sys.exec(["/nonexistent/neo-bin"])).code).toBe(127);
});

test("writeFile is atomic and readFile/listDir/sha256 see the result", () => {
  const sys = realUpdateSys();
  const dir = mkdtempSync(join(tmpdir(), "neo-sys-"));
  sys.writeFile(join(dir, "a.json"), "{}");
  expect(sys.readFile(join(dir, "a.json"))).toBe("{}");
  expect(sys.sha256(join(dir, "a.json"))).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  expect(sys.listDir(dir)).toEqual([]);
  expect(sys.readFile(join(dir, "missing"))).toBeUndefined();
});


// The OS transport is the fault seam: exercise the real probe lifecycle without depending on
// whether this executor permits child stdio. A failure must return a result and release its child.
function probeTransport(opts: { failAt?: number; failure?: "write" | "flush" | "async flush"; readError?: boolean; close?: boolean; mute?: boolean; killError?: boolean; cancelPending?: boolean; releaseError?: boolean; protocolError?: number } = {}) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  let killed = 0;
  let current: { id?: number; method?: string };
  const sent: Array<{ id?: number; method?: string }> = [];
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { cancelled = true; if (opts.cancelPending) return new Promise<void>(() => {}); },
  });
  const proc = {
    stdout: { getReader() {
      const reader = stdout.getReader();
      return {
        read: () => reader.read(),
        cancel: () => reader.cancel(),
        releaseLock() { reader.releaseLock(); if (opts.releaseError) throw new Error("release denied"); },
      };
    } },
    stdin: {
      write(text: string) {
        if (opts.failure === "write" && sent.length + 1 === opts.failAt) throw new Error("write denied");
        current = JSON.parse(text);
        sent.push(current);
        return text.length;
      },
      flush() {
        if (sent.length === opts.failAt) {
          if (opts.failure === "flush") throw new Error("flush denied");
          if (opts.failure === "async flush") return Promise.reject(new Error("async flush denied"));
        }
        if (opts.readError) controller.error(new Error("read denied"));
        else if (opts.close) controller.close();
        else if (!opts.mute && current.id) controller.enqueue(encoder.encode(JSON.stringify(
          opts.protocolError === current.id ? { id: current.id, error: { message: "protocol denied" } }
            : { id: current.id, result: current.id === 2 ? { tools: [{ name: "one" }, { name: "two" }] } : {} },
        ) + "\n"));
        return 0;
      },
    },
    kill() { killed++; if (opts.killError) throw new Error("already gone"); },
  };
  return { proc, sent, killed: () => killed, cancelled: () => cancelled };
}

async function controlledProbe(opts: Parameters<typeof probeTransport>[0], timeoutMs = 100) {
  const transport = probeTransport(opts);
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => transport.proc) as unknown as typeof Bun.spawn);
  try {
    return { result: await realUpdateSys().probeMcp({ command: "controlled-mcp", args: [] }, timeoutMs), transport };
  } finally {
    spawn.mockRestore();
  }
}

describe("probeMcp lifecycle", () => {
  for (const failure of ["write", "flush", "async flush"] as const) {
    for (const failAt of [1, 2, 3]) {
      test(`contains ${failure} failure at protocol message ${failAt} and cleans up`, async () => {
        const { result, transport } = await controlledProbe({ failure, failAt });
        expect(result).toEqual({ ok: false, tools: 0, error: expect.stringContaining(`${failure} denied`) });
        expect(transport.killed()).toBe(1);
        expect(transport.cancelled()).toBe(true);
      });
    }
  }
  test("successful exchange lists tools and releases the child and reader", async () => {
    const { result, transport } = await controlledProbe({});
    expect(result).toEqual({ ok: true, tools: 2 });
    expect(transport.sent.map(m => m.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(transport.killed()).toBe(1);
    expect(transport.cancelled()).toBe(true);
  });
  for (const protocolError of [1, 2]) {
    test(`reports protocol error for response ${protocolError} and cleans up`, async () => {
      const { result, transport } = await controlledProbe({ protocolError });
      expect(result).toEqual({ ok: false, tools: 0, error: expect.stringContaining("protocol denied") });
      expect(transport.killed()).toBe(1);
      expect(transport.cancelled()).toBe(true);
    });
  }
  test("contains stdout read failure", async () => {
    const { result, transport } = await controlledProbe({ readError: true });
    expect(result).toEqual({ ok: false, tools: 0, error: expect.stringContaining("read denied") });
    expect(transport.killed()).toBe(1);
  });
  test("reports early exit", async () => {
    const { result, transport } = await controlledProbe({ close: true });
    expect(result).toEqual({ ok: false, tools: 0, error: expect.stringContaining("server exited") });
    expect(transport.killed()).toBe(1);
  });
  test("a timeout releases the child and pending reader", async () => {
    const { result, transport } = await controlledProbe({ mute: true }, 5);
    expect(result).toEqual({ ok: false, tools: 0, error: "no tools/list reply within 5ms" });
    expect(transport.killed()).toBe(1);
    expect(transport.cancelled()).toBe(true);
  });
  test("reader release errors preserve a successful probe result", async () => {
    const { result, transport } = await controlledProbe({ releaseError: true });
    expect(result).toEqual({ ok: true, tools: 2 });
    expect(transport.killed()).toBe(1);
    expect(transport.cancelled()).toBe(true);
  });
  test("pending cancellation cannot prevent a timeout result", async () => {
    const { result, transport } = await controlledProbe({ mute: true, cancelPending: true }, 5);
    expect(result).toEqual({ ok: false, tools: 0, error: "no tools/list reply within 5ms" });
    expect(transport.killed()).toBe(1);
    expect(transport.cancelled()).toBe(true);
  });
  test("cleanup errors preserve the useful transport failure", async () => {
    const { result, transport } = await controlledProbe({ failure: "write", failAt: 1, killError: true });
    expect(result).toEqual({ ok: false, tools: 0, error: expect.stringContaining("write denied") });
    expect(transport.killed()).toBe(1);
    expect(transport.cancelled()).toBe(true);
  });
});
