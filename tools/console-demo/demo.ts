// A local console with seeded needs-you items, for mobile UI checks and the mobile e2e test (ADR-0071): the
// real web app over an in-memory ledger and a fake worker — nothing runs, nothing reaches Telegram or the
// subscription. It binds 127.0.0.1 only; its login URL is signed with a throwaway bot token.
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createWebApp, type WebAppDeps } from "../../src/frontends/web";
import { loadConfig } from "../../src/config";
import { exactPlanHash, recordPlanReview, reviewHash } from "../../src/engine/plans";
import { openLedger } from "../../src/engine/ledger";
import { openAdminStore } from "../../src/engine/admin";
import { createRegistry } from "../../src/engine/registry";
import { createMeter } from "../../src/engine/budget";
import { createSessionStore } from "../../src/engine/web-session";
import { openTrustStore } from "../../src/engine/trust";
import { createTrace } from "../../src/engine/trace";
import type { RunResult, SessionRun } from "../../src/engine/session-runner";
import { createOperatorBus } from "../../src/engine/operator-bus";
import { createEscalationDesk, type EscalationDesk } from "../../src/engine/escalation";
import { createCardActions, type ActionResult, type CardAction, type CardActions } from "../../src/engine/card-actions";
import { answerLine, translator } from "../../src/engine/card-text";
import { planDepsFrom } from "../../src/engine/plans";
import { attentionDepsFrom } from "../../src/engine/attention-actions";
import { DEFAULT_TOOL_CONTROL_CFG } from "../../src/engine/tool-control";
import { WEB_CHAT } from "../../src/engine/chats";
import { demoUsage } from "./demo-usage";
import { seedSolo } from "./solo";
import EN from "../../src/frontends/web/locales/en/console.json";

type DemoIds = { hidden: string; options: string; card: string; planId: number; todos: { running: number; moved: number; quick: number } };

export interface ConsoleDemo<Ids = DemoIds> {
  /** The one-time login URL (it sets the session cookie, then redirects to the console). */
  loginUrl: string;
  port: number;
  ledger: ReturnType<typeof openLedger>;
  ids: Ids;
  workerStarts(): number;
  /** The engine's escalation desk and the one action path, the same objects both surfaces use. */
  desk: EscalationDesk;
  cards: CardActions;
  /** The fake Telegram surface: the escalation cards it posted and the closing line it would put on each (the edits). */
  telegram: { posted: Array<{ id: string; reason: string; project?: string }>; edits: Array<{ subject: string; line: string }> };
  /** A waiting approval, as a governor escalation raises it: `id` is its decision, `verdict` settles when it is answered. */
  escalate(reason: string, project?: string): Promise<{ id: string; verdict: Promise<"allow" | "deny"> }>;
  /** A press on the Telegram card: the same `apply` the bot calls, with the Telegram surface as the actor. */
  answerOnTelegram(action: CardAction): Promise<ActionResult>;
  stop(): Promise<void>;
}

/** Start the demo console on `port` (0 = any free port). */
export function startConsoleDemo(port = 0, opts: DemoOptions = {}): ConsoleDemo {
  return startDemo(port, seedCards, undefined, opts);
}

/** Optional header facts for a demo console: the running build and what the last git check found
 *  (ADR-0056), so the build label and its "latest" status can be seen and tested. */
export interface DemoOptions {
  /** Synthetic worker replies to put in the bounded feed before the browser connects. */
  activity?: readonly { text: string; project: string }[];
  build?: WebAppDeps["build"];
  buildCheck?: WebAppDeps["buildCheck"];
  deployGap?: WebAppDeps["deployGap"];
}

/** Ten synthetic projects on the normal console. No account, daemon or worker required. */
export function startSoloDemo(port = 0, lang: "en" | "ar" = "en") {
  return startDemo(port, (ledger, work, now) => seedSolo(ledger, work, now, lang), lang);
}

