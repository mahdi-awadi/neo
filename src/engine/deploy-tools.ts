/**
 * The worker's deploy tools (W5 T25, spec §3.13 and §9, ADR-0095). A worker reaches a staging or production host only
 * through these engine-owned tools: it may READ (`deploy_status`, `deploy_health`, `deploy_logs`) and PROPOSE
 * (`deploy_propose`); it can never approve, start, cancel or roll back. The operator's tap on the card is the only
 * approval (ADR-0096). Where the tools attach (never on ingress, consult, loops, tainted briefs, a replay or the
 * customer chat) is decided in `neoMcpServers`; this file refuses a customer-driven session per call and keeps a
 * project worker to its own project. Fail closed: a missing fact, a thrown error or a cut answer is a plain refusal,
 * and no answer carries a key path, a host key, a token or an address of the transport.
 */
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { DeployCfg } from "./deploy-cfg";
import type { DeployRunner } from "./deploy-runner";
import { MAX_LOGS_LINES, MAX_LOGS_SINCE_SEC, NAME_RE } from "./deploy-protocol";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import type { HostTransport } from "./host-transport";
import { sourceAllowed } from "./incident-sources";
import { redactUrls } from "./producers/probe";
import type { ProjectRegistry } from "./project-registry";
import { findSecret } from "./secret-patterns";

export interface DeployToolDeps {
  runner: Pick<DeployRunner, "propose" | "status">;
  registry: Pick<ProjectRegistry, "host" | "target" | "targets" | "hosts">;
  transport: HostTransport;
  cfg: () => DeployCfg;
  /**
   * `observability.prodTelemetry`, read at each call. Absent = `"never"`. Either way no staging or production log reaches a
   * worker through `deploy_logs`: they are free text, and `"redacted"` allows structured fields only (ADR-0087, `sourceAllowed`).
   */
  prodTelemetry?: () => "never" | "redacted";
  /** True when the operator's first `/hosts check` of this host was done (the host has a row). A remote host is not contacted before. */
  hostChecked: (host: string) => boolean;
  /** `observability.piiPatterns`: log lines matching one are withheld (with `findSecret`). Absent = none. */
  piiPatterns?: () => readonly RegExp[];
  now?: () => number;
}

export interface DeployToolOpts {
  /** The session's own project (a project worker may name no other). */
  project: string;
  folder: string;
  /** The company session: may name any project. */
  isCompany: boolean;
  /** False for a side lane: it gets the three read tools only. */
  proposeAllowed: boolean;
  sessionId?: string;
  orderId?: string;
  /** Read at call time: a customer-driven brief delivered into the session marks it for good. */
  customerDriven: () => boolean;
}

export const DEPLOY_READ_TOOLS = ["deploy_status", "deploy_health", "deploy_logs"] as const;
export const DEPLOY_PROPOSE_TOOL = "deploy_propose";
export const DEPLOY_CUSTOMER_REFUSAL =
  "Refused: a session that took customer input cannot use the deploy tools. Nothing was read or proposed.";

const ENV = z.enum(ENVIRONMENTS);
const PROJECT_ARG = z.string().optional().describe("the project (default: this session's project; a project session may name only its own)");
const SHORT_HEX = 12;
const MS_MIN = 60_000;
const RANK: Record<Environment, number> = { dev: 0, staging: 1, prod: 2 };

type Reply = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const reply = (text: string, isError = false): Reply => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text }] });
const refuse = (text: string): Reply => reply(text, true);

