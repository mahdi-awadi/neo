// ADR-0067: what the task history takes out of a text — commit shas, the id tokens of a query, the engine
// blocks Neo wraps around a brief (checked against the REAL builders, so a text change in a builder breaks
// this test, not the index), the continuation wrapper, and boilerplate paragraphs.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findIdTokens, findShas, hashText, paragraphHashes, removeBoilerplate, stripEngineBlocks, unwrapContinuation,
} from "../src/engine/history/extract";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { lanePreamble } from "../src/engine/lanes";
import { teamLeadPreamble } from "../src/engine/agent-teams";
import { continuationBrief, handoffPreamble } from "../src/engine/context-policy";
import { normalize } from "../src/engine/history/normalize";
import { recoverySection, verbatimSection, verificationSection } from "../src/engine/brief-sections";

/** What the retired memory snapshot builder put in front of a brief (ADR-0100). Old briefs in the ledger may still
 *  hold it, so the history keeps stripping it; the builder is gone, so this is a fixed sample of its output. */
const memorySnapshot = (fact: string, user?: string): string =>
  "[MEMORY — authoritative ground truth. Facts here override guesses. Written by you in past\n" +
  "sessions; update via the memory tool (writes apply next session, never this one).]\n" +
  `§ ${fact}` + (user ? `\n[USER]\n§ ${user}` : "") + "\n[END MEMORY]";

const TASK = "Fix the seat release: when a booking is cancelled the bus seats are not freed.\n\nSee todo #884.";

test("engine blocks: the real recovery builder is stripped beside verbatim and verification", () => {
  const recovery = recoverySection({ timedOut: true })!;
  expect(stripEngineBlocks(`${TASK}\n\n${recovery}`)).toBe(TASK);
  const verification = verificationSection({ mode: "observe", workKind: "investigate", frozen: { kind: "none", why: "no_checks", detail: "none" }, required: [], run: "abcd1234", acceptance: [], locales: [] });
  expect(stripEngineBlocks(`${TASK}\n\n${verbatimSection("operator words", 100)}\n\n${recovery}\n\n${verification}`)).toBe(TASK);
  expect(stripEngineBlocks(TASK)).toBe(TASK);
});

test("shas: a short and a full sha are found", () => {
  expect(findShas("built on dev 479236d, merged as 0123456789abcdef0123456789abcdef01234567.")).toEqual([
    "479236d", "0123456789abcdef0123456789abcdef01234567",
  ]);
  expect(findShas("see https://github.com/x/y/commit/9c419a1 and 9C419A1")).toEqual(["9c419a1"]);
  expect(findShas("479236d and 479236d again")).toEqual(["479236d"]);
});

test("shas: UUID parts, colors, long hex runs, all-digit and all-letter tokens are not shas", () => {
  expect(findShas("order 550e8400-e29b-41d4-a716-446655440000")).toEqual([]);
  expect(findShas("color #ffffff and #ab12cd34ef")).toEqual([]);
  expect(findShas(`hash ${"ab12".repeat(11)}`)).toEqual([]); // 44 hex
  expect(findShas("count 1234567 and word deadbeef and facade0")).toEqual(["facade0"]);
  expect(findShas("branch fix-ab12cd3 and ab12cd3_x")).toEqual([]);
});

test("query ids: todos, plans, notes, decisions, refs, UUIDs, message refs and PNR-like codes", () => {
  const kinds = (q: string) => findIdTokens(q).map((t) => [t.kind, t.value]);
  expect(kinds("#884")).toEqual([["todo", "884"]]);
  expect(kinds("todo 884 and Todo #12")).toEqual([["todo", "884"], ["todo", "12"]]);
  expect(kinds("plan 12")).toEqual([["plan", "12"]]);
  expect(kinds("note 470")).toEqual([["note", "470"]]);
  expect(kinds("#ab12cd34")).toEqual([["decision", "ab12cd34"]]);
  expect(kinds("order 550E8400-e29b-41d4-a716-446655440000")).toEqual([["order", "550e8400-e29b-41d4-a716-446655440000"]]);
  expect(kinds("thread m4f2")).toEqual([["thread", "m4f2"]]);
  expect(kinds("PNR AB12CD please")).toEqual([["pnr", "AB12CD"]]);
  expect(kinds("todo:884 dec:ab12cd34 mem:3")).toEqual([["ref", "todo:884"], ["ref", "dec:ab12cd34"], ["ref", "mem:3"]]);
  expect(kinds("dev 479236d")).toEqual([["sha", "479236d"]]);
});

test("query ids: plain words are not ids", () => {
  expect(findIdTokens("bus seats not freeing up")).toEqual([]);
  expect(findIdTokens("meeting about README and HANDOFF")).toEqual([]);
  expect(findIdTokens("المقاعد لا تتحرر")).toEqual([]);
});

