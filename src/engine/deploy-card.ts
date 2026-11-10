/**
 * The deploy approval card (W5 T12, spec §3.14, §8.3, §10.1, ADR-0096). Pure: no I/O.
 * `cardText` is the Telegram text, `cardButtons` its taps, `parseCardCallback` reads a tap back, `cardView` is the
 * console's view model (catalogue keys and params, no English). Every sha, digest, number and date is an LTR isolate.
 */
import { ltrIsolate as ltr, stripControl } from "./bidi";
import type { DeployRow } from "./ledger";
import type { CompatEntry, DeployState } from "./deploy-types";
import { TELEGRAM_MAX } from "./format";
import { translator } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";

const t = translator(EN);

export type CardAction = "approve" | "reject" | "confirm" | "rollback" | "rollbackConfirm" | "keep" | "handled" | "retry";

/** One letter per action; the callback data is `dep:<letter>:<id>:<hash12>`. */
export const CARD_LETTERS: Record<CardAction, string> = {
  approve: "a", reject: "r", confirm: "c", rollback: "b", rollbackConfirm: "f", keep: "k", handled: "h", retry: "t",
};
const ACTION_BY_LETTER = new Map<string, CardAction>(
  (Object.entries(CARD_LETTERS) as Array<[CardAction, string]>).map(([a, l]) => [l, a]),
);
const BUTTON_LABEL: Record<CardAction, string> = {
  approve: "✅ Approve", reject: "✖ Reject", confirm: "⚠️ Confirm break-glass", rollback: "↩ Roll back app", rollbackConfirm: "⚠️ Confirm rollback",
  keep: "Keep", handled: "Handled by me", retry: "🔁 Retry rollback",
};
const HASH_LEN = 12;

/** Facts the row does not hold; the caller (the runner) supplies what it knows and the card leaves the rest out. */
export interface CardContext {
  commits?: number;       // commits on the branch since the live sha
  liveSince?: number;     // epoch ms the live sha went live
  checks?: number;        // checks that passed at the sha
  totalServices?: number; // services of the target (default: the previous digests, if known)
  startWithinMs?: number; // the start-by window after a tap
  armed?: boolean;        // a break-glass card whose Approve was tapped (Confirm is next)
}

export interface CardLine { key: string; params: Record<string, string | number | string[]> }
export interface DeployCardView {
  id: number; project: string; env: string; host: string; kind: string; state: DeployState; hash: string;
  breakGlass: boolean; lines: CardLine[]; buttons: Array<{ action: CardAction; key: string }>;
}

