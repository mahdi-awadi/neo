// Web operator console: a second frontend (alongside Telegram) for the operator to talk to
// the engine. Auth is Telegram Login Widget -> trust-on-first-use admin -> signed session
// cookie; messages drive the same source:"neo" SDK pipeline via the web-channel adapter, and
// worker output streams back over SSE. createWebApp() is a pure Request->Response handler
// (unit-tested); startWeb() is the Bun.serve bind (e2e).
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { bearerOk } from "../engine/bearer";
import { handleTrigger, type TriggerDeps } from "../engine/triggers";
import { resolveProject } from "../engine/project-folder";
import type { BuildCheck, RunningBuild } from "../engine/producers/restart";
import type { EfficiencyWiring } from "../engine/efficiency-boot";
import type { PrWiring } from "../engine/attention-actions";
import { inboxStamp, parseCardAction, type Outcome } from "../engine/card-actions";
import { resultText, translator } from "../engine/card-text";
import EN from "./web/locales/en/console.json";
import { SHARE_PATH } from "./web/sw-rules";
import { saveInteractiveReserve } from "../engine/interactive-reserve";
import type { DeployRow, Ledger } from "../engine/ledger";
import type { CardAction as DeployCardAction, DeployRunner } from "../engine/deploy-runner";
import { cardView } from "../engine/deploy-card";
import { changesetRoute, type ChangesetsWeb } from "./web-changesets";
import { RUNNER_ACTION } from "../engine/deploy-taps";
import type { DeployFrontendDeps } from "../engine/deploy-boot";
import { ENVIRONMENTS, type Environment } from "../engine/deploy-types";
import type { AdminStore } from "../engine/admin";
import type { SessionStore } from "../engine/web-session";
import type { UsageMeter } from "../engine/usage";
import type { createDashboardJournal } from "../engine/dashboard-journal";
import type { createWorkspaceJournal } from "../engine/workspace-journal";
import { listRepos } from "../engine/dashboard";
import { verifyTelegramLogin } from "../engine/telegram-auth";
import { createWebChannel, type EngineDeps, type WebChannel, type WebEvent } from "../engine/web-channel";
import { applyMemoryForget, type CommandDeps } from "../engine/commands";
import type { MemoryViewDeps } from "../engine/memory-dir";
import { isNoteName, listMemoryNotes, nodeNoteFs } from "../engine/memory-dir";
import { memoryPanelView } from "../engine/project-view";
import { autoMemoryCfgOf } from "../engine/learn-cfg";
import { requestMemoryTidy } from "../engine/producers/engine";
import { customerLauncher, runCompanyBrief } from "../engine/ingress";
import { createCardInbox } from "../engine/card-inbox";
import { DEFAULT_GOVERNOR_CFG } from "../engine/governor";
import type { Inbox } from "../engine/inbox";
import { createSupportRoutes, supportJson, supportRefusal } from "../engine/support-actions";
import type { SupportAccess } from "../engine/support-access";
import { readGatewaySupportIngress, SupportError } from "../engine/support-intake";
import type { SupportProofDeps } from "../engine/support-proof";
import type { OperatorBus } from "../engine/operator-bus";
import { faults } from "../engine/fault";
import { DEFAULT_WEB_FEED_WINDOW } from "../config";
import { readMdFilesCfg, resolveMdFile } from "../engine/md-file";
import { exactPlanHash } from "../engine/plans";
import { planPreviewDigest } from "../engine/needs-you-detail";
import { mdToHtml, snippetHtml } from "../engine/format";
import { HISTORY_DEFAULTS } from "../engine/history/defaults";
import { checkQuery, PROJECT_MAX, rawFromParams } from "../engine/history/operator";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createConsoleI18n, isLang, LANGS, RESOURCES, type Lang } from "./web/i18n";
import { BRAND, ICONS, iconType } from "./web/brand";
import type { ThreadFilter, ThreadOrigin, ThreadState } from "../engine/ledger";
import { THREAD_ORIGINS as ORIGIN_LIST } from "../engine/thread-origins";
import { WEB_CHAT } from "../engine/chats";
import { createCompanion } from "../engine/companion";
import { plannerRequest, PLANNER_PRIVATE_HEADERS, type Planner } from "../engine/planner";
import { plannerContext } from "../engine/planner-scope";
import type { PlannerFacts } from "../engine/planner-types";
import { workspaceOperations } from "../engine/workspace-operations";
import { workspaceSources, workspaceView } from "../engine/workspace";
import { portfolioScope } from "../engine/workspace-portfolio";
import { workspacePortfolioRequest } from "../engine/workspace-portfolio-request";
import { monitorVerification } from "../engine/incident-monitor-intake";
import { workspaceWizardRequest } from "../engine/workspace-wizard-request";
import { goalTriggers, loadWorkspaceSettings } from "../engine/workspace-goals";
import { readServiceSummary, type ObserveGitHubReport, type ServiceSummary } from "../engine/service-evidence";
import { registryCfgOf } from "../engine/deploy-cfg";
import { isDeployKeyPath } from "../engine/deploy-boot";
import { acceptedCatalogsOf, createProjectRegistry } from "../engine/project-registry";

