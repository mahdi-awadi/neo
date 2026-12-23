// ADR-0167: the /proc reader's CPU counter. Read-only, on this test's own process.
import { test, expect } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { realProcFs } from "../src/engine/proc-tree";

test("cpuTicks reads the process's own and reaped-child CPU time, and only grows", () => {
  const before = realProcFs.cpuTicks!(process.pid)!;
  const until = Date.now() + 120;
  while (Date.now() < until) Math.sqrt(Math.random());
  const after = realProcFs.cpuTicks!(process.pid)!;
  expect(before).toBeGreaterThanOrEqual(0);
  expect(after).toBeGreaterThan(before);
});

test("cpuTicks of a process that is gone is undefined", () => {
  expect(realProcFs.cpuTicks!(2_147_483_000)).toBeUndefined();
});

test("established: this process with its own 127.0.0.1 connection, a child without one, a gone pid", async () => {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const accepted = new Promise<Socket>((r) => server.once("connection", r));
  const client = connect((server.address() as AddressInfo).port, "127.0.0.1");
  try {
    await new Promise<void>((r) => client.once("connect", r));
    const peer = await accepted;
    expect(realProcFs.established!(process.pid)).toBe(true);
    expect(realProcFs.established!(child.pid)).toBe(false);
    expect(realProcFs.established!(2 ** 30)).toBeUndefined();
    peer.destroy();
  } finally {
    client.destroy();
    server.close();
    child.kill();
    await child.exited;
  }
});
