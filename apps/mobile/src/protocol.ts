import type { Challenge, MobileDecision, MobileEvidence, MobileProject, MobileView, Paired } from "../../../contracts/ui.ts";
import { serverOrigin } from "./privacy.ts";

export type Session = Paired & { origin: string };
export type Transport = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "redirected" | "url" | "text" | "headers">>;
export type Issue = "offline" | "invalidPair" | "expired" | "stale" | "auth" | "storage" | "unavailable" | "unknownResult";
export class Refusal extends Error {
  readonly issue: Issue;
  constructor(issue: Issue) { super(issue); this.issue = issue; }
}

function fields(v: unknown, keys: string): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(key => keys.split(" ").includes(key));
}

const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= 512 &&
  !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v);
const id = (v: unknown): v is string => text(v) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v);
const secret = (v: unknown) => text(v) && /^[A-Za-z0-9_-]{43}$/.test(v);
const sha = (v: unknown): v is string => text(v) && /^[a-f0-9]{40}$/.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const expiry = (v: unknown, now: number, ttl: number) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > now && v <= now + ttl + 30_000;

export function pairing(v: unknown, now: number): v is Paired {
  return fields(v, "token expiresAt") && secret(v.token) && expiry(v.expiresAt, now, 900_000);
}

export function restore(encoded: string, now: number): Session | null {
  try {
    const value: unknown = JSON.parse(encoded);
    if (!fields(value, "origin token expiresAt")) return null;
    const { origin, ...session } = value;
    if (typeof origin === "string" && origin === serverOrigin(origin) && pairing(session, now)) return { origin, ...session };
  } catch { /* Corrupt credentials are dropped, never logged. */ }
  return null;
}

function project(v: unknown): v is MobileProject {
  return fields(v, "name health revision queued passed failed clients") && id(v.name) &&
    text(v.health) && ["ok", "attention", "down", "unknown"].includes(v.health) &&
    (v.revision === undefined || sha(v.revision)) &&
    count(v.queued) && count(v.passed) && count(v.failed) &&
    Array.isArray(v.clients) && v.clients.length <= 100 && v.clients.every(id);
}

function decision(v: unknown): v is MobileDecision {
  // No arbitrary kinds, redirect targets or executable action fields on this wire.
  return fields(v, "id question options stamp") && text(v.id) && /^[A-Za-z0-9_-]{1,100}$/.test(v.id) && text(v.question) &&
    Array.isArray(v.options) && v.options.length >= 2 && v.options.length <= 10 && v.options.every(text) &&
    new Set(v.options).size === v.options.length && text(v.stamp) && /^[a-f0-9]{64}$/.test(v.stamp);
}

function evidence(v: unknown, p: MobileProject): v is MobileEvidence {
  if (!fields(v, "target result failedChecks verification checkedAt diff") || v.target !== "dev" ||
      !Array.isArray(v.failedChecks) || v.failedChecks.length > Math.min(8, p.failed) ||
      !v.failedChecks.every(label => text(label) && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _()-]{0,119}$/u.test(label))) return false;
  if (v.verification === undefined) {
    return v.checkedAt === undefined && v.diff === undefined && v.result === "unavailable" && !v.failedChecks.length;
  }
  if (!p.revision || !count(v.verification) || !v.verification || !count(v.checkedAt) ||
      !text(v.result) || !["pass", "fail", "blocked", "unavailable"].includes(v.result)) return false;
  const diff = v.diff;
  return diff === undefined || (fields(diff, "base files added removed binary") && sha(diff.base) &&
    count(diff.files) && count(diff.added) && count(diff.removed) && count(diff.binary) && diff.binary <= diff.files);
}

function sameEvidence(a: MobileEvidence, b: MobileEvidence) {
  return a.target === b.target && a.result === b.result && a.verification === b.verification &&
    a.checkedAt === b.checkedAt && a.failedChecks.length === b.failedChecks.length &&
    a.failedChecks.every((name, i) => name === b.failedChecks[i]) && a.diff?.base === b.diff?.base &&
    a.diff?.files === b.diff?.files && a.diff?.added === b.diff?.added && a.diff?.removed === b.diff?.removed &&
    a.diff?.binary === b.diff?.binary;
}