const COOKIE = "neo_session";
/** Over https the cookie is `__Host-` prefixed: the browser then refuses one set by a sibling or parent domain. */
const HOST_COOKIE = `__Host-${COOKIE}`;
/** No page of the console may be framed: a sibling subdomain would otherwise click Allow/Deny for the operator. */
const FRAME_DENY = { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" } as const;
const isHttps = (req: Request): boolean => new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
/** The HTTP status of an action result: the outcome says what happened, the status says it for a client that reads only that. */
const CARD_STATUS: Record<Outcome, 200 | 400 | 404 | 409 | 503> = { applied: 200, already: 409, busy: 409, changed: 409, refused: 409, gone: 404, invalid: 400, unavailable: 503 };
/** The English words of a result, for the replies the change-set routes give (the console draws its own from the catalogue). */
const EN_TEXT = translator(EN);

export interface WebAppDeps {
  /** Separate opt-ins. Neither feature grants a general console session. */
  workspaceEnabled?: boolean;
  planner?: Planner;
  plannerDashboard?: (input: {
    ledger: EngineDeps["ledger"];
    sources: ReturnType<typeof workspaceSources>;
    workRoot: EngineDeps["cfg"]["workRoot"];
    now: number;
    facts: PlannerFacts;
  }) => unknown;
  workspaceConnections?: boolean;
  trialSummary?: string;
  companionEnabled?: boolean;
  companionReadOnly?: boolean;
  serviceDirectory?: string;
  workspaceConfig?: string;
  /** The daemon's one escalation desk (ADR-0102); absent → the channel keeps its own, for the console only. */
  desk?: import("../engine/escalation").EscalationDesk;
  /** The daemon's one action path (ADR-0102); absent → the channel keeps its own. */
  cards?: import("../engine/card-actions").CardActions;
  engine: EngineDeps; // cfg, ledger, registry, meter, start? — shared with Telegram
  usage?: UsageMeter; // measured subscription usage (for /usage)
  readSpend?: ReturnType<typeof createDashboardJournal>["read"];
  readWorkspace?: ReturnType<typeof createWorkspaceJournal>["read"];
  botToken: string;
  botUsername: string; // for the Login Widget (resolved via getMe at startup)
  sessions: SessionStore;
  admin: AdminStore;
  /** Epoch SECONDS clock (auth_date freshness + session expiry). Defaults to wall clock. */
  now?: () => number;
  /** Shared secret for machine-to-machine POST /agent/ingress + /inbox. Required to enable them. */
  ingressSecret?: string;
  /** The secret for POST /inbox (`inboxSecretOf`): its own when set, else `ingressSecret`. */
  inboxSecret?: string;
  /** Customer message inbox (plain data — no AI). The gateway POSTs inbound mail here. */
  inbox?: Inbox;
  supportAccess?: SupportAccess;
  supportRecovery?: SupportProofDeps["recovery"];
  /** Gateway /send URL — Neo calls it to email an approved reply (Neo holds no Cloudflare creds). */
  gatewaySendUrl?: string;
  /** Graceful reload trigger (daemon-injected drain-then-exit) — enables /reload on the web too. */
  requestReload?: () => void;
  requestReloadWhenIdle?: () => string[];
  /** The toolchain updater (for /updates, ADR-0009). */
  updates?: CommandDeps["updates"];
  /** The restart-gated list for /gated (spec §8.4). */
  gated?: CommandDeps["gated"];
  /** Finished work that does not run (ADR-0054): /list and the console header. */
  deployGap?: CommandDeps["deployGap"];
  buildCheck?: () => BuildCheck | undefined;
  /** The running build, fixed at boot: the build label under the logo (ADR-0056). */
  build?: RunningBuild;
  /** Operator-channel broadcast bus — mirror this surface to/from Telegram (see operator-bus.ts). */
  bus?: OperatorBus;
  /** Neo's own repo (the project dashboard's Neo card). Absent → the daemon's working folder. */
  neoFolder?: string;
  /** The PR wiring (ADR-0097): the dependency card's handler, the link sync and the engine-decision seam. */
  pr?: PrWiring;
  /** The W4 spend book, replay runner and first-journal time for the usage view and `/replay` (ADR-0090). */
  efficiency?: EfficiencyWiring;
  /** The auto-memory views (W7 §11.3): the project page's Memory panel and its Tidy / Remove endpoints. Absent →
   *  no panel, and both endpoints answer 503. The same seam `/memory` reads. */
  memory?: MemoryViewDeps;
  /** The deploy cards (W5 §10.1): the runner's `answer` and `status`, and the host acknowledge. Absent → the routes answer 503. */
  deploy?: { runner: Pick<DeployRunner, "answer" | "status">; hosts?: { acknowledge(name: string, by: string): string } };
  /** The W5 command, rules, audit, attention and target seams, shared with Telegram (the daemon builds one bag). */
  deployFront?: DeployFrontendDeps;
  /** The W6 change-set views (spec §10.3): the runner's `status` and `cancel`, the accepted graph and the compat checker.
   *  Absent → the change-set routes answer 503. */
  changesets?: ChangesetsWeb;
}

export interface WebApp {
  fetch(req: Request): Promise<Response>;
}

/** Only display rows can be filled in later. Decisions, files and all state changes stay on the stream. */
function canDefer(e: WebEvent): boolean {
  return e.type === "message" || e.type === "echo" || e.type === "notice";
}

function feedFrame(e: WebEvent, id: number): string {
  return `id: ${id}\ndata: ${JSON.stringify(e)}\n\n`;
}

export function createWebApp(deps: WebAppDeps): WebApp {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const supportStore = deps.inbox?.support;
  const support = supportStore ? createSupportRoutes({
    store: supportStore, grants: deps.supportAccess, ledger: deps.engine.ledger, registry: deps.engine.registry,
    workRoot: deps.engine.cfg.workRoot, now: deps.now ? () => now() * 1000 : Date.now,
    owner: id => deps.admin.isAdmin(id), recovery: deps.supportRecovery,
  }) : undefined;
  // The inbox half of the card path (ADR-0102): the daemon's cards already hold it; a bare app builds its own over the same store.
  const cardInbox = !deps.cards && deps.inbox
    ? createCardInbox({
        inbox: deps.inbox,
        briefDeps: () => ({
          cfg: deps.engine.cfg, ledger: deps.engine.ledger, registry: deps.engine.registry,
          meter: deps.engine.meter, trust: deps.engine.trust, usage: deps.usage, trace: deps.engine.trace,
          reply: (_c, text, project) => channel.notify(text, project),
          askApproval: async () => "deny",
        }),
        ...(deps.gatewaySendUrl && deps.ingressSecret ? { gateway: { url: deps.gatewaySendUrl, secret: deps.ingressSecret } } : {}),
        patience: deps.engine.cfg.governor ?? DEFAULT_GOVERNOR_CFG,
        say: (text) => channel.notify(text),
        operatorChat: () => deps.engine.cfg.decisionsChatId ?? deps.admin.adminId(),
      })
    : undefined;
  const channel: WebChannel = createWebChannel({ ...(cardInbox ? { cardInbox } : {}), ...(deps.desk ? { desk: deps.desk } : {}), ...(deps.cards ? { cards: deps.cards } : {}), engine: deps.engine, chatId: WEB_CHAT, usage: deps.usage, requestReload: deps.requestReload, requestReloadWhenIdle: deps.requestReloadWhenIdle, bus: deps.bus, updates: deps.updates, gated: deps.gated, deployGap: deps.deployGap, ...(deps.buildCheck ? { buildCheck: deps.buildCheck } : {}), ...(deps.build ? { build: deps.build } : {}), neoFolder: deps.neoFolder, ...(deps.pr ? { pr: deps.pr } : {}), ...(deps.memory ? { memory: deps.memory } : {}), ...(deps.efficiency ? { efficiency: deps.efficiency } : {}), ...(deps.deployFront ? { deployFront: deps.deployFront } : {}) });

  const workspace = deps.workspaceEnabled ?? process.env.NEO_WORKSPACE === "1";
  const devices = deps.companionEnabled ?? process.env.NEO_COMPANION === "1";
  const settings = loadWorkspaceSettings(deps.workspaceConfig ?? process.env.NEO_WORKSPACE_CONFIG);
  const registry = workspace || devices ? createProjectRegistry(registryCfgOf(deps.engine.cfg), {
    workRoot: deps.engine.cfg.workRoot, isSecretPath: isDeployKeyPath, catalogs: () => acceptedCatalogsOf(deps.engine.ledger),
  }) : undefined;
  const workspaceInputs = (list = channel.projects("workspace")) => ({
    ledger: deps.engine.ledger, registry: registry!, list, now: now() * 1000, sessions: deps.engine.registry,
    workRoot: deps.engine.cfg.workRoot,
  });
  const view = (environment: Environment = "dev", includeServices = false, list?: ReturnType<typeof channel.projects>) =>
    deps.engine.ledger.transaction(() => workspaceView({
    ...workspaceInputs(list), companion: devices, includePortfolio: includeServices, workRoot: deps.engine.cfg.workRoot,
    composeFolders: includeServices ? new Set(listRepos(deps.engine.cfg.workRoot)) : undefined,
    ...settings,
    ...(includeServices ? { services: (project: string, visible: (fact: ServiceSummary) => boolean, observeGitHub?: ObserveGitHubReport, checkout?: string) => readServiceSummary(deps.neoFolder ?? process.cwd(), project, now() * 1000, deps.serviceDirectory,
      visible, checkout, observeGitHub, deps.engine.ledger) } : {}),
  }, environment));
  const companion = devices ? createCompanion({
    ledger: deps.engine.ledger, cards: channel.cards, admin: deps.admin, sessions: deps.sessions,
    now: () => now() * 1000, projects: () => {
      // Bind a grant to the checkout that produced this exact snapshot. Keep paths off the wire.
      const list = channel.projects("workspace");
      const folders = new Map(list.rows.map(r => [r.name, r.folder]));
      return view("dev", false, list).projects.map(p => ({ ...p, folder: folders.get(p.name) ?? "" }));
    },
    readOnly: () => deps.companionReadOnly ?? process.env.NEO_COMPANION_READ_ONLY === "1",
  }) : undefined;

  // Customer todos start only with the customer launcher (ADR-0093). Telegram sets it when it runs; an engine
  // without Telegram gets the console's own, with lines going to the console. Never replaces another's.
  deps.engine.todo?.setCustomerLauncher(
    () => customerLauncher({ ...deps.engine, askApproval: async () => "deny", reply: () => {} }, deps.engine.cfg, (_c, text, project) => channel.notify(text, project)),
    { ifUnset: true },
  );

  // Outside triggers (ADR-0118): config read live; a todo goes to the trigger's own project as background work, under a
  // fresh `dispatcher` thread. A loop must pass background admission.
  const triggerDeps: TriggerDeps = {
    cfg: () => deps.engine.cfg.triggers,
    env: (name) => process.env[name],
    store: deps.engine.ledger,
    fileTodo: async (project, brief, title, ciTask) => {
      const todo = deps.engine.todo, launcher = todo?.launcher();
      if (!todo || !launcher) return { ok: false, text: "not queued: the todo queue is not ready" };
      const folder = launcher.deps.workRoot ? resolveProject(project, launcher.deps.workRoot) : undefined;
      if (!folder) return { ok: false, text: `not queued: no project ${project}` };
      const cause = deps.engine.trace?.root({ origin: "dispatcher", title, project });
      let accepted: number | undefined;
      try {
        await todo.submit({ project, brief, workClass: "background", ...(ciTask ? { ciTask, workKind: ciTask.workKind } : {}), ...(cause ? { cause } : {}),
          onMainAccepted: (id) => { accepted = id; } }, launcher.deps, launcher.replyChat);
      } catch (error) {
        // The operator notification can fail after queueing. Redelivery must not
        // duplicate a persisted task just because its acknowledgement was lost.
        faults.report("web.trigger.submit", error, { project });
      }
      return accepted === undefined ? { ok: false, text: "queue did not accept the todo" }
        : { ok: true, text: `accepted todo #${accepted}`, todoId: accepted };
    },
    startLoop: (name) => channel.triggerLoop(name),
    record: (kind, data) => deps.engine.ledger.recordEvent(kind, { data }),
  };
  const triggersFor = goalTriggers(triggerDeps, deps.engine.ledger, settings.goals, (project) => {
    const launcher = deps.engine.todo?.launcher();
    if (!launcher?.deps.workRoot || launcher.deps.verify?.modeFor(project) !== "enforce") return;
    return resolveProject(project, launcher.deps.workRoot);
  });

  /** The session token: every cookie of the name is tried, so a planted one (a bad `%` value, a well-formed fake sorted
   *  first) cannot lock the operator out. The first that verifies wins; none = undefined. */
  function sessionToken(req: Request): string | undefined {
    for (const part of (req.headers.get("cookie") ?? "").split(";")) {
      const eq = part.indexOf("=");
      const name = part.slice(0, eq).trim();
      if (eq < 0 || (name !== COOKIE && name !== HOST_COOKIE)) continue;
      let token: string;
      try { token = decodeURIComponent(part.slice(eq + 1).trim()); } catch { continue; }
      if (deps.sessions.verify(token, now()) !== undefined) return token;
    }
    return undefined;
  }
  function sessionUser(req: Request): number | undefined {
    const token = sessionToken(req);
    return token === undefined ? undefined : deps.sessions.verify(token, now());
  }

  /** The admin behind the session, else a refusal. A session is only issued to the claimed admin; checked again here. */
  function adminOf(req: Request): number | undefined {
    const uid = sessionUser(req);
    return uid !== undefined && deps.admin.isAdmin(uid) ? uid : undefined;
  }

  async function deployRoute(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const bad = (status: number, error: string): Response => Response.json({ ok: false, error }, { status, ...NO_STORE });
    const uid = adminOf(req);
    if (uid === undefined) return new Response("forbidden", { status: 403 });
    const dep = deps.deploy;
    if (!dep) return bad(503, "deploys are not enabled");
    const ledger = deps.engine.ledger;
    if (req.method === "GET" && path === "/api/deploys") {
      const project = url.searchParams.get("project") ?? "";
      const env = url.searchParams.get("env") ?? undefined;
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(project)) return bad(400, "project required");
      if (env !== undefined && !(ENVIRONMENTS as readonly string[]).includes(env)) return bad(400, "bad env");
      const status = dep.runner.status(project, env as Environment | undefined);
      const cards = status.targets.flatMap((t) => [t.open, t.active].flatMap((x) => (x ? [ledger.deployById(x.id)] : [])))
        .flatMap((r) => (r ? [deployView(r)] : []));
      return Response.json({ ok: true, ...status, cards }, NO_STORE);
    }
    if (req.method === "GET" && path.startsWith("/api/deploys/")) {
      const raw = path.slice("/api/deploys/".length);
      const id = /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : undefined;
      const row = id === undefined ? undefined : ledger.deployById(id);
      return row ? Response.json({ ok: true, ...deployView(row) }, NO_STORE) : bad(404, "no such deploy");
    }
    if (req.method === "POST" && path === "/api/deploy/answer") {
      const body = (await req.json().catch(() => ({}))) as { id?: unknown; action?: unknown; hash?: unknown };
      if (typeof body.id !== "number" || !Number.isSafeInteger(body.id) || typeof body.action !== "string" || typeof body.hash !== "string") return bad(400, "id, action and hash required");
      // The console's buttons carry the card's action names (rollback, keep, retry); the runner's names pass too.
      const action = (Object.hasOwn(RUNNER_ACTION, body.action) ? RUNNER_ACTION[body.action as keyof typeof RUNNER_ACTION] : body.action) as DeployCardAction;
      if (!WEB_DEPLOY_ACTIONS.includes(action)) return bad(400, "unknown action");
      const row = ledger.deployById(body.id);
      if (!row) return bad(404, "no such deploy");
      // The console holds the whole hash; a short or wrong one is a card that is out of date.
      if (body.hash !== row.manifestHash) return bad(409, "This card is out of date. Reload the deploy.");
      const out = await dep.runner.answer(row.id, { action, hash: body.hash, by: String(uid), surface: "web", ref: `web:${uid}` });
      return Response.json(out, { status: out.ok ? 200 : 409, ...NO_STORE });
    }
    if (req.method === "GET" && path === "/api/hosts") {
      return Response.json({
        ok: true,
        hosts: ledger.hostRows().map((h) => ({
          name: h.name, env: h.env, reachable: h.reachable ?? null, frozen: h.frozen, ...(h.frozenReason ? { frozenReason: h.frozenReason } : {}),
          ...(h.shimVersion ? { shimVersion: h.shimVersion } : {}), ...(h.diskFreeMb !== undefined ? { diskFreeMb: h.diskFreeMb } : {}),
          ...(h.lastOkAt !== undefined ? { lastOkAt: h.lastOkAt } : {}),
        })),
      }, NO_STORE);
    }
    if (req.method === "POST" && path === "/api/hosts/acknowledge") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown };
      if (typeof body.name !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(body.name) || !ledger.hostRow(body.name)) return bad(400, "a known host name is required");
      if (!dep.hosts) return bad(503, "host acknowledge is not enabled");
      return Response.json({ ok: true, text: dep.hosts.acknowledge(body.name, `web:${uid}`) }, NO_STORE);
    }
    return bad(404, "not found");
  }

  const deployView = (r: DeployRow) => ({ id: r.id, project: r.project, env: r.env, state: r.state, hash: r.manifestHash, card: cardView(r, Date.now(), r.state === "needs_operator" ? { armed: true } : undefined) });

  /** A refused state change: one event with the path, the reason and Sec-Fetch-Site. Never the token or the body. */
  function refuse(req: Request, path: string, status: number, reason: string): Response {
    deps.engine.ledger.recordEvent("web_action_refused", { data: { path: path.slice(0, 200), reason, site: req.headers.get("sec-fetch-site") ?? "", method: req.method } });
    // The words are for a tab on an older bundle, which shows `text` as it is (the session moved on, ADR-0102).
    const text = reason === "csrf" ? createConsoleI18n(pageLang(req, deps.engine.cfg.consoleLang ?? "en")).t("card.session.changed") : undefined;
    return Response.json({ ok: false, error: reason, ...(text ? { text } : {}) }, { status, headers: { "cache-control": "no-store" } });
  }

  // The web request is a unit of work (ADR-0010): a throw in any route is reported and answered with
  // a 500 — it never reaches Bun.serve's error page or the process.
  async function fetch(req: Request): Promise<Response> {
    try {
      return await route(req);
    } catch (e) {
      faults.report("web.request", e, { method: req.method, path: new URL(req.url).pathname });
      return Response.json({ ok: false, error: "internal error" }, { status: 500, headers: { "cache-control": "no-store" } });
    }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // A missing service worker must never turn an OS share into an authenticated upload.
    if (req.method === "POST" && path === SHARE_PATH) {
      return new Response(null, { status: 303, headers: { location: "/?share=unsupported", ...NO_STORE.headers } });
    }

    // --- Telegram Login Widget redirect (data-auth-url) ---
    if (req.method === "GET" && path === "/auth/telegram") {
      const data: Record<string, string> = {};
      url.searchParams.forEach((v, k) => (data[k] = v));
      const res = verifyTelegramLogin(data, deps.botToken, { now: now() });
      if (!res.ok || res.userId === undefined) return new Response("auth failed", { status: 403 });
      if (!deps.admin.claimAdmin(res.userId)) return new Response("not the operator", { status: 403 });
      const token = deps.sessions.issue(res.userId, now());
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": `${isHttps(req) ? HOST_COOKIE : COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`,
        },
      });
    }

    if (req.method === "GET" && path === "/") {
      const uid = sessionUser(req);
      const lang = pageLang(req, deps.engine.cfg.consoleLang ?? "en");
      // The console loads its bundle by content version (ADR-0023); a failed build still serves the page.
      const html = uid === undefined
        ? loginPage(deps.botUsername, lang, url.searchParams.get("share"))
        : await signedInPage({ workspace, support: !!support && deps.admin.isAdmin(uid), feedWindow: deps.engine.cfg.webFeedWindow, lang, csrf: deps.sessions.csrf(sessionToken(req)!) });
      // never cache: the login page embeds the bot username, and a stale copy (e.g. an old
      // bot handle behind Cloudflare/browser cache) silently breaks Telegram login.
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store, must-revalidate", ...FRAME_DENY },
      });
    }

    // --- the installable app shell (ADR-0022): public, static, not personal ---
    if (req.method === "GET" && path === "/manifest.webmanifest") {
      return new Response(JSON.stringify(manifest(pageLang(req, deps.engine.cfg.consoleLang ?? "en"))), {
        headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "no-cache" },
      });
    }
    if (req.method === "GET" && path === "/sw.js") {
      return new Response(await consoleSwJs(), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    }
    if (req.method === "GET" && path === "/offline.html") {
      return new Response(offlinePage(pageLang(req, deps.engine.cfg.consoleLang ?? "en")), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", ...FRAME_DENY },
      });
    }
    if (req.method === "GET" && path.startsWith("/icons/")) {
      // Only the listed files: the name is looked up, never joined into a path from the request.
      const icon = ICONS.find((i) => i.file === path.slice("/icons/".length));
      if (!icon) return new Response("not found", { status: 404 });
      return new Response(Bun.file(join(WEB_DIR, "icons", icon.file)), {
        headers: { "content-type": iconType(icon.file), "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" },
      });
    }

    // --- machine-to-machine: POST /agent/ingress (bearer auth, no session cookie) ---
    if (req.method === "POST" && path === "/agent/ingress") {
      const auth = req.headers.get("authorization") ?? "";
      if (!bearerOk(auth, deps.ingressSecret)) {
        return new Response("unauthorized", { status: 401 });
      }
      const body = (await req.json().catch(() => ({}))) as { brief?: unknown };
      if (typeof body.brief !== "string" || !body.brief.trim()) {
        return Response.json({ ok: false, result: "missing brief" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const result = await runCompanyBrief(body.brief.trim(), {
        cfg: deps.engine.cfg, ledger: deps.engine.ledger, registry: deps.engine.registry,
        meter: deps.engine.meter, trust: deps.engine.trust, usage: deps.usage, trace: deps.engine.trace,
        reply: (_c, text, project) => channel.notify(text, project),
        askApproval: async () => "deny",
        todo: deps.engine.todo, // a customer dispatch the project cannot take now waits in the queue (ADR-0093)
        // A reload drain and an API cooldown hold customer work like any other (ADR-0093).
        lifecycle: deps.engine.lifecycle,
        cooldown: deps.engine.cooldown,
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    }

    // --- machine-to-machine: POST /inbox — the gateway parks a customer message here. PLAIN DATA,
    //     no AI: it is just stored and shown in the dashboard for the operator to review. ---
    if (req.method === "POST" && path === "/inbox") {
      const auth = req.headers.get("authorization") ?? "";
      if (!bearerOk(auth, deps.inboxSecret ?? deps.ingressSecret)) {
        return new Response("unauthorized", { status: 401 });
      }
      if (supportStore && deps.inbox) {
        try {
          const message = await readGatewaySupportIngress(req);
          if (message.channel === "voice") {
            const item = deps.inbox.record(message);
            return supportJson({ ok: true, id: item.id });
          }
          const receipt = supportStore.ingest("gateway", message);
          return supportJson({ ok: receipt.status !== "conflict", id: receipt.requestId, caseId: receipt.caseId, status: receipt.status },
            receipt.status === "conflict" ? 409 : 200);
        } catch (error) {
          return supportRefusal(error);
        }
      }
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown> | null;
      if (!deps.inbox || typeof b?.from !== "string" || !b.from.trim()) {
        return supportJson({ ok: false }, 400);
      }
      try {
        const item = deps.inbox.record({
          channel: typeof b.channel === "string" ? b.channel : "email",
          from: b.from,
          fromName: typeof b.fromName === "string" ? b.fromName : "",
          to: typeof b.to === "string" ? b.to : "",
          subject: typeof b.subject === "string" ? b.subject : "",
          text: typeof b.text === "string" ? b.text : "",
          html: typeof b.html === "string" ? b.html : "",
          messageId: typeof b.messageId === "string" ? b.messageId : "",
        });
        return supportJson({ ok: true, id: item.id });
      } catch (error) {
        if (error instanceof SupportError) return supportRefusal(error);
        throw error;
      }
    }

    // --- machine-to-machine: POST /hooks/<name> (plan v2 T.1, ADR-0118). Each trigger authenticates itself (GitHub
    //     HMAC or a hashed bearer token); off, unknown or wrong method = one 404. The payload is data only. ---
    if (path.startsWith("/hooks/")) {
      const name = path.slice("/hooks/".length);
      return handleTrigger(req, name, triggersFor(name));
    }

    if (path.startsWith("/support/staff/")) return support?.staff(req) ?? new Response(null, { status: 404 });

    if (path.startsWith("/companion/")) return companion?.device(req) ?? new Response(null, { status: 404 });

    // --- everything below requires a valid session of the admin, and a state change must prove it came from the
    //     console itself (ADR-0102, spec §7). The checks have no switch. ---
    const token = sessionToken(req);
    const uid0 = token === undefined ? undefined : deps.sessions.verify(token, now());
    const plannerRoute = workspace && path === "/api/workspace/planner";
    if (token === undefined || uid0 === undefined) return new Response("unauthorized", {
      status: 401, headers: plannerRoute ? PLANNER_PRIVATE_HEADERS : undefined,
    });
    if (!deps.admin.isAdmin(uid0)) return refuse(req, path, 403, "not_admin");
    if (req.method !== "GET" && req.method !== "HEAD") {
      // The session cookie is SameSite=Lax, which a sibling subdomain on this public host still gets (ADR-0071).
      const site = req.headers.get("sec-fetch-site");
      if (site !== null && site !== "same-origin") return refuse(req, path, 403, "cross_site");
      if (!deps.sessions.csrfOk(token, req.headers.get("x-neo-csrf"))) return refuse(req, path, 403, "csrf");
      if (req.method !== "DELETE") {
        const type = (req.headers.get("content-type") ?? "").toLowerCase();
        const want = path === "/upload" ? "multipart/form-data" : "application/json";
        if (!type.startsWith(want) || (type.length > want.length && !/^\s*;/.test(type.slice(want.length)))) return refuse(req, path, 415, "content_type");
      }
    }

    if (path.startsWith("/api/support/")) {
      return support?.admin(req, uid0, () => deps.sessions.verify(token, now()) === uid0 && deps.admin.isAdmin(uid0))
        ?? new Response(null, { status: 404 });
    }

    if (plannerRoute) {
      if (!deps.planner) return new Response(null, { status: 404, headers: PLANNER_PRIVATE_HEADERS });
      const { ledger, cfg: { workRoot } } = deps.engine;
      const dashboard = deps.plannerDashboard;
      let sources: ReturnType<typeof workspaceSources>;
      let at: number;
      return plannerRequest(req, deps.planner, () => deps.admin.isAdmin(uid0) && deps.sessions.verify(token, now()) === uid0, {
        https: isHttps(req),
        context: () => {
          const inputs = workspaceInputs();
          at = inputs.now;
          sources = workspaceSources({ ...inputs, includePortfolio: true });
          return plannerContext(sources, workRoot, at);
        },
        dashboard: dashboard && (facts => dashboard({ ledger, sources, workRoot, now: at, facts })),
      });
    }
    if (workspace && path === "/api/workspace/wizard") {
      return workspaceWizardRequest(req, {
        ledger: deps.engine.ledger, registry: registry!, workRoot: deps.engine.cfg.workRoot,
        catalogPath: deps.engine.cfg.catalog?.file,
        now: () => now() * 1000, sources: () => workspaceSources({ ...workspaceInputs(), includePortfolio: true }),
        access: () => deps.sessions.verify(token, now()) !== uid0 ? 401 : deps.admin.isAdmin(uid0) ? 200 : 403,
        reservedProject: name => Object.hasOwn(deps.engine.cfg.projects ?? {}, name),
        incidentVerification: project => monitorVerification(deps.engine.verify, project),
      });
    }
    if (workspace && path === "/api/workspace/portfolio") {
      return workspacePortfolioRequest(req, {
        ledger: deps.engine.ledger, todo: deps.engine.todo, now: () => now() * 1000,
        project: name => {
          const row = workspaceSources({ ...workspaceInputs(), includePortfolio: true }).selected.find(({ p }) => p.name === name);
          return row && portfolioScope(row.p.name, row.p.folder);
        },
        access: () => deps.sessions.verify(token, now()) !== uid0 ? 401 : deps.admin.isAdmin(uid0) ? 200 : 403,
      });
    }
    if (workspace && path === "/api/workspace/operations") {
      return workspaceOperations(req, {
        enabled: deps.workspaceConnections ?? process.env.NEO_WORKSPACE_CONNECTIONS === "1",
        directory: deps.serviceDirectory, trial: deps.trialSummary ?? process.env.NEO_TRIAL_SUMMARY,
        ledger: deps.engine.ledger, now: () => Date.now(), solo: deps.engine.cfg.solo,
        hasProject: name => view().projects.filter(p => p.name === name).length === 1,
        authorized: () => deps.admin.isAdmin(uid0) && deps.sessions.verify(token, now()) === uid0,
      });
    }
    if (path.startsWith("/api/companion/")) return companion?.admin(req, uid0, token) ?? new Response(null, { status: 404 });
    if (workspace && req.method === "GET") {
      if (path === "/api/workspace") {
        const site = req.headers.get("sec-fetch-site");
        if (site && site !== "same-origin" && site !== "none") return refuse(req, path, 403, "cross_site");
        const env = url.searchParams.get("environment") ?? "dev";
        if (!ENVIRONMENTS.includes(env as Environment)) return new Response(null, { status: 400, ...NO_STORE });
        const environment = env as Environment;
        if (!deps.readWorkspace) {
          const snapshot = view(environment, true);
          if (deps.planner) snapshot.plannerEnabled = true;
          return Response.json(snapshot, NO_STORE);
        }
        // A slow read may outlive this session. Keep the final gate on
        // the command thread. Never retry a failed reader inline.
        const snapshot = await deps.readWorkspace(environment).catch(() => undefined);
        if (deps.sessions.verify(token, now()) !== uid0) return new Response(null, {status:401, ...NO_STORE});
        if (!deps.admin.isAdmin(uid0)) return refuse(req, path, 403, "not_admin");
        if (!snapshot || snapshot.environment !== environment) return new Response(null, {status:503, ...NO_STORE});
        return Response.json(deps.planner ? {...snapshot,plannerEnabled:true} : snapshot, NO_STORE);
      }
      if (path === "/workspace" || path === "/workspace/app.js" || path === "/workspace/style.css") {
        const lang = pageLang(req, deps.engine.cfg.consoleLang ?? "en");
        return workspacePage(req, path, lang, deps.sessions.csrf(token));
      }
    }
    if (req.method === "GET" && path === "/console.css" && CONSOLE_STYLE) {
      return staticAsset(req, CONSOLE_STYLE.css, assetPolicy(url, CONSOLE_STYLE.version), "text/css");
    }
    if (req.method === "GET" && path === CODE_PATH) {
      const js = await bundle("code-highlighter.ts");
      return staticAsset(req, js, assetPolicy(url, await codeVersion()));
    }
    if (req.method === "GET" && path === "/app.js") {
      // Only the current versioned URL may be kept, and only by the browser (`private`: never a CDN,
      // the bundle is behind the session). A CDN rewrote plain `no-cache` to hours (ADR-0023).
      const { current, fallback } = await consoleScripts();
      const script = current.find(s => s.version === url.searchParams.get("v"));
      return staticAsset(req, script?.js ?? fallback, assetPolicy(url, script?.version));
    }

    // Inbox list for the dashboard (operator-only).
    if (req.method === "GET" && path === "/api/inbox") {
      return Response.json({ items: (deps.inbox?.list(deps.engine.cfg.inboxListDefault) ?? []).map((i) => ({ ...i, stamp: inboxStamp(i), ...(i.channel === "email" && deps.engine.cfg.geminiEmailModel ? { geminiEmail: true } : {}) })) }, { headers: { "cache-control": "no-store" } });
    }

    // Console history (ADR-0017): paged JSON from the ledger, never a replay of the live feed.
    if (req.method === "GET" && path === "/api/threads") {
      const p = url.searchParams;
      const f: ThreadFilter = {
        ...(p.get("project") ? { project: p.get("project")! } : {}),
        ...(THREAD_STATES.has(p.get("state") ?? "") ? { state: p.get("state") as ThreadState } : {}),
        ...(THREAD_ORIGINS.has(p.get("origin") ?? "") ? { origin: p.get("origin") as ThreadOrigin } : {}),
        ...(intParam(p, "since") !== undefined ? { since: intParam(p, "since") } : {}),
        ...(p.get("q") ? { q: p.get("q")! } : {}),
      };
      return Response.json(channel.threads(f, { before: p.get("before") ?? undefined, limit: intParam(p, "limit") ?? PAGE_DEFAULT }), NO_STORE);
    }
    if (req.method === "GET" && path === "/api/thread-projects") {
      const st = url.searchParams.get("state") ?? "";
      return Response.json({ rows: channel.threadProjects(THREAD_STATES.has(st) ? (st as ThreadState) : undefined) }, NO_STORE);
    }
    if (req.method === "GET" && /^\/api\/threads\/\d+$/.test(path)) {
      const view = channel.thread(Number(path.slice("/api/threads/".length)), { before: intParam(url.searchParams, "before"), limit: intParam(url.searchParams, "limit") ?? PAGE_DEFAULT });
      return view ? Response.json(view, NO_STORE) : Response.json({ ok: false, error: "no such thread" }, { status: 404, ...NO_STORE });
    }
    if (req.method === "GET" && path === "/api/search") {
      const p = url.searchParams;
      const r = channel.search(p.get("q") ?? "", { ...(p.get("project") ? { project: p.get("project")! } : {}), before: intParam(p, "before"), limit: intParam(p, "limit") ?? PAGE_DEFAULT });
      return Response.json(r, NO_STORE);
    }

    // The project dashboard (P6, spec §9): the list (bounded, PAGE_MAX) and one project's view.
    if (req.method === "GET" && path === "/api/projects") {
      return Response.json(channel.projects(), NO_STORE);
    }
    if (req.method === "GET" && path.startsWith("/api/projects/")) {
      const name = decodeURIComponent(path.slice("/api/projects/".length));
      const view = name && !name.includes("/") ? await channel.project(name) : undefined;
      const memory = view && deps.memory ? memoryPanelView(name, deps.memory, autoMemoryCfgOf(deps.engine.cfg)) : undefined;
      return view ? Response.json(memory ? { ...view, memory } : view, NO_STORE) : Response.json({ ok: false, error: "no such project" }, { status: 404, ...NO_STORE });
    }

    // The Memory panel's two actions (W7 §11.3). Session-gated above; every field is checked before any read.
    if (req.method === "POST" && (path === "/api/memory/tidy" || path === "/api/memory/forget")) return memoryRoute(req, path);

    // ADR-0065: the "Pinned — needs you" strip, a pin, and a todo's detail.
    if (req.method === "GET" && path === "/api/needs-you") {
      return Response.json({ items: channel.needsYou() }, NO_STORE);
    }
    if (req.method === "GET" && path === "/api/answers") return Response.json(channel.answers(), NO_STORE);
    if (req.method === "POST" && path === "/api/pin") {
      const body = (await req.json().catch(() => ({}))) as { ref?: unknown; state?: unknown };
      const state = body.state === "pinned" || body.state === "unpinned" || body.state === null ? body.state : undefined;
      if (typeof body.ref !== "string" || state === undefined) {
        return Response.json({ ok: false, error: "ref + state (pinned|unpinned|null) required" }, { status: 400, ...NO_STORE });
      }
      return Response.json(channel.pin(body.ref, state), NO_STORE);
    }
    // ADR-0071: what a pin's Open shows, and the console's decision answer.
    if (req.method === "GET" && path === "/api/item") {
      const ref = url.searchParams.get("ref") ?? "";
      if (!/^(?:(?:att|todo|dec):[A-Za-z0-9_-]{1,64}|plan:[1-9]\d{0,15})$/.test(ref)) return Response.json({ ok: false, error: "bad ref" }, { status: 400, ...NO_STORE });
      const d = channel.item(ref);
      return d ? Response.json(d, NO_STORE) : Response.json({ ok: false, error: "no such item" }, { status: 404, ...NO_STORE });
    }
    // The one route for every card button (ADR-0102): the body is a `CardAction`, the engine's `apply` holds every rule,
    // and the answer is its `ActionResult`. The session, the admin and the CSRF token were checked above.
    if (req.method === "POST" && path === "/api/card-action") {
      const parsed = parseCardAction(await req.json().catch(() => undefined));
      if (deps.sessions.verify(token, now()) !== uid0) return new Response(null, { status: 401, ...NO_STORE });
      if (!deps.admin.isAdmin(uid0)) return refuse(req, path, 403, "not_admin");
      if ("error" in parsed) return Response.json({ ok: false, outcome: "invalid", code: "invalid", error: parsed.error }, { status: 400, ...NO_STORE });
      const r = await channel.cards.apply(parsed, { surface: "web", operatorId: uid0, chatId: WEB_CHAT });
      return Response.json(r, { status: CARD_STATUS[r.outcome], ...NO_STORE });
    }
    // --- Deploys (W5 §10.1): the admin session + CSRF fence above; the same DeployRunner.answer the Telegram tap calls. ---
    if (path === "/api/deploys" || path.startsWith("/api/deploys/") || path === "/api/deploy/answer" || path === "/api/hosts" || path === "/api/hosts/acknowledge") {
      return deployRoute(req, url);
    }
    // --- Change-sets, the catalogue and the compatibility matrix (W6 §10.3): admin session; POSTs passed the CSRF fence above. ---
    if (path === "/api/changesets" || path.startsWith("/api/changesets/") || path === "/api/catalog" || path.startsWith("/api/catalog/") || path === "/api/compat" || path === "/api/compat/check") {
      const uid = adminOf(req);
      if (uid === undefined) return new Response("forbidden", { status: 403 });
      if (!deps.changesets) return Response.json({ ok: false, error: "change-sets are not enabled" }, { status: 503, ...NO_STORE });
      return changesetRoute(req, url, uid, { cs: deps.changesets, ledger: deps.engine.ledger, answerDecision: async (id, input) => {
        const r = await channel.cards.apply({ kind: "decision", id, answer: { picks: input.picks } }, { surface: "web", operatorId: uid, chatId: WEB_CHAT });
        return { ok: r.ok, text: resultText(r, EN_TEXT) };
      }, now: () => Date.now() });
    }
    if (req.method === "GET" && path.startsWith("/api/todo/")) {
      const raw = path.slice("/api/todo/".length);
      const id = /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
      const d = id !== undefined ? channel.todoDetail(id) : undefined;
      return d ? Response.json(d, NO_STORE) : Response.json({ ok: false, error: "no such todo" }, { status: 404, ...NO_STORE });
    }

    // The task history (ADR-0067): search, remember, forget. Every field is checked before the seam is asked;
    // a refused value is a 400 with its reason code, a history that is off or unreadable a 503.
    if (path === "/api/history" || path.startsWith("/api/history/")) return historyRoute(req, url);

    // The thread tree behind a message ref (spec §4.4) — the same tree /trace renders, as JSON.
    if (req.method === "GET" && path.startsWith("/api/trace/")) {
      const trace = deps.engine.trace;
      const id = trace?.parseRef(decodeURIComponent(path.slice("/api/trace/".length)));
      if (!trace || id === undefined || !deps.engine.ledger.messageById(id)) {
        return Response.json({ ok: false, error: "no such message" }, { status: 404, headers: { "cache-control": "no-store" } });
      }
      return Response.json({ ref: trace.ref(id), ...trace.tree(id) }, { headers: { "cache-control": "no-store" } });
    }

    if (req.method === "POST" && path === "/msg") {
      const body = (await req.json().catch(() => ({}))) as { text?: unknown; threadId?: unknown; attachments?: unknown };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      // The composer opened inside a thread names it (spec §4.1 rule 2); anything else starts a new one.
      const threadId = typeof body.threadId === "number" && Number.isSafeInteger(body.threadId) ? body.threadId : undefined;
      // Staged attachment tokens (ADR-0026): the files go with this text as one message.
      const attachments = Array.isArray(body.attachments) ? body.attachments.filter((t): t is string => typeof t === "string") : [];
      if (text || attachments.length) {
        // Refused before anything is sent, so the composer keeps its text and chips (ADR-0026).
        const checked = channel.check(text, { attachments });
        if ("error" in checked) return Response.json({ ok: false, error: checked.error }, { status: 409 });
        // A synchronous reply may reach the stream before the browser gets this receipt.
        const feedId = channel.reserveFeedId();
        faults.contain("web.send", () => channel.send(text, { ...(threadId === undefined ? {} : { threadId }), ...(attachments.length ? { attachments } : {}) }));
        return Response.json({ ok: true }, { headers: { "x-neo-feed-id": String(feedId) } });
      }
      return Response.json({ ok: true });
    }

    // Attaching only stages the file (ADR-0026): saved to an inbox, nothing sent. The composer sends
    // the returned token with its text through /msg, so the worker gets both in one turn.
    if (req.method === "POST" && path === "/upload") {
      const form = await req.formData().catch(() => null);
      const f = form?.get("file");
      if (!(f instanceof File)) return Response.json({ ok: false }, { status: 400 });
      const t = Number(form?.get("threadId"));
      const threadId = Number.isSafeInteger(t) && t > 0 ? t : undefined;
      const staged = channel.stage({ name: f.name || "file", bytes: new Uint8Array(await f.arrayBuffer()) }, threadId === undefined ? undefined : { threadId });
      if ("error" in staged) return Response.json({ ok: false, error: staged.error }, { status: 409 });
      return Response.json({ ok: true, ...staged }, NO_STORE);
    }
    if (req.method === "POST" && path === "/upload/discard") {
      const body = (await req.json().catch(() => ({}))) as { token?: unknown };
      return Response.json({ ok: typeof body.token === "string" && channel.discard(body.token) });
    }

    if (req.method === "GET" && path === "/file") {
      const token = url.searchParams.get("token") ?? "";
      const abs = channel.getFile(token);
      if (!abs) return new Response("not found", { status: 404 });
      const safeName = basename(abs).replace(/[\r\n"]/g, "_");
      return new Response(Bun.file(abs), {
        headers: { "content-disposition": `attachment; filename="${safeName}"`, "cache-control": "no-store" },
      });
    }

    // A Markdown file link (ADR-0046): md-file.ts decides and reads; here only the headers and the audit.
    if (req.method === "GET" && path === "/md-file") {
      const asked = url.searchParams.get("path") ?? "";
      const cfg = deps.engine.cfg.mdFiles ?? readMdFilesCfg(undefined, deps.engine.cfg.workRoot);
      const r = resolveMdFile(asked, cfg);
      // `view=html` (ADR-0071): the same file, through the same checks and audit, rendered by the console's
      // one safe Markdown renderer (ADR-0025) so a plan can be read before it is approved.
      const view = url.searchParams.get("view") === "html";
      // A render is asked only by the console itself (a GET, so the non-GET CSRF check does not cover it),
      // and only up to the render cap: rendering runs on the engine's one thread. Refused as such, not read.
      const site = req.headers.get("sec-fetch-site");
      const viewRefusal: { status: 403 | 413; reason: string } | undefined = !view
        ? undefined
        : site !== null && site !== "same-origin"
          ? { status: 403, reason: "cross-site request refused" }
          : r.ok && r.bytes.byteLength > cfg.viewMaxBytes
            ? { status: 413, reason: "too large to show here — download it" }
            : undefined;
      let fail: { status: number; reason: string } | undefined = !r.ok ? { status: r.status, reason: r.reason } : viewRefusal;
      if (r.ok && viewRefusal?.status !== 403 && (url.searchParams.has("plan") || url.searchParams.has("version"))) {
        const planId = intParam(url.searchParams, "plan");
        const ledger = deps.engine.ledger;
        const plan = planId === undefined ? undefined : ledger.planById(planId);
        const reviewed = plan && planPreviewDigest(ledger, plan);
        // Check the bytes already authorized for this response against the version being shown.
        if (!plan || plan.version !== intParam(url.searchParams, "version") ||
            join(plan.folder, plan.path) !== asked || !reviewed || reviewed !== exactPlanHash(r.bytes)) {
          const lang = pageLang(req, deps.engine.cfg.consoleLang ?? "en");
          fail = { status: 409, reason: createConsoleI18n(lang).t("item.plan.previewChanged") };
        }
      }
      const session = createHash("sha256").update(sessionToken(req) ?? "").digest("hex").slice(0, 12);
      deps.engine.ledger.recordEvent("md_file", {
        data: { path: asked.slice(0, 1024), ...(r.real ? { real: r.real } : {}), status: fail ? fail.status : 200, ...(fail ? { reason: fail.reason } : {}), ...(view ? { view: true } : {}), uid: sessionUser(req), session },
      });
      if (fail || !r.ok) return new Response(fail?.reason ?? "not found", { status: fail?.status ?? 404, headers: {
        "cache-control": "no-store", "x-content-type-options": "nosniff",
        ...(r.ok && fail?.status === 413 ? { "x-neo-md-download": "available" } : {}),
      } });
      if (view) {
        const html = mdToHtml(new TextDecoder().decode(r.bytes), { target: "web" });
        return Response.json({ name: r.name, html }, { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" } });
      }
      return new Response(r.bytes, {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${r.name.replace(/[^\w.-]/g, "_")}"; filename*=UTF-8''${rfc5987(r.name)}`,
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
          "cache-control": "no-store",
        },
      });
    }

    if (req.method === "POST" && path === "/select") {
      const body = (await req.json().catch(() => ({}))) as { id?: unknown };
      if (typeof body.id === "string") channel.selectProject(body.id);
      return Response.json({ ok: true });
    }

    if (req.method === "POST" && path === "/kill") {
      const body = (await req.json().catch(() => ({}))) as { id?: unknown; target?: unknown };
      if (typeof body.id !== "string") return Response.json({ ok: true });
      return Response.json(channel.killProject(body.id, typeof body.target === "string" ? body.target : undefined));
    }

    // --- dashboard API: structured state + form-driven actions (no command typing) ---
    if (req.method === "GET" && path === "/api/state") {
      // MUST be uncacheable: Cloudflare was caching this GET (max-age=14400) and serving the
      // dashboard a stale, empty snapshot — projects never appeared even while live. The client
      // also appends a cache-buster query. (Telegram /list was unaffected — it bypasses the web.)
      const reservePercent = Math.round(deps.engine.cfg.subscriptionInteractiveReservePct * 100);
      const at = Date.now();
      const state = channel.state({ now: at, separateSpend: !!deps.readSpend });
      if (deps.readSpend) {
        try {
          const spend = await deps.readSpend(at, state.usage?.rateLimits ?? []);
          if (spend) state.spend = spend;
        } catch { /* Spend is optional. Never retry a failed journal on the command thread. */ }
      }
      return Response.json({ ...state, reservePercent }, { headers: { "cache-control": "no-store, must-revalidate" } });
    }

    if (req.method === "POST" && path === "/api/usage/reserve") {
      const body = await req.json().catch(() => null) as { percent?: unknown } | null;
      if (!deps.admin.isAdmin(uid0) || deps.sessions.verify(token, now()) !== uid0) return refuse(req, path, 403, "not_admin");
      const result = saveInteractiveReserve(deps.engine.cfg, deps.engine.ledger, body?.percent);
      const status = result === "saved" ? 200 : result === "invalid" ? 400 : 503;
      return Response.json({ ok: result === "saved" }, { status, ...NO_STORE });
    }

    if (req.method === "POST" && path === "/api/sdk") {
      const body = (await req.json().catch(() => ({}))) as { provider?: unknown; sdk?: unknown };
      const provider = typeof body.provider === "string" ? body.provider : typeof body.sdk === "string" ? body.sdk : "";
      return Response.json(channel.setSdk(provider), { headers: { "cache-control": "no-store" } });
    }

    if (req.method === "POST" && path === "/api/open") {
      const body = (await req.json().catch(() => ({}))) as { folder?: unknown; task?: unknown };
      if (typeof body.folder === "string" && typeof body.task === "string" && body.folder.trim() && body.task.trim()) {
        const folder = body.folder.trim();
        const task = body.task.trim();
        faults.contain("web.openProject", () => channel.openProject(folder, task), { folder });
      }
      return Response.json({ ok: true });
    }

    if (req.method === "POST" && path === "/api/loop") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown };
      if (typeof body.name === "string") channel.runLoop(body.name);
      return Response.json({ ok: true });
    }

    if (req.method === "POST" && path === "/api/loop/create") {
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return Response.json(channel.createLoop(body as never));
    }

    if (req.method === "POST" && path === "/api/loop/update") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown };
      if (typeof body.name !== "string") return Response.json({ ok: false, error: "name required" });
      return Response.json(channel.updateLoop(body.name, body as never));
    }

    if (req.method === "POST" && path === "/api/loop/delete") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown };
      if (typeof body.name !== "string") return Response.json({ ok: false, error: "name required" });
      return Response.json(channel.deleteLoop(body.name));
    }

    if (req.method === "POST" && path === "/api/todo") {
      // Queue-tab actions: { action: "cancel"|"up"|"retry"|"clear"|"pause"|"resume", id?, project? } → the shared /todo command.
      const body = (await req.json().catch(() => ({}))) as { action?: unknown; id?: unknown; project?: unknown };
      const action = typeof body.action === "string" && ["cancel", "up", "retry", "clear", "pause", "resume"].includes(body.action) ? body.action : "";
      const arg = typeof body.id === "number" ? String(body.id) : typeof body.project === "string" ? body.project.trim() : "";
      if (!action || !arg) return Response.json({ ok: false, error: "action + id/project required" }, { status: 400 });
      return Response.json(channel.todo(`${action} ${arg}`), { headers: { "cache-control": "no-store" } });
    }

    if (req.method === "POST" && path === "/api/thread/close") {
      // The operator closes a thread (ADR-0038): { id } → the engine's one close action.
      const body = (await req.json().catch(() => ({}))) as { id?: unknown };
      if (typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id <= 0) {
        return Response.json({ ok: false, error: "id (a thread id) required" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      const r = channel.closeThread(body.id);
      if (!r) return Response.json({ ok: false, error: "no such thread" }, { status: 404, headers: { "cache-control": "no-store" } });
      return Response.json(r, { headers: { "cache-control": "no-store" } });
    }

    if (req.method === "POST" && path === "/api/loop/enable") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown; on?: unknown };
      if (typeof body.name === "string") channel.setLoopEnabled(body.name, body.on === true);
      return Response.json({ ok: true });
    }

    if (req.method === "POST" && path === "/api/loop/observe") {
      const body = (await req.json().catch(() => ({}))) as { name?: unknown; on?: unknown };
      if (typeof body.name !== "string" || typeof body.on !== "boolean") {
        return Response.json({ ok: false, error: "name + on (boolean) required" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      return Response.json(channel.setLoopObserve(body.name, body.on), { headers: { "cache-control": "no-store" } });
    }

    if (req.method === "GET" && path === "/api/feed") {
      const before = Number(url.searchParams.get("before"));
      if (!Number.isSafeInteger(before) || before <= 0) return new Response("bad feed id", { status: 400, ...NO_STORE });
      const rows = channel.feedSnapshot().filter(r => r.id < before && canDefer(r.e));
      // A finite response. Let the browser render earlier rows as they arrive.
      const body = rows.map(r => feedFrame(r.e, r.id)).join("");
      return new Response(body + "event: end\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    }
    if (req.method === "GET" && path === "/stream") {
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          // Each event carries its feed id; a reconnecting EventSource sends it back as Last-Event-ID
          // and gets only the later events — never the whole history again (ADR-0014).
          let after = Number(req.headers.get("last-event-id")) || 0;
          const recent = Number(url.searchParams.get("recent"));
          if (!after && Number.isSafeInteger(recent) && recent > 0) {
            const snapshot = channel.feedSnapshot();
            const before = snapshot[snapshot.length - recent]?.id;
            if (before && snapshot.some(r => r.id < before && canDefer(r.e))) {
              const rows = snapshot.filter(r => r.id >= before || !canDefer(r.e));
              // One atomic SSE event gives a reconnect the correct cursor. No await before subscribe.
              after = rows.at(-1)!.id;
              controller.enqueue(enc.encode(`id: ${after}\nevent: recent\ndata: ${JSON.stringify({ before, rows })}\n\n`));
            }
          }
          const unsub = channel.subscribe((e, id) => controller.enqueue(enc.encode(feedFrame(e, id))), { after });
          // Keepalive comment every 15s so Bun's idleTimeout never closes this long-lived
          // SSE connection (the default 10s drop was killing live dashboard updates).
          const ping = setInterval(() => {
            try {
              controller.enqueue(enc.encode(`: ping\n\n`));
            } catch {
              clearInterval(ping);
            }
          }, 15000);
          req.signal.addEventListener("abort", () => {
            clearInterval(ping);
            unsub();
            try {
              controller.close();
            } catch {
              // already closed
            }
          });
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    }

    return new Response("not found", { status: 404 });
  }

  /** `POST /api/memory/tidy {project}` and `POST /api/memory/forget {project, file, sha256}` (W7 §9.4, §9.7, §11.3).
   *  Nothing from the request becomes a path: the project is looked up among the tracked repositories, the note
   *  among the files of that repository's folder listing, and the hash must be the one the panel showed. */
  async function memoryRoute(req: Request, path: string): Promise<Response> {
    const refuse = (error: string, status: number): Response => Response.json({ ok: false, error }, { status, ...NO_STORE });
    const mem = deps.memory;
    if (!mem) return refuse("memory_off", 503);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.project !== "string" || !body.project || body.project.length > PROJECT_MAX) return refuse("bad_project", 400);
    const repo = mem.repos().find((r) => r.project === body.project);
    if (!repo?.dir) return refuse("unknown_project", 404);

    if (path === "/api/memory/tidy") {
      // The words are the console's (its catalogue); the reply says only whether the loop started or waits.
      const fired = await requestMemoryTidy(deps.engine.ledger, repo.project, Date.now(), deps.pr?.memoryTidy);
      return Response.json({ ok: true, queued: fired === "queued", ...(fired === "running" ? { running: true } : {}) }, NO_STORE);
    }

    if (typeof body.file !== "string" || !isNoteName(body.file) || body.file.length > FORGET_FIELD_MAX) return refuse("bad_file", 400);
    if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256)) return refuse("bad_hash", 400);
    const fs = mem.fs ?? nodeNoteFs;
    const file = body.file;
    if (!listMemoryNotes(repo.dir, fs).some((n) => n.file === file)) return refuse("unknown_note", 404);
    const command: CommandDeps = { registry: deps.engine.registry, ledger: deps.engine.ledger, trust: deps.engine.trust, cfg: deps.engine.cfg, memory: mem, neoFolder: deps.neoFolder, ...(deps.engine.history ? { history: deps.engine.history } : {}), historySurface: "console" };
    const text = await applyMemoryForget({ project: repo.project, file, reason: MEMORY_FORGET_REASON, sha256: body.sha256 }, command, Date.now());
    const removed = !fs.stat(`${repo.dir}/${file}`);
    // `detail` is the command's own English line, for the logs and the curious; the console speaks from its catalogue.
    return Response.json(removed ? { ok: true } : { ok: false, error: "not_removed", detail: text }, { status: removed ? 200 : 409, ...NO_STORE });
  }

  async function historyRoute(req: Request, url: URL): Promise<Response> {
    const history = deps.engine.history;
    const refuse = (error: string, status = 400): Response => Response.json({ ok: false, error }, { status, ...NO_STORE });
    const known = req.method === "GET" ? url.pathname === "/api/history" : req.method === "POST" && ["/api/history/remember", "/api/history/forget"].includes(url.pathname);
    if (!known) return refuse("not found", 404);
    if (!history) return refuse("history_off", 503);
    const unavailable = (e?: string): number => (e === "history_unreadable" ? 503 : 400);

    if (req.method === "GET") {
      const checked = checkQuery(rawFromParams(url.searchParams), (deps.engine.cfg.history ?? HISTORY_DEFAULTS).search);
      if (!checked.ok) return refuse(checked.error);
      const r = await history.search(checked.q);
      if (!r.ok) return refuse(r.error ?? "history_unreadable", unavailable(r.error));
      // The snippet goes out as safe HTML (escaped, the match in <mark>), like /api/search.
      return Response.json({ ok: true, mode: r.mode, hits: r.hits.map((h) => ({ ...h, snippet: snippetHtml(h.snippet) })) }, NO_STORE);
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    if (url.pathname === "/api/history/remember") {
      if (typeof body.text !== "string") return refuse("text_required");
      if (body.project !== undefined && (typeof body.project !== "string" || body.project.length > PROJECT_MAX)) return refuse("bad_project");
      const project = typeof body.project === "string" ? body.project.trim() : "";
      const r = history.remember({ text: body.text, ...(project ? { project } : {}), by: "operator", session: "console" });
      if (!r.ok) return refuse(r.error, unavailable(r.error));
      return Response.json({ ok: true, ref: r.ref, duplicate: r.duplicate }, NO_STORE);
    }

    if (typeof body.ref !== "string" || !body.ref || body.ref.length > FORGET_FIELD_MAX) return refuse("bad_ref");
    if (typeof body.reason !== "string" || !body.reason.trim()) return refuse("reason_required");
    if (body.reason.length > FORGET_FIELD_MAX) return refuse("reason_too_long");
    const r = await history.forget(body.ref, body.reason.trim(), Date.now());
    if (!r.ok) return refuse(r.error ?? "history_unreadable", r.error === "unknown_ref" ? 404 : unavailable(r.error));
    return Response.json({ ok: true, chunks: r.chunks, points: r.points, pendingPoints: r.pendingPoints }, NO_STORE);
  }

  return { fetch };
}

/** Bun.serve bind for the daemon (e2e-verified). Binds the docker-bridge IP by default so
 * only Traefik (TLS front door) can reach it — never exposed publicly bypassing HTTPS. */
/** Console list pages default to this many rows; the ledger clamps every page to PAGE_MAX. */
const PAGE_DEFAULT = 50;
/** The card actions of the runner the console may send. */
const WEB_DEPLOY_ACTIONS: readonly DeployCardAction[] = ["approve", "confirm", "reject", "cancel", "rollback_app", "rollback_confirm", "keep_live", "handled", "retry_rollback"];
const NO_STORE = { headers: { "cache-control": "no-store" } };
/** A forget ref or reason longer than this is refused (a ref is short; a reason is one line). */
const FORGET_FIELD_MAX = 500;
/** The content hash of a note is a SHA-256 in hex. */
const SHA256 = /^[0-9a-f]{64}$/;
/** The reason the history keeps for a note removed from the console's Memory panel. */
const MEMORY_FORGET_REASON = "removed from the console Memory panel";
const THREAD_STATES = new Set<string>(["open", "waiting", "done", "failed"]);
const THREAD_ORIGINS = new Set<string>(ORIGIN_LIST);

/** A file name as an RFC 5987 `filename*` value: `encodeURIComponent` leaves `'()*` raw, which that
 *  grammar does not allow. */
function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A non-negative integer query parameter, else undefined (a bad value is ignored, never a 500). */
function intParam(p: URLSearchParams, name: string): number | undefined {
  const v = p.get(name);
  if (v === null || !/^\d+$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function startWeb(
  deps: WebAppDeps,
  port: number,
  hostname: string,
  bindOpts: { retryMs: number; onFail: (err: unknown) => void; onBound: () => void },
): { stop(): void } {
  // The app is built once (it registers with the operator bus); only the bind is retried.
  const appHandler = createWebApp(deps);
  // The signed-in page needs both the inline composer and the content version of app.js.
  // Start those builds before binding. Failed builds stay retryable on the first request.
  faults.contain("web.bundle", () => bundle("compose-entry.ts"));
  faults.contain("web.bundle", () => consoleAppJsVersion());
  faults.contain("web.bundle", () => consoleSwJs());
  if (deps.workspaceEnabled ?? process.env.NEO_WORKSPACE === "1") faults.contain("web.bundle", () => bundle(WORKSPACE_ENTRY));
  // idleTimeout 0 = no per-request idle drop; the SSE /stream is long-lived (kept warm by its
  // own 15s keepalive). Without this Bun closed connections after 10s, stalling live updates.
  return keepBinding(() => Bun.serve({ port, hostname, idleTimeout: 0, fetch: (req) => appHandler.fetch(req) }), bindOpts);
}

/** Bind, and on failure report it and try again every `retryMs` — never throw. The web host can be a
 *  Docker bridge IP that does not exist until Docker is up (2026-10-17: after a reboot the missing
 *  bridge made the bind throw, the daemon exit, and Telegram went silent too). `stop()` cancels a
 *  pending retry on shutdown. */
export function keepBinding<T>(
  bind: () => T,
  o: {
    retryMs: number;
    onFail: (err: unknown) => void;
    onBound: (server: T) => void;
    schedule?: (fn: () => void, ms: number) => unknown;
    cancel?: (handle: unknown) => void;
  },
): { stop(): void } {
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = o.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let pending: unknown;
  let stopped = false;
  const attempt = (): void => {
    pending = undefined;
    if (stopped) return;
    let server: T;
    try {
      server = bind();
    } catch (e) {
      o.onFail(e);
      pending = schedule(attempt, o.retryMs);
      return;
    }
    o.onBound(server);
  };
  attempt();
  return {
    stop() {
      stopped = true;
      if (pending !== undefined) cancel(pending);
    },
  };
}

// The console page shell and the login page (ADR-0017): HTML templates in ./web, the browser bundle
// built once from ./web/app.ts, every string from ./web/locales through i18next.
const WEB_DIR = join(import.meta.dir, "web");
const WORKSPACE_DIR = join(import.meta.dir, "../../apps/web");
// Load optional assets only when enabled. Cache source files, never a
// rendered page or anything derived from a session.
let workspaceTemplate: string | undefined;
let workspaceStyle: string | undefined;
type WorkspaceLabels = { WORKSPACE:string; CONSOLE:string; LOADING:string };
const workspaceLabels = new Map<Lang, WorkspaceLabels>();
function workspaceText(lang: Lang): WorkspaceLabels {
  let labels = workspaceLabels.get(lang);
  if (!labels) {
    const text = JSON.parse(readFileSync(join(WORKSPACE_DIR, `${lang}.json`), "utf8"));
    labels = { WORKSPACE:escHtml(text.workspace), CONSOLE:escHtml(text.console), LOADING:escHtml(text.loading) };
    workspaceLabels.set(lang, labels);
  }
  return labels;
}

const WORKSPACE_ENTRY = "../../../apps/web/app.tsx";
function assetPolicy(url: URL, version: string | undefined) {
  const current = version !== undefined && url.searchParams.get("v") === version;
  return { "cache-control": current ? "private, max-age=31536000, immutable" : "private, no-cache" };
}

// Compress only static sources. HTML contains a per-session CSRF token
// and the JSON endpoints contain operator data.
const gzipBytes = promisify(gzip);
const brotliBytes = promisify(brotliCompress);
type Encoded = Uint8Array<ArrayBuffer> | undefined;
interface StaticEncodings {
  gzip?: Promise<Encoded>;
  br?: Promise<Encoded>;
  ready?: Encoded;
}
const compressedAssets = new Map<string, StaticEncodings>();

function acceptedEncodings(req: Request) {
  const weights = { br: 0, gzip: 0 };
  for (const raw of req.headers.get("accept-encoding")?.split(",") ?? []) {
    const m = /^(br|gzip)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(raw.trim());
    if (m) weights[m[1]!.toLowerCase() as keyof typeof weights] = Number(m[2] ?? 1);
  }
  return weights;
}

async function staticAsset(req: Request, body: string, policy: Record<string, string>, type: "text/javascript" | "text/css" = "text/javascript") {
  const headers = new Headers({ ...policy, "content-type": `${type}; charset=utf-8`, vary: "Accept-Encoding" });
  const accept = acceptedEncodings(req);
  let asset = compressedAssets.get(body);
  if (!asset) compressedAssets.set(body, asset = {});
  if (type === "text/javascript" && accept.br > 0 && accept.br >= accept.gzip) {
    // Prepare each script once, off the request thread. A cold browser that
    // accepts both can take gzip while Brotli finishes in the background.
    asset.br ??= brotliBytes(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 10 } })
      .then(bytes => asset.ready = bytes, () => undefined);
    const data = accept.gzip ? asset.ready : await asset.br;
    if (data) {
      headers.set("content-encoding", "br");
      return new Response(data, { headers });
    }
  }
  if (accept.gzip) {
    asset.gzip ??= gzipBytes(body).catch(() => undefined);
    const data = await asset.gzip;
    if (data) {
      headers.set("content-encoding", "gzip");
      return new Response(data, { headers });
    }
  }
  return new Response(body, { headers });
}

/** All three assets are behind the same admin gate. No reflected paths or inline script. */
async function workspacePage(req: Request, path: string, lang: Lang, csrf: string): Promise<Response> {
  const headers = {
    "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
  };
  if (path === "/workspace/app.js") {
    return staticAsset(req, await bundle(WORKSPACE_ENTRY), headers);
  }
  if (path === "/workspace/style.css") {
    workspaceStyle ??= readFileSync(join(WORKSPACE_DIR, "style.css"), "utf8");
    return staticAsset(req, workspaceStyle, headers, "text/css");
  }
  workspaceTemplate ??= readFileSync(join(WORKSPACE_DIR, "index.html"), "utf8");
  const html = fill(workspaceTemplate, {
    LANG: lang, DIR: createConsoleI18n(lang).dir(lang), CSRF: escHtml(csrf), ...workspaceText(lang),
  });
  return new Response(html, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
}
/** Keep the source shell self-contained. Split only its static style block, once,
 * before rendering any language, request or session values. Dynamic CSS stays inline. */
function splitConsoleStyle(source: string) {
  const start = source.indexOf("<style>");
  const end = source.indexOf("</style>", start);
  if (start < 0 || end < 0) return { html: source };
  const css = source.slice(start + "<style>".length, end);
  if (!css || /%[A-Z_]+%/.test(css)) return { html: source };
  // Keep the frame, composer, splash and their responsive rules in the first
  // document. A slow stylesheet must not prevent the early entry from running.
  const sections = css.split("/* input:start */").slice(1);
  if (!sections.length || sections.some(s => !s.includes("/* input:end */"))) return { html: source };
  const initial = sections.map(s => s.slice(0, s.indexOf("/* input:end */"))).join("");
  const version = createHash("sha256").update(css).digest("hex").slice(0, 16);
  const href = `/console.css?v=${version}`;
  const styles = `<link rel="preload" as="style" href="${href}">
<style data-input>${initial}</style>
<link rel="stylesheet" href="${href}" id="console-style" media="print">`;
  return { html: source.slice(0, start) + styles + source.slice(end + "</style>".length), style: { css, version } };
}
const { html: CONSOLE_HTML, style: CONSOLE_STYLE } = splitConsoleStyle(readFileSync(join(WEB_DIR, "index.html"), "utf8"));
const LOGIN_HTML = readFileSync(join(WEB_DIR, "login.html"), "utf8");
const OFFLINE_HTML = readFileSync(join(WEB_DIR, "offline.html"), "utf8");
/** The theme-color meta slots every page fills (ADR-0022). */
const THEME_SLOTS = { THEME_DARK: BRAND.inkDark, THEME_LIGHT: BRAND.inkLight };

function escHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** Fill a page template's `%NAME%` slots in one pass (values are already safe for HTML). */
function fill(template: string, slots: Record<string, string>): string {
  return template.replace(/%([A-Z_]+)%/g, (whole, k: string) => slots[k] ?? whole);
}

/** The page language: the operator's `neo_lang` cookie (the console's language switch), else config `consoleLang`. */
function pageLang(req: Request, fallback: Lang): Lang {
  const m = (req.headers.get("cookie") ?? "").match(/(?:^|;\s*)neo_lang=([a-z]+)/);
  return m && isLang(m[1]) ? m[1] : fallback;
}

export function loginPage(botUsername: string, lang: Lang = "en", share: string | null = null): string {
  const i18n = createConsoleI18n(lang);
  return fill(LOGIN_HTML, { ...THEME_SLOTS, LANG: lang, DIR: i18n.dir(lang), TITLE: escHtml(i18n.t("meta.loginTitle")), SUB: escHtml(i18n.t("login.sub")), SHARE_NOTE: share === "failed" || share === "unsupported" ? escHtml(i18n.t("pwa.shareFailed")) : "", BOT: escHtml(botUsername) });
}

interface ConsolePageOptions { workspace?: boolean; support?: boolean; feedWindow?: number; lang?: Lang; appJs?: string; csrf?: string }

/** Only the static, locally built entry can run directly after the form. It runs in its own
 * strict scope before the other views are parsed. The app binds the same form if the entry
 * fails to build or a browser blocks inline scripts. */
async function signedInPage(opts: ConsolePageOptions): Promise<string> {
  const [appJs, entry] = await Promise.all([
    consoleAppJsVersion(opts.lang).then(v => `/app.js?v=${v}`, () => "/app.js"),
    bundle("compose-entry.ts").catch(() => ""),
  ]);
  return renderConsolePage({ ...opts, appJs }, /<\/script|<!--/i.test(entry) ? "" : entry);
}

export function consolePage(opts: ConsolePageOptions = {}): string {
  return renderConsolePage(opts, "");
}

function renderConsolePage(opts: ConsolePageOptions, entry: string): string {
  const lang = opts.lang ?? "en";
  const i18n = createConsoleI18n(lang);
  const label = (key: string) => escHtml(i18n.t(key));
  const link = opts.workspace
    ? `<a class="workspace-link" href="/workspace">${workspaceText(lang).WORKSPACE}</a>`
    : "";
  return fill(CONSOLE_HTML, {
    ...THEME_SLOTS, WORKSPACE_LINK: link, LANG: lang, DIR: i18n.dir(lang),
    SUPPORT: opts.support ? "1" : "", FEED_WINDOW: String(opts.feedWindow ?? DEFAULT_WEB_FEED_WINDOW), APP_JS: escHtml(opts.appJs ?? "/app.js"), CSRF: escHtml(opts.csrf ?? ""),
    COMPOSE_ENTRY: entry, COMPOSE: label("feed.compose"), SEND: label("feed.send"), ATTACH: label("feed.attach"),
    NOT_SENT: label("feed.attNotSent"), LOADING: label("pj.loading"),
  });
}

/** The offline page the service worker shows when a navigation fails (localized, public). */
export function offlinePage(lang: Lang = "en"): string {
  const i18n = createConsoleI18n(lang);
  return fill(OFFLINE_HTML, { ...THEME_SLOTS, LANG: lang, DIR: i18n.dir(lang), TITLE: escHtml(i18n.t("offline.title")), BODY: escHtml(i18n.t("offline.body")), RETRY: escHtml(i18n.t("offline.retry")), STRINGS: OFFLINE_STRINGS });
}

/** Every language's offline strings as JSON for the page's inline script: the cached page then follows
 *  the current language cookie on the client. `<` is escaped so the JSON can never close its <script>. */
const OFFLINE_STRINGS = JSON.stringify(
  Object.fromEntries(
    LANGS.map((l) => {
      const i = createConsoleI18n(l);
      return [l, { dir: i.dir(l), title: i.t("offline.title"), body: i.t("offline.body"), retry: i.t("offline.retry") }];
    }),
  ),
).replace(/</g, "\\u003c");

/** The web app manifest (AC11): strings from the catalogue, colours from brand.ts, icons from ICONS. */
function manifest(lang: Lang) {
  const i18n = createConsoleI18n(lang);
  return {
    id: "/", name: i18n.t("pwa.name"), short_name: i18n.t("pwa.shortName"), description: i18n.t("pwa.description"),
    lang, dir: i18n.dir(lang), start_url: "/", scope: "/", display: "standalone",
    background_color: BRAND.inkDark, theme_color: BRAND.inkDark,
    share_target: {
      action: SHARE_PATH, method: "POST", enctype: "multipart/form-data",
      params: { title: "title", text: "text", url: "url", files: [{ name: "files", accept: ["*/*"] }] },
    },
    icons: ICONS.flatMap((i) => ("purpose" in i ? [{ src: `/icons/${i.file}`, sizes: `${i.size}x${i.size}`, type: "image/png", purpose: i.purpose }] : [])),
  };
}

const bundles = new Map<string, Promise<string>>();
/** A browser bundle, built once per daemon from ./web/<entry> by Bun.build (no other build tool). A
 *  failed build is reported by the request that asked and retried by the next one. */
function bundle(entry: string, define?: Record<string, string>): Promise<string> {
  let built = bundles.get(entry);
  if (!built) {
    const build = Bun.build({ entrypoints: [join(WEB_DIR, entry)], target: "browser", format: "esm", minify: true,
      define: entry.endsWith(".tsx") ? { "process.env.NODE_ENV": JSON.stringify("production") } : define,
    }).then((r) => {
      if (!r.success || !r.outputs[0]) throw new AggregateError(r.logs, `${entry} bundle failed`);
      return r.outputs[0].text();
    });
    bundles.set(entry, build);
    build.catch(() => {
      if (bundles.get(entry) === build) bundles.delete(entry);
    });
    built = build;
  }
  return built;
}

const CODE_PATH = "/console-code.js";
let codeHash: string | undefined;
async function codeVersion(): Promise<string> {
  return codeHash ??= createHash("sha256").update(await bundle("code-highlighter.ts")).digest("hex").slice(0, 16);
}

/** Compile the application once. Prefix it only with static, checked-in
 * translations, never with request data. The hash selects the language,
 * so a second tab changing its cookie cannot change an immutable response.
 * An old or bare URL still needs both languages after a daemon restart. */
function localizedScripts(app: string) {
  const script = (resources: Partial<typeof RESOURCES>) =>
    `const NEO_CONSOLE_RESOURCES=${JSON.stringify(resources)};\n${app}`;
  const current = LANGS.map(lang => {
    const js = script({ [lang]: RESOURCES[lang] });
    const version = createHash("sha256").update(js).digest("hex").slice(0, 16);
    return { lang, js, version };
  });
  return { current, fallback: script(RESOURCES) };
}
let scripts: ReturnType<typeof localizedScripts> | undefined;
async function consoleScripts() {
  if (scripts) return scripts;
  // The optional highlighter can retry when a code block first appears.
  const path = await codeVersion().then(v => `${CODE_PATH}?v=${v}`, () => CODE_PATH);
  const app = await bundle("app.ts", { NEO_HIGHLIGHTER_URL: JSON.stringify(path) });
  return scripts ??= localizedScripts(app);
}

export async function consoleAppJs(lang: Lang = "en"): Promise<string> {
  return (await consoleScripts()).current.find(s => s.lang === lang)!.js;
}

/** The content version includes this language's catalogue (ADR-0023). */
export async function consoleAppJsVersion(lang: Lang = "en"): Promise<string> {
  return (await consoleScripts()).current.find(s => s.lang === lang)!.version;
}

/** The service worker (/sw.js, public — ADR-0022). */
export function consoleSwJs(): Promise<string> {
  return bundle("sw.ts");
}
