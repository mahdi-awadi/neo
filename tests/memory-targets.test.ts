// W7 review #13: the memory target list is filled at boot and refreshed on the engine tick, independent of history.
import { expect, test } from "bun:test";
import { createTargetList } from "../src/engine/memory-targets";

const t = (n: string) => ({ project: n }) as never;

test("starts empty, fills on the first refresh, and is throttled by everyMs", async () => {
  let now = 1000;
  let calls = 0;
  const l = createTargetList<{ project: string }>({ load: async () => { calls++; return [t(`p${calls}`)]; }, everyMs: 500, now: () => now });
  expect(l.get()).toEqual([]);
  await l.refresh();
  expect(l.get()).toEqual([t("p1")]);
  await l.refresh(); // too soon
  expect(calls).toBe(1);
  now += 500;
  await l.refresh();
  expect(l.get()).toEqual([t("p2")]);
});

test("set() lets another pass (the history repo feed) update the list; a failing load keeps the last list", async () => {
  let fail = false;
  const l = createTargetList<{ project: string }>({ load: async () => { if (fail) throw new Error("x"); return [t("a")]; }, everyMs: 0, now: () => 0 });
  await l.refresh();
  fail = true;
  await l.refresh();
  expect(l.get()).toEqual([t("a")]);
  l.set([t("b")]);
  expect(l.get()).toEqual([t("b")]);
});

test("a refresh already running is not started twice", async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const l = createTargetList<{ project: string }>({ load: async () => { calls++; await gate; return []; }, everyMs: 0, now: () => 0 });
  const a = l.refresh();
  const b = l.refresh();
  release();
  await Promise.all([a, b]);
  expect(calls).toBe(1);
});

test("history discovery and periodic refresh share the live scan, including failures", async () => {
  let calls = 0;
  let fail = false;
  const list = createTargetList<string>({ now: () => 0, everyMs: 200, load: async () => {
    calls++;
    if (fail) throw new Error("scan failed");
    return [String(calls)];
  } });
  const a = list.refresh();
  expect(await list.discover()).toEqual(["1"]);
  await a;
  expect(calls).toBe(1);
  fail = true;
  await expect(list.discover()).rejects.toThrow("scan failed");
  expect(list.get()).toEqual(["1"]);
  fail = false;
  expect(await list.discover()).toEqual(["3"]);
});