/** Text that came from a host or a registry: plain characters only, bounded. */
const clean = (s: unknown, max = 80): string => String(s ?? "").replace(/[^A-Za-z0-9._:@/+-]/g, "?").slice(0, max);
const shortDigest = (d: string): string => (d.includes("sha256:") ? d.slice(d.indexOf("sha256:") + 7, d.indexOf("sha256:") + 7 + SHORT_HEX) : clean(d, 24));
const isRec = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function ago(ms: number): string {
  if (ms < 0) return "just now";
  const m = Math.floor(ms / MS_MIN);
  if (m < 1) return "under a minute ago";
  if (m < 120) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

// One health reading per target per `healthMinIntervalMs`, shared by every session on the same transport.
interface HealthReading { ok: boolean; text: string }
interface HealthEntry { at: number; reading: Promise<HealthReading | undefined> }
const healthCache = new WeakMap<HostTransport, Map<string, HealthEntry>>();
let opCounter = 0;

export function deployTools(d: DeployToolDeps, o: DeployToolOpts): SdkMcpToolDefinition<any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const now = d.now ?? Date.now;
  const opId = (): string => `tl.${now().toString(36)}.${(opCounter++).toString(36)}`;
  const cache = healthCache.get(d.transport) ?? new Map<string, HealthEntry>();
  healthCache.set(d.transport, cache);

  /** The project a call is about, or the plain refusal. */
  const projectOf = (asked: string | undefined, needed: boolean): { project?: string } | { refusal: Reply } => {
    const name = asked?.trim();
    if (o.isCompany) {
      if (name) return { project: name };
      return needed ? { refusal: refuse("Name the project (the company session has none of its own).") } : {};
    }
    if (name && name !== o.project) return { refusal: refuse(`Refused: this session works on ${clean(o.project)} and may not use the deploy tools for ${clean(name)}.`) };
    return { project: o.project };
  };
  const guard = (run: () => Promise<Reply>): Promise<Reply> => {
    if (o.customerDriven()) return Promise.resolve(refuse(DEPLOY_CUSTOMER_REFUSAL));
    return run().catch(() => refuse("The deploy tool failed; nothing was changed. Try again, or ask the operator."));
  };

  const status = tool(
    "deploy_status",
    "Read where a project's environments stand: per environment the owner, the host (reachable or frozen), the live version and its age, the last deploys and the open proposal. Read-only; no host is called.",
    { project: PROJECT_ARG, env: ENV.optional().describe("only this environment") },
    (a: { project?: string; env?: Environment }) => guard(async () => {
      const p = projectOf(a.project, false);
      if ("refusal" in p) return p.refusal;
      const view = d.runner.status(p.project, a.env);
      const lines: string[] = [];
      if (view.frozen) lines.push("Deploys are frozen by the operator.");
      for (const t of view.targets) {
        if (!o.isCompany && t.project !== o.project) continue;
        const host = `${clean(t.host)} (${t.hostFrozen ? "frozen" : t.hostReachable === undefined ? "not checked yet" : t.hostReachable ? "reachable" : "unreachable"})`;
        const live = t.live
          ? `live ${clean(t.live.sha, 7)} (${ago(now() - t.live.at)}); images ${Object.entries(t.live.digests).map(([s, g]) => `${clean(s, 40)} ${shortDigest(g)}`).join(", ") || "none recorded"}`
          : "live version not known";
        const bits = [`${clean(t.project)} ${t.env}: host ${host}, owner ${clean(t.owner)}`, live];
        if (t.active) bits.push(`active deploy #${t.active.id} (${t.active.state})`);
        if (t.open) bits.push(`open proposal #${t.open.id} (${t.open.state})`);
        lines.push(`- ${bits.join("; ")}`);
        for (const r of t.recent.slice(0, 5)) lines.push(`    #${r.id} ${r.state} ${clean(r.sha, 7)} ${ago(now() - r.at)}`);
      }
      if (lines.length === 0 || (view.frozen && lines.length === 1)) lines.push("No environment is configured for this project.");
      return reply(lines.join("\n"));
    }),
  );

  const targetOf = (project: string, env: Environment): { host: NonNullable<ReturnType<DeployToolDeps["registry"]["host"]>>; project: string } | Reply => {
    const t = d.registry.target(project, env);
    if (!t) return refuse(`${clean(project)} has no ${env} environment.`);
    const host = d.registry.host(t.host);
    if (!host) return refuse(`The host of ${clean(project)} ${env} is not known.`);
    // Spec §2: the operator's first `/hosts check` is the consent for any contact with a remote host.
    if (host.ssh && !d.hostChecked(host.name)) return refuse(`The host of ${clean(project)} ${env} has not been checked by the operator yet; no host is contacted before that.`);
    return { host, project };
  };

  const health = tool(
    "deploy_health",
    "Read the live health of one environment from its host: per service the state, health, restarts, image and HTTP check statuses. At most one host call per environment per interval; a newer ask returns the last answer with its age. No log text.",
    { project: PROJECT_ARG, env: ENV },
    (a: { project?: string; env: Environment }) => guard(async () => {
      const p = projectOf(a.project, true);
      if ("refusal" in p) return p.refusal;
      const t = targetOf(p.project as string, a.env);
      if (!("host" in t)) return t;
      const key = `${t.host.name}\0${t.project}\0${a.env}`;
      const t0 = now();
      const hit = cache.get(key);
      if (hit && t0 - hit.at < d.cfg().healthMinIntervalMs) {
        const old = await hit.reading;
        if (old?.ok) return reply(`${old.text}\n(last reading, ${ago(t0 - hit.at)}; a new one is read after ${Math.ceil(d.cfg().healthMinIntervalMs / 1000)} s)`);
      }
      const reading = readHealth(d, t.host, t.project, opId());
      const entry = { at: t0, reading };
      cache.set(key, entry);
      const out = await reading;
      if (!out?.ok && cache.get(key) === entry) cache.delete(key);
      return out ? reply(out.text, !out.ok) : refuse("The host did not answer; no health reading.");
    }),
  );

  const logs = tool(
    "deploy_logs",
    "Read recent log lines of one service on an environment's host. Development hosts only: staging and production logs are free text, so they are refused (production telemetry allows structured fields only). Lines that look like secrets or personal data are withheld and counted. Bounded by the configured line and character limits.",
    {
      project: PROJECT_ARG, env: ENV,
      service: z.string().regex(NAME_RE).describe("the service name"),
      sinceMinutes: z.number().int().min(1).max(MAX_LOGS_SINCE_SEC / 60).optional().describe("how far back (default 60)"),
      lines: z.number().int().min(1).max(MAX_LOGS_LINES).optional().describe("how many lines at most (default and cap from config)"),
    },
    (a: { project?: string; env: Environment; service: string; sinceMinutes?: number; lines?: number }) => guard(async () => {
      const p = projectOf(a.project, true);
      if ("refusal" in p) return p.refusal;
      const t = targetOf(p.project as string, a.env);
      if (!("host" in t)) return t;
      // The stricter of the environment and its host: a dev environment on a prod host is prod (spec §4.2 rule 5).
      const strict: Environment = RANK[t.host.env] > RANK[a.env] ? t.host.env : a.env;
      const gate = sourceAllowed({ project: t.project, kind: "command", env: strict === "dev" ? "dev" : "prod" }, d.prodTelemetry?.() ?? "never");
      if (!gate.ok) {
        return refuse(`Refused: ${strict} logs are not readable by a worker (${gate.why}). Ask the operator to read them, or use ${"`deploy_health`"}.`);
      }
      const cfg = d.cfg();
      const want = Math.min(a.lines ?? cfg.logs.maxLines, cfg.logs.maxLines);
      const r = await d.transport.call(t.host, "logs", {
        opId: opId(), project: t.project, service: a.service, sinceSec: (a.sinceMinutes ?? 60) * 60, lines: Math.max(1, want),
      });
      if (!r.ok) return refuse(`The host could not be reached (${r.error.kind}); no log lines.`);
      if (!r.res.ok || r.res.truncated || !isRec(r.res.data) || !Array.isArray(r.res.data.lines)) {
        return refuse(`The host refused or cut the answer${r.res.error ? ` (${r.res.error.code})` : ""}; no log lines.`);
      }
      const pii = d.piiPatterns?.() ?? [];
      const kept: string[] = [];
      let withheld = 0;
      for (const raw of r.res.data.lines) {
        const line = typeof raw === "string" ? raw : "";
        if (!line || findSecret(line) !== undefined || pii.some((re) => re.test(line))) { withheld++; continue; }
        kept.push(redactUrls(line));
      }
      let body = kept.slice(-want).join("\n");
      let cut = r.res.data.truncated === true || kept.length > want;
      if (body.length > cfg.logs.maxChars) { body = body.slice(body.length - cfg.logs.maxChars); cut = true; }
      const head = `${clean(t.project)} ${a.env} ${clean(a.service)}: ${kept.length} line(s)${withheld ? `, ${withheld} withheld (secret or personal data)` : ""}${cut ? ", cut to the limit" : ""}`;
      return reply(body ? `${head}\n${body}` : head);
    }),
  );

  const out: SdkMcpToolDefinition<any>[] = [status, health, logs]; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!o.proposeAllowed) return out;

  const propose = tool(
    DEPLOY_PROPOSE_TOOL,
    "Propose a deploy (or a rollback) of one environment. This only files a proposal: the operator approves or rejects it on its card, and nothing changes on the server before that. The engine checks the image and the verification first and tells you the first check that fails. You cannot approve, start, cancel or roll back a deploy.",
    {
      project: PROJECT_ARG, env: ENV,
      ref: z.string().optional().describe('a commit sha (full, or at least 7 hex characters) or "ready" (the newest verified commit); default "ready". A branch, a tag or HEAD~1 is refused.'),
      services: z.array(z.string().regex(NAME_RE)).optional().describe("only these services (default: the environment's)"),
      kind: z.enum(["deploy", "rollback"]).optional(),
      reason: z.string().describe("why, in one or two plain sentences"),
      cause: z.object({ incidentId: z.number().int().optional(), todoId: z.number().int().optional(), thread: z.string().optional() }).optional().describe("what asked for it"),
      breakGlass: z.object({ reason: z.string() }).optional().describe("skip a check, with the reason; allowed only if the operator's config allows a worker to ask"),
    },
    (a: { project?: string; env: Environment; ref?: string; services?: string[]; kind?: "deploy" | "rollback"; reason: string; cause?: { incidentId?: number; todoId?: number; thread?: string }; breakGlass?: { reason: string } }) => guard(async () => {
      const p = projectOf(a.project, true);
      if ("refusal" in p) return p.refusal;
      const project = p.project as string;
      const res = await d.runner.propose(
        {
          project, env: a.env, reason: a.reason,
          ...(a.ref ? { ref: a.ref } : {}), ...(a.services?.length ? { services: a.services } : {}),
          ...(a.kind ? { kind: a.kind } : {}), ...(a.cause ? { cause: a.cause } : {}), ...(a.breakGlass ? { breakGlass: a.breakGlass } : {}),
        },
        o.isCompany
          ? { kind: "company", ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.orderId ? { orderId: o.orderId } : {}) }
          : { kind: "worker", project, ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.orderId ? { orderId: o.orderId } : {}), customerDriven: false },
      );
      return reply(res.text, !res.ok);
    }),
  );
  out.push(propose);
  return out;
}