const MAX_ITEMS = 20;
const MAX_FIELD = 200;
const cap = (s: string, n = MAX_FIELD): string => { const t = stripControl(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const list = (xs: string[]): string[] => (xs.length > MAX_ITEMS ? [...xs.slice(0, MAX_ITEMS), `+${xs.length - MAX_ITEMS}`] : xs);
const hash12 = (row: DeployRow): string => row.manifestHash.slice(0, HASH_LEN);
const short = (sha: string): string => sha.slice(0, 7);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function day(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
/** "sha256:5b1e…c0d2" from "repo@sha256:<64 hex>" (any other form is cut to a short head). */
function shortDigest(ref: string): string {
  const m = /sha256:([0-9a-f]{64})$/.exec(ref);
  return m ? `sha256:${m[1]!.slice(0, 4)}…${m[1]!.slice(-4)}` : cap(ref.slice(ref.lastIndexOf("@") + 1), 24);
}

const BUTTONS_BY_STATE: Partial<Record<DeployState, CardAction[]>> = {
  proposed: ["approve", "reject"],
  needs_operator: ["rollback", "keep", "handled"],
  rollback_failed: ["retry", "handled"],
};
function actionsFor(row: DeployRow, ctx?: CardContext): CardAction[] {
  if (row.state === "proposed" && row.breakGlass && ctx?.armed) return ["confirm", "reject"];
  // "Roll back app" arms the rollback; "Confirm rollback" (spec 8.6) must follow within breakGlassConfirmMs.
  if (row.state === "needs_operator" && ctx?.armed) return ["rollback", "rollbackConfirm", "keep", "handled"];
  return BUTTONS_BY_STATE[row.state] ?? [];
}

export function cardButtons(row: DeployRow, ctx?: Pick<CardContext, "armed">): Array<Array<{ text: string; data: string }>> {
  const acts = actionsFor(row, ctx);
  if (acts.length === 0) return [];
  return [acts.map((a) => ({ text: BUTTON_LABEL[a], data: `dep:${CARD_LETTERS[a]}:${row.id}:${hash12(row)}` }))];
}

export function parseCardCallback(data: string): { action: CardAction; id: number; hash: string } | undefined {
  if (data.length > 64) return undefined;
  const m = /^dep:([a-z]):([1-9]\d{0,14}):([0-9a-f]{12})$/.exec(data);
  if (!m) return undefined;
  const action = ACTION_BY_LETTER.get(m[1]!);
  const id = Number(m[2]);
  if (!action || !Number.isSafeInteger(id)) return undefined;
  return { action, id, hash: m[3]! };
}

interface Facts {
  fromSha?: string; toSha: string; services: string[]; total?: number; images: Array<[string, string]>; verified: boolean;
  migrations: number; compat: string; backup: boolean; autoRollback: boolean; prodConfig: string[]; windows: number; windowMin: number;
}
function facts(row: DeployRow, ctx?: CardContext): Facts {
  const m = row.manifest;
  const total = ctx?.totalServices ?? (row.prevDigests ? Object.keys(row.prevDigests).length : undefined);
  return {
    fromSha: m.prevSha ?? row.prevSha, toSha: m.sha, services: list(m.services), total,
    images: list(m.services).filter((s) => m.images[s]).map((s) => [s, shortDigest(m.images[s]!)]),
    verified: !("pending" in m.evidence),
    migrations: m.migrations.length, compat: m.compat, backup: m.backup, autoRollback: m.autoRollback,
    prodConfig: list(m.prodConfigChanged), windows: m.verify.windows, windowMin: Math.round(m.verify.windowMs / 60_000),
  };
}

const GAP_WORDS: Record<string, string> = { unchecked: "not checked (no contract checks)", unavailable: "not checked (could not run)" };
/** "Compatibility in production: shop-web ✓ · reports ✓ · shop-app not checked (no contract checks)"; only `pass` gets a tick. */
function compatLine(m: { compatibility?: CompatEntry[] }): string | undefined {
  const c = m.compatibility;
  if (!c || c.length === 0) return undefined;
  const env = c[0]!.env;
  const items = list(c.map((e) => `${cap(e.project, 60)} ${e.result === "pass" ? "✓" : e.result === "fail" ? "✗ failed" : GAP_WORDS[e.result] ?? "not checked"}`));
  return `Compatibility in ${env === "prod" ? "production" : env}: ${items.join(" · ")}`;
}

export function cardText(row: DeployRow, _now: number, ctx?: CardContext): string {
  const m = row.manifest;
  const f = facts(row, ctx);
  const out: string[] = [];
  const head = m.kind === "rollback" ? "↩ Roll back" : "🚀 Deploy";
  if (row.breakGlass || m.breakGlass) out.push("⚠️ BREAK-GLASS");
  out.push(`${head} ${cap(row.project, 60)} → ${row.env} (${cap(row.host, 60)}) · ${ltr(`#${row.id}`)}`);
  if (m.breakGlass) {
    out.push(`Reason: ${cap(m.breakGlass.reason)}`);
    out.push(`Skipped checks: ${m.breakGlass.skips.length ? list(m.breakGlass.skips.map((s) => cap(s, 60))).join(", ") : "none"}`);
  }
  if (m.firstNeoDeploy) {
    out.push(`First deploy by Neo: the running images become the previous version.`);
    out.push(`To ${ltr(short(f.toSha))}${ctx?.commits !== undefined ? ` · ${ltr(ctx.commits)} commits on ${cap(m.fromBranch ?? "main", 60)}` : ""}`);
  } else {
    const since = ctx?.liveSince !== undefined ? ` (live since ${ltr(day(ctx.liveSince))})` : "";
    const commits = ctx?.commits !== undefined ? ` · ${ltr(ctx.commits)} commits on ${cap(m.fromBranch ?? "main", 60)}` : "";
    out.push(`From ${f.fromSha ? ltr(short(f.fromSha)) : "unknown"}${since} to ${ltr(short(f.toSha))}${commits}`);
  }
  if (ctx?.checks !== undefined) out.push(`Checks passed at ${ltr(short(f.toSha))} (${ltr(ctx.checks)} checks, the accepted policy)`);
  const of = f.total !== undefined ? ` (${ltr(f.services.length)} of ${ltr(f.total)})` : "";
  out.push(`Services: ${f.services.join(", ")}${of}`);
  if (f.images.length) {
    out.push(`Images: ${f.images.map(([s, d]) => `${s} ${ltr(d)}`).join(" · ")}${f.verified ? ` — built from ${ltr(short(f.toSha))} ✓` : ""}`);
  }
  const cl = compatLine(m);
  if (cl) out.push(cl);
  out.push(dbLine(f));
  out.push(`Production config changed: ${f.prodConfig.length ? f.prodConfig.map((p) => cap(p, 80)).join(", ") : "none"}`);
  out.push(`After the switch: ${ltr(f.windows)} health windows of ${ltr(f.windowMin)} min`);
  const by = row.threadId !== undefined ? ` (thread ${ltr(row.threadId)})` : "";
  const inc = m.cause?.incidentId !== undefined ? ` (incident ${ltr(`#${m.cause.incidentId}`)})` : "";
  out.push(`Proposed by ${cap(row.proposedBy, 60)}${by}: "${cap(m.reason)}"${inc}`);
  if (row.state === "proposed" && ctx?.startWithinMs !== undefined) {
    out.push(ctx.startWithinMs === 0 ? t("deploy.card.noStartDeadline")
      : t("deploy.card.startBy", { minutes: ltr(Math.round(ctx.startWithinMs / 60_000)) }));
  }
  if (row.state !== "proposed") out.push(`State: ${row.state}${row.step ? ` (${row.step})` : ""}`);
  const text = out.join("\n");
  return text.length <= TELEGRAM_MAX ? text : `${text.slice(0, TELEGRAM_MAX - 1)}…`;
}

/** Every automatic effect of the deploy on the database, in plain words: the backup, and whether Neo rolls back alone. */
function dbLine(f: Facts): string {
  const backup = f.backup ? " A backup runs first." : "";
  const rollback = f.autoRollback ? " Neo rolls back by itself if the checks fail." : " Neo will NOT roll back by itself.";
  if (f.migrations === 0) {
    // No migration file is listed. "unknown" means the engine could not compare versions (a first deploy): it cannot tell.
    if (f.compat === "unknown") return `Database: compatibility unknown, no earlier version to compare, treated as forward-only.${backup}${rollback}`;
    return `Database: no migrations.${backup}${rollback}`;
  }
  const kind = f.compat === "backward" ? "backward-compatible" : f.compat === "unknown" ? "compatibility unknown, treated as forward-only" : "forward-only";
  return `Database: ${ltr(f.migrations)} migrations, ${kind}.${backup}${rollback}`;
}

export function cardView(row: DeployRow, _now: number, ctx?: CardContext): DeployCardView {
  const m = row.manifest;
  const f = facts(row, ctx);
  const lines: CardLine[] = [];
  const add = (key: string, params: CardLine["params"] = {}): void => void lines.push({ key: `deploy.card.${key}`, params });
  if (row.breakGlass || m.breakGlass) add("breakGlass");
  add(m.kind === "rollback" ? "titleRollback" : "title", { project: row.project, env: row.env, host: row.host, id: row.id });
  if (m.breakGlass) add("breakGlassDetail", { reason: cap(m.breakGlass.reason), skips: list(m.breakGlass.skips.map((s) => cap(s, 60))) });
  if (m.firstNeoDeploy) add("firstDeploy");
  add("fromTo", { from: f.fromSha ? short(f.fromSha) : "", to: short(f.toSha),
    ...(ctx?.liveSince !== undefined ? { liveSince: day(ctx.liveSince) } : {}),
    ...(ctx?.commits !== undefined ? { commits: ctx.commits } : {}), branch: m.fromBranch ?? "main" });
  if (ctx?.checks !== undefined) add("checks", { sha: short(f.toSha), count: ctx.checks });
  add("services", { services: f.services, count: f.services.length, ...(f.total !== undefined ? { total: f.total } : {}) });
  if (f.images.length) add("images", { images: f.images.map(([s, d]) => `${s} ${d}`), sha: short(f.toSha), verified: f.verified ? 1 : 0 });
  if (m.compatibility && m.compatibility.length > 0) {
    const names = (r: CompatEntry["result"][]) => list(m.compatibility!.filter((e) => r.includes(e.result)).map((e) => cap(e.project, 60)));
    add("compatLine", { env: m.compatibility[0]!.env, ok: names(["pass"]), failed: names(["fail"]), unchecked: names(["unchecked"]), unavailable: names(["unavailable"]) });
  }
  add("database", { migrations: f.migrations, compat: f.compat, backup: f.backup ? 1 : 0, autoRollback: f.autoRollback ? 1 : 0 });
  add("prodConfig", { files: f.prodConfig });
  add("windows", { windows: f.windows, minutes: f.windowMin });
  add("proposedBy", { by: cap(row.proposedBy, 60), reason: cap(m.reason),
    ...(row.threadId !== undefined ? { thread: row.threadId } : {}),
    ...(m.cause?.incidentId !== undefined ? { incident: m.cause.incidentId } : {}) });
  if (row.state === "proposed" && ctx?.startWithinMs !== undefined) {
    if (ctx.startWithinMs === 0) add("noStartDeadline");
    else add("startBy", { minutes: Math.round(ctx.startWithinMs / 60_000) });
  }
  if (row.state !== "proposed") add("state", { state: row.state, ...(row.step ? { step: row.step } : {}) });
  return {
    id: row.id, project: row.project, env: row.env, host: row.host, kind: m.kind, state: row.state, hash: hash12(row),
    breakGlass: !!(row.breakGlass || m.breakGlass), lines,
    buttons: actionsFor(row, ctx).map((a) => ({ action: a, key: `deploy.card.button.${a}` })),
  };
}
