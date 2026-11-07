/**
 * PR links (ADR-0097, spec §3.3, §4): the link rule, the link sync and adoption.
 *
 * A PR is owned by the work that made it: an open PR whose commits include the end HEAD of a Neo order of the same
 * project (orders record their run heads, `run-heads.ts`) is linked to that order's todo, session and thread. The
 * link is made from a commit list, never from ancestry, and never from a customer-lineage order (history firewall,
 * ADR-0067 D7). Neo only READS GitHub here (`pr view`, `repo view`); it never writes.
 *
 * Fail closed: a read that fails changes nothing, and nothing is linked from a failed or partial read. The notice
 * is sent by the caller's `notice` (T15) after the state change commits; a failed or thrown send clears the claim.
 */
import type { Ledger } from "./ledger";
import type { GitRead } from "./git-read";
import type { PrCfg } from "./pr-cfg";
import { PR_LIST_FIELDS, isDependencyPr, parsePrEnd, parsePrList } from "./pr-facts";
import type { OwnerCandidate, PrEnd, PrFacts, PrLink } from "./pr-types";
import { orderVerdict } from "./history/firewall";
import { SOURCES_DEFAULTS } from "./history/defaults";
import { faults } from "./fault";

/** The newest candidate of `project` whose head is one of the PR's commits. An order with no todo has project ""
 *  and is matched on the scanned `folder` instead. Pure. */
export function pickOwner(
  prCommits: readonly string[], candidates: readonly OwnerCandidate[], project: string, folder?: string,
): OwnerCandidate | undefined {
  const heads = new Set(prCommits);
  let best: OwnerCandidate | undefined;
  for (const c of candidates) {
    if (!heads.has(c.headSha)) continue;
    const mine = c.project === project || (c.project === "" && folder !== undefined && c.folder === folder);
    if (!mine) continue;
    if (!best || c.at > best.at) best = c;
  }
  return best;
}

export interface LinkSyncDeps {
  ledger: Ledger;
  read: GitRead;
  cfg: () => PrCfg;
  now: () => number;
  /** Customer-lineage check: the subset of `orderIds` that may own a PR. Default: the history firewall over the ledger. */
  allowed?: (orderIds: string[]) => Set<string>;
  /** Send the merge notice (T15 supplies the real one). True = sent. */
  notice: (link: PrLink) => Promise<boolean>;
  /** Root an operator thread for an adopted PR (`trace.root`); its id, or undefined when none could be made. */
  rootThread?: (p: { title: string; project: string; folder: string }) => number | undefined;
}

/** The orders of `ids` whose lineage the history firewall accepts. */
export function firewallAllowed(ledger: Ledger, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const lin = ledger.historyLineage(ids, { maxDepth: SOURCES_DEFAULTS.lineageDepth });
  return new Set(ids.filter((id) => orderVerdict(lin.get(id)).verdict === "ok"));
}

/** Did the order make commits of its own that are on the PR (spec §4.2)? Its end HEAD being a PR commit is not
 *  enough: an order that only checked out or merged a branch ends on a commit it did not make. Own = a non-merge
 *  commit in `base..head`, committed after the order started and in the PR's commit list. A failed read says no. */
async function madeOwnCommits(read: GitRead, c: OwnerCandidate, prShas: readonly string[]): Promise<boolean> {
  const r = await read.git(c.folder, ["log", "--no-merges", "--format=%H %ct", `${c.baseSha}..${c.headSha}`]);
  if (!r.ok) return false;
  const inPr = new Set(prShas);
  return r.out.split("\n").some((line) => {
    const [sha, ct] = line.trim().split(" ");
    const at = Number(ct) * 1000;
    return !!sha && inPr.has(sha) && Number.isFinite(at) && at >= c.startedAt;
  });
}

function parseCommits(out: string): string[] | undefined {
  try {
    const j = JSON.parse(out) as { commits?: unknown };
    if (!Array.isArray(j.commits)) return undefined;
    return j.commits.flatMap((c) => (c && typeof c === "object" && typeof (c as { oid?: unknown }).oid === "string" ? [(c as { oid: string }).oid] : []));
  } catch {
    return undefined;
  }
}

const stamp = (iso: string | undefined, fallback: number): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : fallback;
};

