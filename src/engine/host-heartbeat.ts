// The host heartbeat (W5 spec 3.12 and 5.8, ADR-0095): a read-only tick per remote host, for hosts the operator has
// checked once (`/hosts check`). It stores the host's facts, and raises host_unreachable, host_mismatch, shim_outdated,
// host_disk_low, host drift (owner "neo" targets only) and host_unknown_op (which freezes the host).
// Fail closed: a failed, malformed or TRUNCATED answer never drives a drift, mismatch or unknown-op decision and never
// resolves an item it did not look at. No host is contacted unless `deploy.enabled` and the host has a row.
import { z } from "zod";
import type { DeployCfg } from "./deploy-cfg";
import { JOB_VERBS } from "./deploy-protocol";
import type { HostEntry } from "./deploy-types";
import type { AttentionDraft, HostFacts, Ledger } from "./ledger";
import type { CallResult, HostTransport, TransportError } from "./host-transport";
import type { ProjectRegistry } from "./project-registry";

/** Host-level items (not about one project) hang on this attention project. */
export const HOST_ATTENTION_PROJECT = "hosts";

/** Which items one tick looked at: every open `deploy` item of these kinds whose key belongs to `host` and is not in the drafts is resolved. */
export interface ReconcileScope { kinds: readonly string[]; host: string }

export interface HostHeartbeatDeps {
  registry: ProjectRegistry;
  transport: HostTransport;
  ledger: Ledger;
  cfg: () => DeployCfg;
  now: () => number;
  /** Op ids of the `logs` calls the engine made to `host` since `since` (from its `host_call` events). */
  issuedLogOps: (host: string, since: number) => Set<string>;
  /** The engine's live belief for the target: service -> digest. Undefined = none recorded. */
  liveBelief: (project: string, env: string) => Record<string, string> | undefined;
  /** True while a deploy of the target holds the host. */
  activeDeploy: (project: string, env: string) => boolean;
  raise: (draft: AttentionDraft) => void;
  reconcile: (scope: ReconcileScope, drafts: AttentionDraft[]) => void;
}
export interface HostHeartbeat { tick(): Promise<void>; check(name: string): Promise<string>; acknowledge(name: string, by: string): string }

const keyOf = (host: string, rest?: string): string => (rest ? `${host}:${rest}` : host);
const inScope = (key: string, host: string): boolean => key === host || key.startsWith(`${host}:`);

/** The default reconcile: resolves the open `deploy` items of the scope's kinds and host that the drafts no longer list. */
export function reconcileKinds(ledger: Ledger, scope: ReconcileScope, drafts: AttentionDraft[], now: number): void {
  const want = new Set(drafts.map((d) => `${d.project}\0${d.kind}\0${d.key}`));
  ledger.transaction(() => {
    for (const project of ledger.attentionProjects("deploy")) {
      for (const row of ledger.attentionRows(project, "deploy")) {
        if (!scope.kinds.includes(row.kind) || !inScope(row.key, scope.host) || row.resolvedAt !== undefined) continue;
        if (!want.has(`${row.project}\0${row.kind}\0${row.key}`)) ledger.updateAttention(row.id, { resolvedAt: now });
      }
    }
  });
}

const serviceSchema = z.object({ name: z.string(), image: z.string().optional() }).passthrough();
const statusSchema = z.object({
  host: z.string(), env: z.string(), platform: z.string().optional(), docker: z.string().optional(),
  diskFreeMb: z.number().finite().nonnegative(),
  projects: z.record(z.string(), z.object({ services: z.array(serviceSchema).optional() }).passthrough()).default({}),
  ops: z.array(z.object({ seq: z.number().int().nonnegative().optional(), opId: z.string(), verb: z.string() }).passthrough()).default([]),
  // The shim's ops-log position (tools/deploy/shim/ops-log.ts): newest seq given out, oldest seq still on disk, and
  // whether the window holds fewer job/logs lines than exist. Absent on a shim without them: no gap check is made then.
  opsHead: z.number().int().nonnegative().optional(),
  opsFloor: z.number().int().nonnegative().optional(),
  opsCut: z.boolean().optional(),
}).passthrough();
type StatusData = z.infer<typeof statusSchema>;

const JOB_OP_RE = /^d(\d+)\.[a-z_0-9]+\.\d+$/;
const STATUS_KINDS = ["host_mismatch", "host_disk_low", "host_drift", "host_unknown_op"] as const;
const REACH_KINDS = ["host_unreachable", "deploy_key_problem"] as const;