export function inbox(v: unknown, session: Session, now: number): v is MobileView {
  return fields(v, "v project evidence decisions expiresAt") && v.v === 2 && project(v.project) &&
    evidence(v.evidence, v.project) &&
    Array.isArray(v.decisions) && v.decisions.length <= 20 && (!v.decisions.length || !!v.project.revision) && v.decisions.every(decision) &&
    new Set(v.decisions.map(d => d.id)).size === v.decisions.length &&
    v.expiresAt === session.expiresAt && session.expiresAt > now;
}

export function matches(v: unknown, view: MobileView, item: MobileDecision, option: number, now: number): v is Challenge {
  const p = view.project;
  return fields(v, "challenge id option stamp scope evidence expiresAt project revision question answer failed") && secret(v.challenge) &&
    v.scope === "answer" && v.id === item.id && v.stamp === item.stamp && v.option === option &&
    evidence(v.evidence, p) && sameEvidence(v.evidence, view.evidence) && sha(v.revision) &&
    count(v.expiresAt) && v.expiresAt <= view.expiresAt &&
    expiry(v.expiresAt, now, 60_000) && v.project === p.name && v.revision === p.revision && v.failed === p.failed &&
    v.question === item.question && text(v.answer) && v.answer === item.options[option];
}

export function sameDecision(after: MobileView, before: MobileView, item: MobileDecision): boolean {
  const a = after.project, b = before.project;
  const current = after.decisions.find(d => d.id === item.id);
  return sameEvidence(after.evidence, before.evidence) && a.queued === b.queued && a.clients.length === b.clients.length &&
    a.clients.every((client,i) => client === b.clients[i]) && a.name === b.name && a.revision === b.revision && a.health === b.health && a.failed === b.failed &&
    a.passed === b.passed && current?.stamp === item.stamp && current.question === item.question &&
    current.options.length === item.options.length && current.options.every((o, i) => o === item.options[i]);
}

export const acknowledged = (v: unknown) => fields(v, "ok") && v.ok === true;

type Request =
  | { path: "pair"; origin: string; body: { code: string } }
  | { path: "view"; session: Session }
  | { path: "challenge"; session: Session; body: { id: string; stamp: string; option: number } }
  | { path: "answer"; session: Session; body: { challenge: string } }
  | { path: "disconnect"; session: Session; body: Record<string, never> };

export async function exchange(fetch: Transport, req: Request, signal: AbortSignal): Promise<unknown> {
  const origin = req.path === "pair" ? req.origin : req.session.origin;
  const url = origin + "/companion/" + req.path;
  if (signal.aborted || serverOrigin(origin) !== origin) throw new Refusal("unavailable");
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener("abort", stop);
  const timer = setTimeout(stop, 12_000);
  try {
    const response = await fetch(url, {
      credentials: "omit", redirect: "error", signal: controller.signal,
      method: req.path === "view" ? "GET" : "POST",
      ...("body" in req ? { body: JSON.stringify(req.body) } : {}),
      headers: {
        Accept: "application/json", "Cache-Control": "no-store",
        ...(req.path === "view" ? {} : { "Content-Type": "application/json" }),
        ...(req.path === "pair" ? {} : { Authorization: "Bearer " + req.session.token }),
      },
    });
    if (response.redirected || response.url !== url) throw new Refusal("unavailable");
    if (response.status === 401 || response.status === 403) throw new Refusal(req.path === "pair" ? "invalidPair" : "expired");
    if (response.status === 409) throw new Refusal("stale");
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
        Number(response.headers.get("content-length")) > 262_144) throw new Refusal("unavailable");
    const payload = await response.text();
    if (controller.signal.aborted || payload.length > 262_144) throw new Refusal("unavailable");
    return JSON.parse(payload);
  } catch (e) {
    // A server error or malformed response can follow a recorded decision.
    // Preserve explicit denials, but never infer rejection from a broken reply.
    if (e instanceof Refusal && (req.path !== "answer" || e.issue !== "unavailable")) throw e;
    throw new Refusal(req.path === "answer" ? "unknownResult" : "unavailable");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