test("query ids carry their span, so the caller can tell an id-only query", () => {
  const q = "todo 884 #ab12cd34";
  const toks = findIdTokens(q);
  expect(toks.map((t) => q.slice(t.start, t.end))).toEqual(["todo 884", "#ab12cd34"]);
});

test("engine blocks: the dispatch preamble from the real builder is removed", () => {
  expect(stripEngineBlocks(briefWithProjectDocs(TASK))).toBe(TASK);
  expect(stripEngineBlocks(briefWithProjectDocs(""))).toBe("");
});

test("engine blocks: the quick and standard preambles from the real builder are removed (ADR-0072)", () => {
  for (const size of ["quick", "standard"] as const) {
    expect(stripEngineBlocks(briefForSize(size, TASK))).toBe(TASK);
    expect(stripEngineBlocks(briefForSize(size, ""))).toBe("");
  }
});

test("engine blocks: both codebase-memory lines from the real builder are removed", () => {
  expect(stripEngineBlocks(`${codebaseMemoryLine({ project: "x" })}\n\n${TASK}`)).toBe(TASK);
  expect(stripEngineBlocks(`${codebaseMemoryLine({})}\n\n${TASK}`)).toBe(TASK);
});

test("engine blocks: the lane preamble of each kind and the team-lead preamble are removed", () => {
  for (const kind of ["read-only", "ops", "test", "code"] as const) {
    const wt = kind === "code" ? { path: "/home/neo-wt-x", branch: "side/1", base: "dev" } : undefined;
    expect(stripEngineBlocks(`${lanePreamble(kind, "eticket", wt)}\n\n${TASK}`)).toBe(TASK);
  }
  expect(stripEngineBlocks(teamLeadPreamble(TASK))).toBe(TASK);
  expect(stripEngineBlocks(teamLeadPreamble(""))).toBe("");
});

test("engine blocks: a memory snapshot and a handoff note are removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-hist-extract-"));
  const snap = memorySnapshot("Runs Bun on Linux", "Prefers short answers");
  expect(snap).toContain("Runs Bun on Linux");
  expect(stripEngineBlocks(snap + TASK)).toBe(TASK);

  const ledger = { pendingHandoff: () => ({ id: 1, reason: "above-sweet-spot", occupancy: 0.5 }), recordContextEvent: () => 2 } as never;
  const pre = handoffPreamble(dir, ledger, { handoffNoteMaxChars: 20_000 }, 1)!;
  expect(stripEngineBlocks(`${pre.text}\n\n${TASK}`)).toBe(TASK);
  writeFileSync(join(dir, "HANDOFF.md"), "the project's own");
  const own = handoffPreamble(dir, ledger, { handoffNoteMaxChars: 20_000 }, 1)!;
  expect(own.text).toContain("its own HANDOFF.md");
  expect(stripEngineBlocks(`${own.text}\n\n${TASK}`)).toBe(TASK);
});

test("engine blocks: a fully composed order task strips to the operator's brief", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-hist-extract-"));
  const snap = memorySnapshot("Fact");
  const ledger = { pendingHandoff: () => ({ id: 1, occupancy: 0.5 }), recordContextEvent: () => 2 } as never;
  const pre = handoffPreamble(dir, ledger, { handoffNoteMaxChars: 20_000 }, 1)!;
  let task = briefWithProjectDocs(teamLeadPreamble(`${lanePreamble("test", "neo")}\n\n${TASK}`));
  task = snap + task;
  task = `${pre.text}\n\n${task}`;
  task = `${codebaseMemoryLine({ project: "home-neo" })}\n\n${task}`;
  expect(stripEngineBlocks(task)).toBe(TASK);
});

test("extract.ts does not import dispatch.ts (the recognizers are text rules, the builders are only in tests)", () => {
  const src = readFileSync(join(import.meta.dir, "../src/engine/history/extract.ts"), "utf8");
  expect(src).not.toMatch(/from\s+["'][^"']*\/dispatch["']/);
});

test("the continuation wrapper unwraps to the original brief, however often it was continued", () => {
  expect(unwrapContinuation(continuationBrief(TASK))).toBe(TASK);
  expect(unwrapContinuation(continuationBrief(continuationBrief(TASK)))).toBe(TASK);
  expect(unwrapContinuation(`${continuationBrief(TASK)}\n\nCarried: the operator's answer.`)).toBe(`${TASK}\n\nCarried: the operator's answer.`);
  expect(unwrapContinuation(continuationBrief())).toBe("");
  expect(unwrapContinuation(TASK)).toBe(TASK);
  // Inside a dispatch preamble: strip the blocks first, then unwrap.
  expect(unwrapContinuation(stripEngineBlocks(briefWithProjectDocs(continuationBrief(TASK))))).toBe(TASK);
});