/** End a link: the state change and the notice claim commit together; then the notice is sent. True when the link ended. */
export async function applyEnd(d: Pick<LinkSyncDeps, "ledger" | "now" | "notice">, link: PrLink, end: PrEnd): Promise<boolean> {
  if (end.state === "OPEN") return false;
  const { ledger } = d;
  const at = d.now();
  let claimed = false;
  const ended = ledger.transaction(() => {
    const cur = ledger.prLinkById(link.id);
    if (!cur || (cur.state !== "open" && cur.state !== "paused")) return false;
    ledger.updatePrLink(link.id, end.state === "MERGED"
      ? { state: "merged", mergedAt: stamp(end.mergedAt, at), ...(end.mergeSha ? { mergeSha: end.mergeSha } : {}) }
      : { state: "closed", closedAt: stamp(end.closedAt, at) }, at);
    claimed = ledger.claimNotice(link.id, at);
    return true;
  });
  if (!ended) return false;
  if (claimed) await sendClaimed(d, link.id);
  return true;
}

/** Send the notice of a claimed link; a false or thrown send releases the claim so the next sync retries. */
async function sendClaimed(d: Pick<LinkSyncDeps, "ledger" | "now" | "notice">, id: number): Promise<void> {
  const fresh = d.ledger.prLinkById(id);
  if (!fresh) return;
  let sent = false;
  try {
    sent = await d.notice(fresh);
  } catch (e) {
    faults.report("prLinks.notice", e, { linkId: id });
  }
  if (sent) d.ledger.markNoticeSent(id, d.now());
  else d.ledger.clearNoticeClaim(id);
}

export async function syncLinks(
  d: LinkSyncDeps, i: { folder: string; project: string; repo: string; open: PrFacts[] },
): Promise<{ linked: number[]; ended: number[]; errors: string[] }> {
  const out = { linked: [] as number[], ended: [] as number[], errors: [] as string[] };
  const cfg = d.cfg();
  if (!cfg.links.enabled) return out;
  const { ledger } = d;
  const at = d.now();
  const openNumbers = new Set(i.open.map((p) => p.number));

  // Steps 1 and 3 of §4.4: refresh a known link, reopen an ended one, link the unknown.
  for (const p of i.open) {
    const known = ledger.prLinkByPr(i.repo, p.number);
    if (known) {
      if (known.state === "forgotten") continue;
      if (known.state === "merged" || known.state === "closed") {
        // The open list may be stale (the gate can have ended the PR since it was read): the PR's own state is read
        // again, and an ended or unreadable PR is never reopened, so its notice cannot go out twice.
        const again = await d.read.gh(i.folder, ["pr", "view", String(p.number), "--json", "state,mergedAt,closedAt,mergeCommit"]);
        let now: PrEnd | undefined;
        if (again.ok) { try { now = parsePrEnd(JSON.parse(again.out)); } catch { now = undefined; } }
        if (!now) { out.errors.push(`#${p.number}: state not readable before reopening${again.err ? ` (${again.err})` : ""}`); continue; }
        if (now.state !== "OPEN") continue;
        const cur = ledger.prLinkById(known.id);
        if (!cur || (cur.state !== "merged" && cur.state !== "closed")) continue;
        ledger.updatePrLink(known.id, {
          state: "open", mergedAt: null, closedAt: null, mergeSha: null, noticeClaimedAt: null, noticeSentAt: null,
          title: p.title, url: p.url, headBranch: p.headBranch, baseBranch: p.baseBranch, headSha: p.headSha || null,
        }, at);
      } else {
        ledger.updatePrLink(known.id, {
          title: p.title, url: p.url, headBranch: p.headBranch, baseBranch: p.baseBranch, ...(p.headSha ? { headSha: p.headSha } : {}),
        }, at);
      }
      continue;
    }
    if (p.isFork || isDependencyPr(p, cfg.deps)) continue;
    const r = await d.read.gh(i.folder, ["pr", "view", String(p.number), "--json", "commits"]);
    const shas = r.ok ? parseCommits(r.out) : undefined;
    if (!shas) { out.errors.push(`#${p.number}: commits not readable${r.err ? ` (${r.err})` : ""}`); continue; }
    const cands = ledger.ordersByHeads(shas);
    const mine = cands.filter((c) => c.project === i.project || (c.project === "" && c.folder === i.folder));
    const ids = [...new Set(mine.map((c) => c.orderId))];
    const ok = (d.allowed ?? ((x: string[]) => firewallAllowed(ledger, x)))(ids);
    const eligible: OwnerCandidate[] = [];
    for (const c of mine) if (ok.has(c.orderId) && c.headSha && shas.includes(c.headSha) && await madeOwnCommits(d.read, c, shas)) eligible.push(c);
    const owner = pickOwner(shas, eligible, i.project, i.folder);
    if (!owner) continue;
    const link = ledger.upsertPrLink({
      repo: i.repo, number: p.number, project: i.project, folder: i.folder, origin: "agent", title: p.title, url: p.url,
      headBranch: p.headBranch, baseBranch: p.baseBranch, ...(p.headSha ? { headSha: p.headSha } : {}),
      orderId: owner.orderId, ...(owner.todoId !== undefined ? { todoId: owner.todoId } : {}),
      ...(owner.sdkSessionId ? { sdkSessionId: owner.sdkSessionId } : {}), ...(owner.sdkProvider ? { sdkProvider: owner.sdkProvider } : {}),
      ...(owner.threadId !== undefined ? { threadId: owner.threadId } : {}),
    }, at);
    out.linked.push(link.id);
  }

  // Step 2 of §4.4: a live link whose PR left the open list is read once.
  for (const l of ledger.prLinks({}).filter((x) => x.repo === i.repo && (x.state === "open" || x.state === "paused") && !openNumbers.has(x.number))) {
    const r = await d.read.gh(i.folder, ["pr", "view", String(l.number), "--json", "state,mergedAt,closedAt,mergeCommit"]);
    let end: PrEnd | undefined;
    if (r.ok) { try { end = parsePrEnd(JSON.parse(r.out)); } catch { end = undefined; } }
    if (!end) { out.errors.push(`#${l.number}: end state not readable${r.err ? ` (${r.err})` : ""}`); continue; }
    if (await applyEnd(d, l, end)) out.ended.push(l.id);
  }

  // A notice whose send failed (claim cleared, never sent) is retried here.
  for (const l of ledger.prLinks({}).filter((x) => x.repo === i.repo && (x.state === "merged" || x.state === "closed") && x.noticeSentAt === undefined && x.noticeClaimedAt === undefined)) {
    if (ledger.claimNotice(l.id, at)) await sendClaimed(d, l.id);
  }
  return out;
}

