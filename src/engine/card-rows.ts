// The rules behind a posted list row (ADR-0102, spec §6.2): which rows of a Telegram message survive a change and what
// buttons each carries now, the rows a digest records, and the daily prune of the journal and the posts. Pure over the
// ledger: a surface draws what this says and holds no rule of its own.
import type { CardsCfg } from "../config";
import type { CardPostRow, Ledger } from "./ledger";
import { attentionActions } from "./attention-actions";
import { attentionStamp } from "./card-actions";

const DAY_MS = 86_400_000;

/** One row of a posted message as it should read now. */
export interface RowNow { row: number; subject: string; actions: string[]; stamp?: string }

/** The rows an attention digest records: one per item, the item's buttons in order. */
export function digestPostRows(buttons: Array<{ id: number; actions: string[] }>): Array<{ subject: string; actions: string[] }> {
  return buttons.map((b) => ({ subject: `att:${b.id}`, actions: b.actions }));
}

/** The attention rows of one posted message that still have buttons: an item that is gone, resolved or snoozed loses its
 *  row; the others keep the actions they were posted with that the item still offers, with the stamp they carry now. A
 *  row already settled stays gone. Rows of other subjects are not attention rows and are not returned. */
export function attentionRowsNow(
  ledger: Pick<Ledger, "attentionById" | "lastAppliedCardAction">,
  rows: CardPostRow[],
  now: number,
): RowNow[] {
  const out: RowNow[] = [];
  for (const r of rows) {
    if (r.settledAt !== undefined || !r.subject.startsWith("att:")) continue;
    const id = Number(r.subject.slice(4));
    const item = Number.isInteger(id) ? ledger.attentionById(id) : undefined;
    if (!item || item.resolvedAt !== undefined || (item.snoozedUntil !== undefined && item.snoozedUntil > now)) continue;
    const offered = new Set<string>(attentionActions(item));
    const actions = r.actions.filter((a) => offered.has(a));
    if (actions.length === 0) continue;
    out.push({ row: r.row, subject: r.subject, actions, stamp: attentionStamp(item, ledger.lastAppliedCardAction(r.subject)?.id ?? 0, now) });
  }
  return out;
}

/** The housekeeping of Task 6, at most once a day (meta key `cards:pruned`): the journal older than `journalKeepDays` and
 *  the posts older than `postsKeepDays` go. Returns the counts, or undefined when today's run was already done. */
export function pruneCards(
  ledger: Pick<Ledger, "getMeta" | "setMeta" | "pruneCardActions" | "pruneCardPosts">,
  cfg: CardsCfg,
  now: number,
): { journal: number; posts: number } | undefined {
  const last = ledger.getMeta("cards:pruned");
  if (last && now - last.updatedAt < DAY_MS) return undefined;
  const result = { journal: ledger.pruneCardActions(now - cfg.journalKeepDays * DAY_MS), posts: ledger.pruneCardPosts(now - cfg.postsKeepDays * DAY_MS) };
  ledger.setMeta("cards:pruned", result, now);
  return result;
}
