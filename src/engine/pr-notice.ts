/**
 * The merge notice (ADR-0097, spec §9): one line when a linked PR merges or closes.
 *
 * `applyEnd` (pr-links.ts) claims the notice in the state-change transaction. `sendNotice` then posts one line
 * with the configured priority and marks it sent, or releases the claim so the next sync sends it. A restart
 * between the claim and the send is repaired by `resendClaimed` at boot (the one case that can repeat a line).
 * Text comes from the `pr.notice.*` catalogue keys; in Arabic every number is an LTR isolate.
 */
import EN from "../frontends/web/locales/en/console.json";
import { ltrIsolate } from "./bidi";
import { engineText, type Catalogue } from "./engine-decisions";
import { faults } from "./fault";
import type { Ledger } from "./ledger";
import type { PrCfg } from "./pr-cfg";
import type { PrLink } from "./pr-types";
import type { Priority } from "./priority";

const HOUR_MS = 3_600_000;

export interface NoticeDeps {
  ledger: Ledger;
  cfg: () => PrCfg;
  /** Posts one line; true = it was sent. */
  post: (text: string, priority: Priority) => Promise<boolean>;
  /** The catalogue of the notice text. Default: the console's EN catalogue (the Decisions channel is EN). */
  catalogue?: Catalogue;
  now: () => number;
}

/** What the notice says besides the link itself. `verdict`, when given, replaces the "ready" word. */
export interface NoticeFacts { verdict?: string; readyAt?: number; rounds: number }

const hoursText = (ms: number): string => {
  const h = Math.round((ms / HOUR_MS) * 10) / 10;
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
};

/** "PR merged: mirshad#12 "<title>" — todo #456 (ready), 2 rounds, 5 h from ready to merge." An adopted link has no
 *  todo part; a closed PR has no merge time; zero rounds say nothing. `opts.isolate` wraps each number as LTR. */
export function noticeText(link: PrLink, f: NoticeFacts, cat: Catalogue, opts: { isolate?: boolean } = {}): string {
  const iso = (v: string | number): string => (opts.isolate ? ltrIsolate(v) : String(v));
  const t = (key: string, facts: Record<string, string | number> = {}): string => engineText(cat, `pr.notice.${key}`, facts);
  const merged = link.state === "merged";
  const base = t(merged ? "merged" : "closed", { ref: iso(`${link.project}#${link.number}`), title: link.title });
  const parts: string[] = [];
  if (link.todoId !== undefined) {
    const ready = f.readyAt !== undefined || f.verdict !== undefined;
    parts.push(t(ready ? "todoReady" : "todo", { todo: iso(link.todoId) }));
  }
  if (f.rounds > 0) parts.push(t(f.rounds === 1 ? "rounds_one" : "rounds_other", { n: iso(f.rounds) }));
  if (merged && f.readyAt !== undefined && link.mergedAt !== undefined && link.mergedAt >= f.readyAt) {
    parts.push(t("ready", { hours: iso(hoursText(link.mergedAt - f.readyAt)) }));
  }
  return `${base}${parts.length ? `${t("dash")}${parts.join(t("sep"))}` : ""}${t("end")}`;
}

/** "Ready" = the end of the newest todo of the link (origin and rounds) that ended `done` before the merge. */
function readyAtOf(ledger: Ledger, link: PrLink): number | undefined {
  if (link.state !== "merged" || link.mergedAt === undefined) return undefined;
  const todos = [link.todoId !== undefined ? ledger.todoById(link.todoId) : undefined];
  for (let r = 1; r <= link.rounds; r++) todos.push(ledger.todoForRound(link.id, r));
  const ends = todos.flatMap((x) => (x && x.status === "done" && x.endedAt !== undefined && x.endedAt <= link.mergedAt! ? [x.endedAt] : []));
  return ends.length ? Math.max(...ends) : undefined;
}

/** Post the link's notice (the claim is already held) and mark it sent; a false or thrown post releases the claim. */
export async function sendNotice(d: NoticeDeps, link: PrLink): Promise<boolean> {
  let sent = false;
  try {
    const readyAt = readyAtOf(d.ledger, link);
    const text = noticeText(link, { rounds: link.rounds, ...(readyAt !== undefined ? { readyAt } : {}) }, d.catalogue ?? (EN as Catalogue));
    sent = await d.post(text, d.cfg().notice.priority);
  } catch (e) {
    faults.report("prNotice.send", e, { linkId: link.id });
  }
  if (sent) d.ledger.markNoticeSent(link.id, d.now());
  else d.ledger.clearNoticeClaim(link.id);
  return sent;
}

/** Boot: every claimed, unsent notice is sent again. The count of the ones that went out. */
export async function resendClaimed(d: NoticeDeps): Promise<number> {
  let n = 0;
  for (const l of d.ledger.unsentNotices()) if (await sendNotice(d, l)) n++;
  return n;
}
