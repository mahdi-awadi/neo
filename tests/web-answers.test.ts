// ADR-0127 S7: the console's pinned-answers endpoint and the answerTo flag on the web mirror.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { createWebApp } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { createEscalationDesk } from "../src/engine/escalation";
import { createAnswerPins } from "../src/engine/answer-pins";
import { replyLineIds } from "../src/engine/web-channel";
import { consoleHeaders, csrfOf } from "./helpers/console-headers";

const BOT = "123456:ANS";
const ADMIN = 555;

function rig() {
  const ledger = openLedger(":memory:");
  const sessions = createSessionStore({ secret: "ans-secret", ttlSec: 100000 });
  const admin = openAdminStore(":memory:");
  const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} });
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: BOT, answers: { pin: true, pinMax: 2 } };
  const app = createWebApp({
    engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: BOT, botUsername: "neo_bot", sessions, admin, now: () => 1000, desk,
  });
  const login = async (): Promise<string> => {
    const data: Record<string, string> = { id: String(ADMIN), auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(BOT).digest()).update(dcs).digest("hex");
    return (await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`))).headers.get("set-cookie")!.split(";")[0]!;
  };
  const get = async (path: string): Promise<Response> => {
    const cookie = await login();
    return app.fetch(new Request(`http://neo.test${path}`, { headers: consoleHeaders(cookie, csrfOf(sessions, cookie)) }));
  };
  /** Record a question, its answer, and claim it in the seam (as the pipeline does). */
  const answered = (text: string, at: number, project?: string): number => {
    const asked = ledger.insertMessage({ chatId: 1, role: "user", content: "q " + text, at, surface: "web" });
    const pins = createAnswerPins({ ledger, cfg: () => cfg.answers, now: () => at });
    pins.claim(asked);
    const answer = ledger.insertMessage({ chatId: 1, role: "assistant", content: text, at: at + 1, surface: "web", kind: "answer", threadId: asked, ...(project ? { project } : {}) });
    pins.recorded(asked, answer);
    return answer;
  };
  return { app, get, answered };
}

describe("GET /api/answers", () => {
  test("no session is 401", async () => {
    const r = rig();
    expect((await r.app.fetch(new Request("http://neo.test/api/answers"))).status).toBe(401);
  });

  test("returns the pinned answers newest first as { id, text, at, project }", async () => {
    const r = rig();
    const a = r.answered("first answer", 100, "eticket");
    const b = r.answered("second answer", 200);
    const res = await r.get("/api/answers");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: b, text: "second answer", at: 201 },
      { id: a, text: "first answer", at: 101, project: "eticket" },
    ]);
  });

  test("an empty seam is an empty list", async () => {
    const r = rig();
    expect(await (await r.get("/api/answers")).json()).toEqual([]);
  });
});

describe("replyLineIds", () => {
  test("carries answerTo with the msg and thread ids", () => {
    expect(replyLineIds({ msgId: 7, cause: { threadId: 3 } as never, answerTo: 5 })).toEqual({ msgId: 7, threadId: 3, answerTo: 5 });
  });
  test("leaves out what is unknown", () => {
    expect(replyLineIds({ msgId: 7 })).toEqual({ msgId: 7 });
    expect(replyLineIds(undefined)).toEqual({});
  });
});