/** Adopt a PR by hand (`/pr adopt`, the Watch action): owner = the project only. Refused, with the reason, for a
 *  fork, a dependency PR, a PR the read cannot find and when links are off; a linked PR answers with its link. */
export async function adoptPr(
  d: LinkSyncDeps, i: { project: string; folder: string; number: number },
): Promise<{ ok: true; link: PrLink } | { ok: false; reason: "links_off" | "repo_unreadable" | "not_found" | "fork" | "dependency" }> {
  const cfg = d.cfg();
  if (!cfg.links.enabled) return { ok: false, reason: "links_off" };
  const rr = await d.read.gh(i.folder, ["repo", "view", "--json", "nameWithOwner"]);
  let repo: string | undefined;
  if (rr.ok) { try { const n = (JSON.parse(rr.out) as { nameWithOwner?: unknown }).nameWithOwner; repo = typeof n === "string" && n ? n : undefined; } catch { repo = undefined; } }
  if (!repo) return { ok: false, reason: "repo_unreadable" };
  const existing = d.ledger.prLinkByPr(repo, i.number);
  if (existing) {
    if (existing.state === "forgotten") d.ledger.updatePrLink(existing.id, { state: "open", pausedReason: null }, d.now());
    return { ok: true, link: d.ledger.prLinkById(existing.id)! };
  }
  const pv = await d.read.gh(i.folder, ["pr", "view", String(i.number), "--json", PR_LIST_FIELDS]);
  let p: PrFacts | undefined;
  if (pv.ok) { try { p = parsePrList([JSON.parse(pv.out)], repo)[0]; } catch { p = undefined; } }
  if (!p) return { ok: false, reason: "not_found" };
  if (p.isFork) return { ok: false, reason: "fork" };
  if (isDependencyPr(p, cfg.deps)) return { ok: false, reason: "dependency" };
  const threadId = d.rootThread?.({ title: `PR ${repo}#${p.number} ${p.title}`, project: i.project, folder: i.folder });
  const link = d.ledger.upsertPrLink({
    repo, number: p.number, project: i.project, folder: i.folder, origin: "adopted", title: p.title, url: p.url,
    headBranch: p.headBranch, baseBranch: p.baseBranch, ...(p.headSha ? { headSha: p.headSha } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
  }, d.now());
  return { ok: true, link };
}