/** One health reading rendered as plain lines; undefined = the host did not answer; ok:false = the host refused or cut its answer. */
async function readHealth(d: DeployToolDeps, host: NonNullable<ReturnType<DeployToolDeps["registry"]["host"]>>, project: string, opId: string): Promise<HealthReading | undefined> {
  let r;
  try {
    r = await d.transport.call(host, "health", { opId, project });
  } catch {
    return undefined;
  }
  if (!r.ok) return undefined;
  if (!r.res.ok || r.res.truncated || !isRec(r.res.data)) return { ok: false, text: `The host refused or cut the answer${r.res.error ? ` (${r.res.error.code})` : ""}; no health reading.` };
  const data = r.res.data;
  const lines: string[] = [];
  for (const s of Array.isArray(data.services) ? data.services : []) {
    if (!isRec(s) || typeof s.service !== "string") continue;
    const http = Array.isArray(s.http) ? s.http.filter(isRec).map((x) => (typeof x.status === "number" ? String(x.status) : "no answer")).join(", ") : "";
    lines.push(
      `- ${clean(s.service)}: ${clean(s.state)}${typeof s.health === "string" ? `, ${clean(s.health, 12)}` : ""}, restarts ${typeof s.restarts === "number" ? s.restarts : "?"}` +
      `${typeof s.image === "string" ? `, image ${shortDigest(s.image)}` : ""}${http ? `, http ${http}` : ""}`,
    );
  }
  const c = data.counters;
  if (isRec(c) && typeof c.requests === "number" && typeof c.errors === "number") lines.push(`requests ${c.requests}, errors ${c.errors}`);
  return { ok: true, text: `${clean(project)} on ${clean(host.name)}:\n${lines.join("\n") || "no services reported"}` };
}