function seedCards(ledger: ConsoleDemo["ledger"], work: string, now: number): DemoIds {
  const project = join(work, "neo");
  mkdirSync(join(project, "docs", "superpowers", "plans"), { recursive: true });
  const planPath = "docs/superpowers/plans/2026-10-30-browser-memory.md";
  writeFileSync(
    join(project, planPath),
    [
      "# Plan: cut the memory each worker uses for browser tools",
      "",
      "**Goal:** one shared browser per host instead of one per worker.",
      "",
      "## Tasks",
      "",
      "1. Measure the memory of each browser MCP process (`ps -o rss`).",
      "2. Route every worker to the shared browser (ADR-0032).",
      "3. Cap it with `--max-old-space-size` and a cgroup limit.",
      "",
      "| Step | Before | After |",
      "| --- | ---: | ---: |",
      "| one worker | 450 MB | 0 MB |",
      "| ten workers | 4.5 GB | 600 MB |",
      "",
      "```bash",
      "bun tools/browser/install.ts",
      "```",
      "",
      "<script>alert('raw html is shown as text')</script>",
      "",
      "## Appendix: measurements",
      "",
      ...Array.from({ length: 60 }, (_, i) => `- worker ${i + 1}: 450 MB resident, 1 browser`),
    ].join("\n"),
  );

  // The live case: a decision the operator hid, and its "open 24h" reminder.
  const hidden = ledger.openDecision({ kind: "decision", question: "Should I write a plan to cut the memory each Neo worker uses for browser tools?", folder: project, project: "neo", orderId: crypto.randomUUID() }, now - 26 * 3_600_000);
  ledger.setPin(`dec:${hidden}`, "unpinned", now - 25 * 3_600_000);
  ledger.insertAttention(
    { project: "neo", folder: project, source: "engine", kind: "decision_stale", key: hidden, title: `decision open 1d: Should I write a plan to cut the memory each Neo worker uses for browser tools?`, severity: "high", facts: { decision: hidden.slice(0, 8), question: "Should I write a plan to cut the memory each Neo worker uses for browser tools?", since: now - 26 * 3_600_000 } },
    now - 2 * 3_600_000,
  );
  // A decision with options, and a plan waiting for approval.
  const options = ledger.openDecision({ kind: "decision", question: "Which payment provider should eticket use for refunds?", options: ["Qi Card", "ZainCash", "Both"], folder: project, project: "eticket-v3", orderId: crypto.randomUUID() }, now - 3_600_000);
  const card = ledger.openDecision({ kind: "decision", question: `Plan waiting for your approval: ${planPath} — Cut browser memory`, folder: project, project: "neo" }, now - 600_000);
  const content = readFileSync(join(project, planPath), "utf8");
  const plan = ledger.upsertPlan({ project: "neo", folder: project, path: planPath, title: "Cut browser memory",
    sha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "neo",
    stepsTotal: 3, stepsDone: 0, status: "sent", gate: "approval", version: 1, decisionId: card });
  recordPlanReview(ledger, plan, content);

  // ADR-0072: one project's queue with each size — a running standard todo, a quick order the guard moved to
  // big (back at the head of the queue), and a queued quick fix the operator sized.
  const eticket = join(work, "eticket-v3");
  mkdirSync(eticket, { recursive: true });
  const todo = (summary: string, size: "quick" | "standard" | "big", sizeBy: "operator" | "company" | "engine", at: number) =>
    ledger.addTodo({ project: "eticket-v3", folder: eticket, brief: `${summary}.`, summary, workClass: "interactive", createdBy: "operator", size, sizeBy }, at);
  const running = todo("Add a status filter to bookings", "standard", "company", now - 20 * 60_000);
  ledger.updateTodo(running.id, { status: "running", startedAt: now - 3 * 60_000 });
  const moved = todo("Fix the refund total on the booking page", "quick", "company", now - 15 * 60_000);
  ledger.updateTodo(moved.id, {
    size: "big",
    sizeUp: { from: "quick", to: "big", rule: "money", path: "ui/agency-ui/src/components/booking/PaymentMethodPicker.tsx", at: now - 10 * 60_000 },
  });
  const quick = todo("Fix the Arabic filter label", "quick", "operator", now - 5 * 60_000);

  return { hidden, options, card, planId: plan.id, todos: { running: running.id, moved: moved.id, quick: quick.id } };
}

