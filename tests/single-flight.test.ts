import { test, expect } from "bun:test";
import { singleFlight } from "../src/engine/single-flight";
import { requestMemoryTidy } from "../src/engine/producers/engine";

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const tick = () => new Promise((r) => setTimeout(r, 0));

test("a second fire while one runs starts nothing and answers running; after it ends a new one starts", async () => {
  const g = gate();
  let starts = 0;
  const sf = singleFlight(() => { starts++; return g.p; });
  expect(await sf.fire()).toBeUndefined();
  expect(sf.busy()).toBe(true);
  expect(await sf.fire()).toBe("running");
  expect(starts).toBe(1);
  g.open();
  await tick();
  expect(sf.busy()).toBe(false);
  expect(await sf.fire()).toBeUndefined();
  expect(starts).toBe(2);
});

test("a failed run frees the slot (async reject or sync throw)", async () => {
  let n = 0;
  const sf = singleFlight(() => { n++; if (n === 2) throw new Error("sync"); return Promise.reject(new Error("async")); });
  await sf.fire();
  await tick();
  expect(sf.busy()).toBe(false);
  await expect(sf.fire()).rejects.toThrow("sync");
  expect(sf.busy()).toBe(false);
});

test("requestMemoryTidy: started, queued without a hook, running when the hook says so; the request is written every time", async () => {
  const writes: unknown[] = [];
  const ledger = { setMeta: (_k: string, v: unknown) => { writes.push(v); } } as never;
  expect(await requestMemoryTidy(ledger, "gold", 1)).toBe("queued");
  expect(await requestMemoryTidy(ledger, "gold", 2, { fire: async () => {} })).toBe("started");
  expect(await requestMemoryTidy(ledger, "gold", 3, { fire: async () => "running" })).toBe("running");
  expect(writes.length).toBe(3);
});