/** "1.10.0" -> [1, 10, 0]; anything else -> undefined. */
function parseVersion(v: string): number[] | undefined {
  const m = /^v?(\d+(?:\.\d+){0,3})(?:[-+].*)?$/.exec(v.trim());
  return m ? m[1]!.split(".").map(Number) : undefined;
}
/** True when `have` is below `min`. An unreadable `have` counts as below (fail closed); an unreadable `min` too. */
export function versionBelow(have: string, min: string): boolean {
  const a = parseVersion(have);
  const b = parseVersion(min);
  if (!a || !b) return true;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** The sha256 part of an image reference ("repo@sha256:…") or of a bare digest. */
const digestOf = (s: string): string => (s.includes("@") ? s.slice(s.lastIndexOf("@") + 1) : s);

/** Per host, in the ledger meta: `cursor` = newest seq judged with nothing unknown, `head` = newest seq seen, `ack` = what the operator acknowledged. */
interface OpsState { cursor?: number; head?: number; ack?: number }
const opsStateKey = (host: string): string => `host_ops:${host}`;

const errorText = (e: TransportError): string => (e.kind === "host_key" ? "host key mismatch: the host presented a key that is not the pinned one" : e.detail);

export function createHostHeartbeat(d: HostHeartbeatDeps): HostHeartbeat {
  const busy = new Set<string>();
  let seq = 0;
  const hostDraft = (h: HostEntry, kind: string, title: string, detail: string, severity: AttentionDraft["severity"], rest?: string, facts?: AttentionDraft["facts"]): AttentionDraft => ({
    project: HOST_ATTENTION_PROJECT, folder: "", source: "deploy", kind, key: keyOf(h.name, rest), title, detail, severity,
    facts: { host: h.name, env: h.env, ...facts },
  });
  const settle = (h: HostEntry, kinds: readonly string[], drafts: AttentionDraft[]): void => {
    for (const x of drafts) d.raise(x);
    d.reconcile({ kinds, host: h.name }, drafts);
  };
  const call = async (h: HostEntry, verb: "version" | "status"): Promise<CallResult> => {
    const opId = `hb.${d.now()}.${verb}.${++seq}`;
    try {
      return await d.transport.call(h, verb, { opId } as never);
    } catch (err) {
      return { ok: false, error: { kind: "spawn", detail: err instanceof Error ? err.message : String(err) } };
    }
  };

  function fail(h: HostEntry, text: string, kind?: TransportError["kind"]): string {
    const at = d.now();
    const fails = d.ledger.recordHostFailure(h.name, text, at);
    if (kind === "key") settle(h, ["deploy_key_problem"], [hostDraft(h, "deploy_key_problem", `Deploy key problem for host ${h.name}`, text, "normal")]);
    if (fails >= d.cfg().heartbeat.unreachableAfter) {
      settle(h, ["host_unreachable"], [hostDraft(h, "host_unreachable", `Host ${h.name} is unreachable`, text, "normal", undefined, { fails })]);
    }
    return `host ${h.name}: unreachable (${text})`;
  }

  async function tickHost(h: HostEntry): Promise<string> {
    const cfg = d.cfg();
    const v = await call(h, "version");
    if (!v.ok) return fail(h, errorText(v.error), v.error.kind);
    if (!v.res.ok || v.res.truncated) return fail(h, v.res.error?.message ?? "the version answer was cut short");
    const shim = v.res.shim;
    const s = await call(h, "status");
    if (!s.ok) return fail(h, errorText(s.error), s.error.kind);
    if (!s.res.ok) return fail(h, `status failed: ${s.res.error?.message ?? "no reason"}`);
    const at = d.now();

    // Review focus 1: a cut-short status carries no decision. Keep the version facts; leave every status item as it is.
    if (s.res.truncated) {
      d.ledger.recordEvent("host_call", { data: { host: h.name, verb: "status", ok: false, reason: "truncated" }, at });
      d.ledger.upsertHostStatus(h.name, { shimVersion: shim.version, shimBuild: shim.build }, at, { keepOkAt: true });
      settle(h, REACH_KINDS, []);
      settle(h, ["shim_outdated"], versionDrafts(h, shim.version, cfg));
      return `host ${h.name}: reachable, shim ${shim.version}; the status answer was cut short, so nothing was compared`;
    }
    const parsed = statusSchema.safeParse(s.res.data);
    if (!parsed.success) return fail(h, "status answer not understood");
    const st = parsed.data;

    const facts: HostFacts = { shimVersion: shim.version, shimBuild: shim.build, diskFreeMb: st.diskFreeMb, status: { host: st.host, env: st.env, projects: st.projects } };
    if (st.platform) facts.platform = st.platform;
    if (st.docker) facts.dockerVersion = st.docker;
    d.ledger.upsertHostStatus(h.name, facts, at);
    settle(h, REACH_KINDS, []);
    settle(h, ["shim_outdated"], versionDrafts(h, shim.version, cfg));

    const drafts: AttentionDraft[] = [];
    if (st.diskFreeMb < cfg.minFreeDiskMb) {
      drafts.push(hostDraft(h, "host_disk_low", `Host ${h.name} is low on disk`, `${st.diskFreeMb} MB free, below ${cfg.minFreeDiskMb} MB`, "normal", undefined, { freeMb: st.diskFreeMb, minMb: cfg.minFreeDiskMb }));
    }
    let mismatch = false;
    if (st.host !== h.name || st.env !== h.env) {
      mismatch = true;
      drafts.push(hostDraft(h, "host_mismatch", `Host ${h.name} reports another identity`, `the registry says ${h.name}/${h.env}; the host says ${st.host}/${st.env}`, "normal"));
    }
    // A host that is not who the registry says it is gives no facts to compare.
    if (!mismatch) {
      drafts.push(...driftDrafts(h, st));
      drafts.push(...unknownOpDrafts(h, st, at));
    }
    for (const x of drafts) d.raise(x);
    d.reconcile({ kinds: mismatch ? ["host_mismatch", "host_disk_low"] : STATUS_KINDS, host: h.name }, drafts);
    return `host ${h.name}: reachable, shim ${shim.version}, ${st.diskFreeMb} MB free${drafts.length ? `, ${drafts.length} finding(s)` : ""}`;
  }

  function versionDrafts(h: HostEntry, version: string, cfg: DeployCfg): AttentionDraft[] {
    return versionBelow(version, cfg.minShimVersion)
      ? [hostDraft(h, "shim_outdated", `Shim on host ${h.name} is outdated`, `shim ${version}, minimum ${cfg.minShimVersion}`, "normal", undefined, { version, minVersion: cfg.minShimVersion })]
      : [];
  }

  function driftDrafts(h: HostEntry, st: StatusData): AttentionDraft[] {
    const out: AttentionDraft[] = [];
    for (const project of Object.keys(st.projects)) {
      for (const t of d.registry.targets(project)) {
        if (t.host !== h.name || t.owner !== "neo" || d.activeDeploy(t.project, t.env)) continue;
        const belief = d.liveBelief(t.project, t.env);
        if (!belief) continue;
        const running = new Map<string, string>();
        for (const svc of st.projects[project]?.services ?? []) if (svc.image) running.set(svc.name, digestOf(svc.image));
        const lines: string[] = [];
        for (const [svc, want] of Object.entries(belief)) {
          const have = running.get(svc);
          if (have !== digestOf(want)) lines.push(`${svc}: running ${have ?? "(none)"}, expected ${digestOf(want)}`);
        }
        if (lines.length === 0) continue;
        out.push({
          project: t.project, folder: t.folder, source: "deploy", kind: "host_drift", key: keyOf(h.name, `${t.project}:${t.env}`),
          title: `Host ${h.name} runs other images than ${t.project} ${t.env}`, detail: lines.join("\n"), severity: "normal",
          facts: { host: h.name, env: t.env, services: lines.length },
        });
      }
    }
    return out;
  }

  const readOpsState = (host: string): OpsState => {
    const v = d.ledger.getMeta(opsStateKey(host))?.value as OpsState | undefined;
    const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : undefined);
    return v && typeof v === "object" ? { cursor: num(v.cursor), head: num(v.head), ack: num(v.ack) } : {};
  };
  const writeOpsState = (host: string, st: OpsState, at: number): void => {
    d.ledger.setMeta(opsStateKey(host), Object.fromEntries(Object.entries(st).filter(([, x]) => x !== undefined)), at);
  };

  // Sequence numbers, not host clocks, decide what was seen: an op is answered by an acknowledgement when its seq is not
  // above the head the engine had seen at that moment. The engine's clock is never compared with the host's.
  function unknownOpDrafts(h: HostEntry, st: StatusData, now: number): AttentionDraft[] {
    const row = d.ledger.hostRow(h.name);
    const state = readOpsState(h.name);
    const logOps = d.issuedLogOps(h.name, 0);
    const unknown: string[] = [];
    const head = st.opsHead;
    if (head !== undefined && state.cursor !== undefined) {
      const cursor = state.cursor;
      const oldest = st.ops.reduce<number | undefined>((m, o) => (o.seq === undefined ? m : m === undefined ? o.seq : Math.min(m, o.seq)), undefined);
      // The window must reach back to the line after the last one judged. Anything else may hide an op: fail closed.
      const reaches = head === cursor
        || (head > cursor && st.opsFloor !== undefined && st.opsFloor <= cursor + 1
          && (!st.opsCut || (oldest !== undefined && oldest <= cursor + 1)));
      if (!reaches) unknown.push(`ops after seq ${cursor} are not in the status window (head ${head})`);
    }
    for (const o of st.ops) {
      if (state.ack !== undefined && o.seq !== undefined && o.seq <= state.ack) continue; // answered by the operator's acknowledgement
      if (o.verb === "logs") {
        if (!logOps.has(o.opId)) unknown.push(`${o.verb} ${o.opId}`);
      } else if ((JOB_VERBS as readonly string[]).includes(o.verb)) {
        const m = JOB_OP_RE.exec(o.opId);
        const issued = m ? d.ledger.deployById(Number(m[1]))?.ops?.includes(o.opId) === true : false;
        if (!issued) unknown.push(`${o.verb} ${o.opId}`);
      }
    }
    if (head !== undefined) writeOpsState(h.name, { ...state, head, ...(unknown.length === 0 ? { cursor: head } : {}) }, now);
    if (unknown.length === 0) return [];
    if (!row?.frozen) {
      d.ledger.freezeHost(h.name, `unknown host op: ${unknown[0]}`, now);
      d.ledger.recordEvent("host_unknown_op", { data: { host: h.name, ops: unknown.slice(0, 10) }, at: now });
      d.ledger.recordEvent("deploy_frozen", { data: { host: h.name, reason: "host_unknown_op" }, at: now });
    }
    return [hostDraft(h, "host_unknown_op", `Host ${h.name} ran an op the engine did not issue`, unknown.slice(0, 10).join("\n"), "high", undefined, { count: unknown.length })];
  }

  async function guarded(h: HostEntry, run: () => Promise<string>): Promise<string> {
    if (busy.has(h.name)) return `host ${h.name}: a check is already running`;
    busy.add(h.name);
    try {
      return await run();
    } catch (err) {
      return fail(h, err instanceof Error ? err.message : String(err));
    } finally {
      busy.delete(h.name);
    }
  }
  const remote = (name: string): HostEntry | undefined => {
    const h = d.registry.host(name);
    return h && !h.local && h.ssh ? h : undefined;
  };

  return {
    async tick(): Promise<void> {
      if (!d.cfg().enabled) return;
      for (const h of d.registry.hosts()) {
        if (h.local || !h.ssh || !d.ledger.hostRow(h.name)) continue; // consent: a host is read only after its first check
        await guarded(h, () => tickHost(h));
      }
    },
    async check(name: string): Promise<string> {
      const h = remote(name);
      if (!h) return `unknown host: ${name} (or it is local; nothing to check)`;
      if (!d.cfg().enabled) return "deploy is off; set deploy.enabled to check a host";
      if (!d.ledger.hostRow(h.name)) {
        d.ledger.ensureHostRow(h.name, h.env, d.now());
        d.ledger.recordEvent("host_first_check", { data: { host: h.name, env: h.env }, at: d.now() });
      }
      return guarded(h, () => tickHost(h));
    },
    acknowledge(name: string, by: string): string {
      const row = d.ledger.hostRow(name);
      if (!row) return `unknown host: ${name}`;
      const at = d.now();
      d.ledger.ackHost(name, by, at);
      // Everything the engine has seen so far is acknowledged; a line with a higher seq is new and is judged again.
      const seen = readOpsState(name).head;
      if (seen !== undefined) writeOpsState(name, { cursor: seen, head: seen, ack: seen }, at);
      d.ledger.recordEvent("host_acked", { data: { host: name, by }, at });
      if (row.frozen) d.ledger.recordEvent("deploy_unfrozen", { data: { host: name, by }, at });
      d.reconcile({ kinds: ["host_unknown_op"], host: name }, []);
      return `host ${name}: acknowledged by ${by}; deploys are allowed again`;
    },
  };
}