function startDemo<Ids>(port: number, seed: (ledger: ConsoleDemo["ledger"], work: string, now: number) => Ids, lang?: "en" | "ar", opts: DemoOptions = {}): ConsoleDemo<Ids> {
  const token = `0:${randomBytes(16).toString("hex")}`; // throwaway: it signs only this demo's login
  const work = mkdtempSync(join(tmpdir(), "neo-console-demo-"));
  const configDir = mkdtempSync(join(tmpdir(), "neo-console-demo-cfg-"));
  if (lang) writeFileSync(join(configDir, "config.json"), JSON.stringify({ solo: { enabled: true } }));
  const cfg = { ...loadConfig(configDir), telegramToken: token, workRoot: work, ...(lang ? { consoleLang: lang, companyFolder: join(work, "P01") } : {}), mdFiles: { roots: [work], maxBytes: 2 * 1024 * 1024, viewMaxBytes: 256 * 1024 } };
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const trace = createTrace({ ledger, registry });
  const now = Date.now();

  const ids = seed(ledger, work, now);
  let starts = 0;
  const never = new Promise<RunResult>(() => {});
  const start = (): SessionRun => {
    starts++;
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done: never };
  };
  const admin = openAdminStore(":memory:");
  const engine = { cfg, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"), start, trace };

  // The desk, the action path and a fake Telegram surface on the operator bus (ADR-0102). Telegram here posts nothing:
  // it records the cards it was asked to post and the closing line (answerLine, Telegram style) of every answer.
  const bus = createOperatorBus();
  const telegram: ConsoleDemo["telegram"] = { posted: [], edits: [] };
  const tEn = translator(EN);
  let messageId = 100;
  const desk = createEscalationDesk({
    ledger,
    post: async (c) => {
      telegram.posted.push(c);
      return { chatId: -1001, messageId: ++messageId };
    },
    consoleLive: () => true,
    announce: (change) => bus.mirror("engine", { kind: "card", change }),
  });
  bus.register({
    id: "telegram",
    deliver: (line) => {
      if (line.kind === "card" && line.change.answer) telegram.edits.push({ subject: line.change.subject, line: answerLine(line.change.answer, tEn, { now: Date.now(), style: "telegram" }) });
    },
  });
  const cards = createCardActions({
    ledger, registry, desk, bus, trace,
    answers: { worker: cfg.providers.ownWork },
    plans: () => planDepsFrom({ ledger, registry, trace }, cfg.plans),
    attention: () => attentionDepsFrom({ ledger, registry, trace, cfg }),
    tools: () => ({ registry, ledger, cfg: cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG }),
  });
  const app = createWebApp({
    engine,
    serviceDirectory: join(configDir, "connections"), trialSummary: "",
    // Both demos own temporary projects. Falling back to process.cwd()
    // exposes the checkout as a project and loses the seeded row outside neo/.
    neoFolder: join(work, lang ? "P01" : "neo"),
    ...(lang ? demoUsage(ledger, now) : {}),
    desk,
    cards,
    bus,
    botToken: token,
    botUsername: "neo_demo_bot",
    ...(opts.build ? { build: opts.build } : {}),
    ...(opts.buildCheck ? { buildCheck: opts.buildCheck } : {}),
    ...(opts.deployGap ? { deployGap: opts.deployGap } : {}),
    sessions: createSessionStore({ secret: randomBytes(32).toString("hex"), ttlSec: 3600 }),
    admin,
  });

  for (const line of opts.activity ?? []) bus.mirror("telegram", { kind: "reply", ...line });

  // The production shell links to remote fonts. No demo page should contact a third party.
  const server = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, async fetch(req) {
    const res = await app.fetch(req);
    if (!res.headers.get("content-type")?.startsWith("text/html")) return res;
    // The font stylesheet is activated after load. Strip deferred URLs as well as preconnects.
    return new HTMLRewriter()
      .on('link[href^="https:"]', { element(el) { el.remove(); } })
      .on('link[data-href^="https:"]', { element(el) { el.remove(); } })
      .transform(res);
  } });

  // A Telegram-login URL signed with the throwaway token (the console's real login path).
  const data: Record<string, string> = { id: "555", auth_date: String(Math.floor(Date.now() / 1000)) };
  const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
  data.hash = createHmac("sha256", createHash("sha256").update(token).digest()).update(dcs).digest("hex");
  return {
    loginUrl: `http://127.0.0.1:${server.port}/auth/telegram?${new URLSearchParams(data)}`,
    port: server.port!,
    ledger,
    desk,
    cards,
    telegram,
    escalate: async (reason, project = "neo") => {
      const verdict = desk.ask({ chatId: WEB_CHAT, reason, project, folder: project ? join(work, project) : undefined });
      const id = desk.pending().find((p) => p.reason === reason)!.id;
      await Promise.resolve(); // the desk posts its Telegram card in the next tick
      return { id, verdict };
    },
    answerOnTelegram: (action) => cards.apply(action, { surface: "telegram", operatorId: 555, chatId: -1001 }),
    ids,
    workerStarts: () => starts,
    async stop() {
      await server.stop(true);
      for (const dir of [configDir, work]) rmSync(dir, { recursive: true, force: true });
    },
  };
}
