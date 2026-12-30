import { expect, test } from "bun:test";
import { runIntelligenceTrial, verifiedLessonCatalog } from "../tools/intelligence/trial";
import { intelligenceFixture } from "../tools/intelligence/fixture";

test("Serena import projects tracked definitions and aliases while dropping same-name decoys", async () => {
  using f = intelligenceFixture();
  const result = await runIntelligenceTrial(f.host, f.serena, f.serenaResult);
  expect(result).toEqual({ ok: true, source: "fixture", locations: f.locations, rejected: 1 });
  expect(JSON.stringify(result)).not.toContain("response-canary");
  const dirty = f.write("caller.ts", "export function read() {}\n");
  expect(dirty).toBeUndefined();
  expect(await runIntelligenceTrial(f.host, f.serena, f.serenaResult)).toEqual({ok:false, reason:"unavailable"});
});

test("Hindsight import resolves only still-verified, exact, deduplicated document IDs", async () => {
  using f = intelligenceFixture();
  const catalog = await verifiedLessonCatalog(f.host, f.hindsight);
  expect(catalog.ok && catalog.lessons).toHaveLength(2);
  if (!catalog.ok) throw Error("missing catalog");
  const id = catalog.lessons[0]!.documentId;
  const raw = f.recall([id, "neo-lesson-" + "0".repeat(64), id]);
  expect(await runIntelligenceTrial(f.host, f.hindsight, raw)).toEqual({
    ok:true, source:"fixture", documentIds:[id], rejected:1,
  });
  const todo = f.ledger.todoById(catalog.lessons[0]!.todoId)!;
  f.ledger.updateTodo(todo.id, { passes: {} });
  expect(await runIntelligenceTrial(f.host, f.hindsight, raw)).toEqual({
    ok:true, source:"fixture", documentIds:[], rejected:3,
  });
});

test("trials deny default off, tampered scope, revocation, stale checkout and oversized input", async () => {
  using f = intelligenceFixture();
  expect(await runIntelligenceTrial({ ...f.host, enabled:false }, f.serena, f.serenaResult)).toEqual({ok:false,reason:"unavailable"});
  expect(await runIntelligenceTrial(f.host, { ...f.serena, requestId: "different" }, f.serenaResult)).toEqual({ok:false,reason:"unavailable"});
  expect(await runIntelligenceTrial(f.host, f.serena, "x".repeat(70_000))).toEqual({ok:false,reason:"unavailable"});
  let reads = 0;
  expect(await runIntelligenceTrial({ ...f.host, admitted:() => ++reads === 1 }, f.serena, f.serenaResult)).toEqual({ok:false,reason:"unavailable"});
  f.write("moved.ts", "export const test = true;\n");
  f.commit();
  expect(await runIntelligenceTrial(f.host, f.serena, f.serenaResult)).toEqual({ok:false,reason:"unavailable"});
});

test("operator import accepts a pinned offline capture and emits only the imported projection", async () => {
  using f = intelligenceFixture();
  const approval = f.host.workRoot + "/approved.json";
  const capture = f.host.workRoot + "/captured.json";
  await Bun.write(approval, JSON.stringify(f.serena));
  await Bun.write(capture, f.serenaResult);
  const child = Bun.spawn([process.execPath, "--no-env-file", "tools/intelligence/index.ts", "--enable", "import",
    f.host.workRoot, f.host.folder, f.snapshot, approval, capture], { stdout:"pipe", stderr:"pipe" });
  const result = await new Response(child.stdout).json();
  expect(await child.exited).toBe(0);
  expect(result).toEqual({ ok:true, source:"imported", locations:f.locations, rejected:1 });
});

test("Hindsight drops replay orders and denies another bank despite an otherwise verified proof", async () => {
  using f = intelligenceFixture();
  const catalog = await verifiedLessonCatalog(f.host, f.hindsight);
  if (!catalog.ok) throw Error("missing catalog");
  const lesson = catalog.lessons[0]!;
  const wrongBank = {...f.hindsight, bank:"neo-dev-0000000000000000"};
  expect(await runIntelligenceTrial(f.host, wrongBank, f.recall([lesson.documentId], wrongBank))).toEqual({ok:false,reason:"unavailable"});
  const todo = f.ledger.todoById(lesson.todoId)!;
  const order = f.ledger.orderById(todo.orderId!)!;
  const { REPLAY_CHAT } = await import("../src/engine/chats");
  f.ledger.recordOrder({...order, chatId:REPLAY_CHAT});
  expect(await runIntelligenceTrial(f.host,f.hindsight,f.recall([lesson.documentId]))).toEqual({ok:true,source:"fixture",documentIds:[],rejected:1});
});