test("paragraph hashes use the normalized text; boilerplate removal drops the given paragraphs", () => {
  const a = "Read the RULES first.\n\nالمقاعدُ لا تتحرر\n\n  \n\nKeep this one.";
  const b = "read the rules first.\n\nالمقاعد لا تتحرر";
  const ha = paragraphHashes(a);
  expect(ha.length).toBe(3);
  expect(paragraphHashes(b)).toEqual(ha.slice(0, 2));
  expect(ha[0]).toBe(hashText(normalize("Read the RULES first.")));
  expect(paragraphHashes("x\n\nx")).toEqual([hashText("x")]); // distinct per text

  const boiler = new Set([ha[0]!]);
  expect(removeBoilerplate(a, boiler)).toBe("المقاعدُ لا تتحرر\n\nKeep this one.");
  expect(removeBoilerplate(a, new Set())).toBe(a); // nothing to drop: the text is unchanged
});

test("hashText is a stable sha-256 hex", () => {
  expect(hashText("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(hashText("abc")).not.toBe(hashText("abd"));
});

test("engine blocks: the verification and verbatim sections strip to the brief (T11)", async () => {
  const { verbatimSection, verificationSection } = await import("../src/engine/brief-sections");
  const sections = `${verbatimSection("do it", 100)}\n\n${verificationSection({
    mode: "observe", workKind: "bug", frozen: { kind: "none", why: "no_checks", detail: "" }, required: [], run: "abcd1234", acceptance: [], locales: [],
  })}`;
  expect(stripEngineBlocks(`${briefWithProjectDocs(TASK)}\n\n${sections}`)).toBe(TASK);
});

test("ids (W7 K.4): ADR numbers, incident and cause refs, and full repo refs", () => {
  const kinds = (q: string) => findIdTokens(q).map((t) => [t.kind, t.value]);
  expect(kinds("ADR 67")).toEqual([["adr", "0067"]]);
  expect(kinds("adr-0067")).toEqual([["adr", "0067"]]);
  expect(kinds("see Adr12345 now")).toEqual([["adr", "12345"]]);
  expect(kinds("incident #12")).toEqual([["ref", "inc:12"]]); // never todo 12
  expect(kinds("Incident 7")).toEqual([["ref", "inc:7"]]);
  expect(kinds("inc:12 cause:3")).toEqual([["ref", "inc:12"], ["ref", "cause:3"]]);
  expect(kinds("INC:12")).toEqual([["ref", "inc:12"]]);
  expect(kinds("commit:neo/0123456789abcdef0123456789abcdef01234567.")).toEqual([["ref", "commit:neo/0123456789abcdef0123456789abcdef01234567"]]);
  expect(kinds("(adr:neo/docs/adr/0067-x.md),")).toEqual([["ref", "adr:neo/docs/adr/0067-x.md"]]);
  expect(kinds("term:neo/CONTEXT.md#Run-Commit;")).toEqual([["ref", "term:neo/CONTEXT.md#Run-Commit"]]);
  expect(kinds("memory:neo/feedback_x.md]")).toEqual([["ref", "memory:neo/feedback_x.md"]]);
  expect(kinds("Neo-Todo: 1189")).toEqual([["todo", "1189"]]);
  expect(kinds("adr: nothing")).toEqual([]);
});

test("engine blocks: the trailers section strips to the brief (T.5), tested against the real builder", async () => {
  const { trailersSection, trailerSetFor } = await import("../src/engine/trailers");
  const set = trailerSetFor({ threadId: 5, todoId: 1189, orderId: "abcdef0123456789", planId: undefined });
  for (const mode of ["ask", "require"] as const) {
    expect(stripEngineBlocks(`${briefWithProjectDocs(TASK)}\n\n${trailersSection(set, mode)}`)).toBe(TASK);
  }
});

test("engine blocks: the change-set leg section strips to the brief (W6 T22), also when cut at maxChars", async () => {
  const { legSection } = await import("../src/engine/brief-sections");
  const input = {
    id: 7, title: "Rename order.total", kind: "breaking" as const, provider: "shop-api", seq: 2, steps: 3, role: "consumer" as const,
    envs: ["dev", "prod"], before: [{ project: "shop-api", role: "expand" as const, live: [{ env: "dev", sha: "0123456789abcdef" }] }],
    handoffPath: ".neo/handoff/cs-7.md",
  };
  for (const maxChars of [4000, 120]) {
    expect(stripEngineBlocks(`${briefWithProjectDocs(TASK)}\n\n${legSection({ ...input, maxChars })}`)).toBe(TASK);
  }
});
