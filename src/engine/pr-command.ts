/** `/pr` (ADR-0097, spec §10.1): the operator's view and steering of PR links — list, one project, and
 *  `adopt|pause|resume|forget <project> <n>`. Admin only. Plain answers, refusals with the reason. Numbers
 *  are LTR isolates (operator rule). The link rules live in `pr-links.ts`; this is the thin surface. */
import type { Ledger } from "./ledger";
import { ltrIsolate } from "./bidi";
import { adoptPr, type LinkSyncDeps } from "./pr-links";
import { currentGroups } from "./deps-loop";
import type { PrEvent, PrLink } from "./pr-types";

export interface PrCommandDeps {
  ledger: Ledger;
  isAdmin?: (chatId: number) => boolean;
  /** The link-sync deps `adopt` needs (reads `gh`). Absent → adopt says it is unavailable. */
  links?: () => LinkSyncDeps;
  /** Where a project lives, when it has no link yet. */
  folderOf: (project: string) => string | undefined;
}

export const PR_USAGE = "Usage: /pr · /pr <project> · /pr adopt|pause|resume|forget <project> <n>";
const ADMIN_ONLY = "Admin only — /pr shows and steers PR links.";
const VERBS = new Set(["adopt", "pause", "resume", "forget"]);
const ref = (l: Pick<PrLink, "project" | "number">): string => ltrIsolate(`${l.project}#${l.number}`);
const plural = (n: number, one: string, many: string): string => `${ltrIsolate(n)} ${n === 1 ? one : many}`;

const EVENT_LABEL: Record<PrEvent["kind"], [string, string]> = {
  ci: ["failed check", "failed checks"], review: ["review", "reviews"], review_comment: ["review comment", "review comments"], comment: ["comment", "comments"],
};

/** The newest batch of events of a link as one phrase: "2 failed checks (3f2a91c)". */
function lastEvent(ledger: Ledger, link: PrLink): string {
  const events = ledger.prEvents(link.id);
  if (!events.length) return "no events yet";
  const at = Math.max(...events.map((e) => e.seenAt));
  const batch = events.filter((e) => e.seenAt === at);
  const kind = batch[0]!.kind;
  const same = batch.filter((e) => e.kind === kind);
  const [one, many] = EVENT_LABEL[kind];
  const sha = kind === "ci" ? same.find((e) => e.headSha)?.headSha : undefined;
  return `${plural(same.length, one, many)}${sha ? ` (${ltrIsolate(sha.slice(0, 7))})` : ""}`;
}

const linkLine = (ledger: Ledger, l: PrLink): string => `${ref(l)} ${l.state} · ${plural(l.rounds, "round", "rounds")} · last: ${lastEvent(ledger, l)}`;

/** Sync reply for list/pause/resume/forget; `later` for adopt (it reads `gh`). */
export function prCommand(args: string, chatId: number, deps: PrCommandDeps, now: number): { text: string; later?: Promise<{ text: string }> } {
  if (deps.isAdmin && !deps.isAdmin(chatId)) return { text: ADMIN_ONLY };
  const words = args.split(/\s+/).filter(Boolean);
  const verb = words[0]?.toLowerCase();
  if (verb && VERBS.has(verb)) return steer(verb, words.slice(1), deps, now);
  if (words.length > 1) return { text: PR_USAGE };
  const project = words[0];
  const live = deps.ledger.prLinks(project ? { project } : {}).filter((l) => l.state === "open" || l.state === "paused");
  const lines: string[] = [];
  if (!project) {
    if (!live.length) return { text: "No PR links." };
    const by = new Map<string, PrLink[]>();
    for (const l of live) by.set(l.project, [...(by.get(l.project) ?? []), l]);
    for (const [p, ls] of by) lines.push(`${p}:`, ...ls.map((l) => `  ${linkLine(deps.ledger, l)}`));
    return { text: lines.join("\n") };
  }
  lines.push(...live.map((l) => linkLine(deps.ledger, l)));
  const groups = currentGroups(deps.ledger, now).filter((g) => g.project === project);
  for (const g of groups) {
    const major = g.prs.filter((p) => p.jump === "major").length;
    const failing = g.prs.filter((p) => p.ci === "failure").length;
    lines.push(`dependency updates (${g.base}): ${ltrIsolate(g.prs.length)} (${ltrIsolate(major)} major, ${ltrIsolate(failing)} failing checks)`);
  }
  const card = deps.ledger.listOpenDecisions().find((d) => d.orderId?.startsWith("engine:deps:"));
  if (groups.length && card) lines.push(`dependency card: open (${ltrIsolate(`#${card.id.slice(0, 8)}`)})`);
  return { text: lines.length ? lines.join("\n") : `No PR links for ${project}.` };
}

function steer(verb: string, rest: string[], deps: PrCommandDeps, now: number): { text: string; later?: Promise<{ text: string }> } {
  const [project, n, ...extra] = rest;
  const number = n !== undefined && /^\d+$/.test(n) ? Number(n) : NaN;
  if (!project || !(number > 0) || extra.length) return { text: PR_USAGE };
  const { ledger } = deps;
  if (verb === "adopt") {
    if (!deps.links) return { text: "PR links are unavailable on this channel." };
    const folder = ledger.prLinks({ project })[0]?.folder ?? deps.folderOf(project);
    if (!folder) return { text: `No project "${project}" — /project lists the projects the engine knows.` };
    const links = deps.links();
    return {
      text: "",
      later: adoptPr(links, { project, folder, number }).then(
        (r) => ({ text: r.ok ? `watching ${ref(r.link)} — Neo reacts to its checks and reviews` : `cannot watch ${ref({ project, number })}: ${ADOPT_REFUSED[r.reason]}` }),
        (e) => ({ text: `adopt failed: ${e instanceof Error ? e.message : String(e)}` }),
      ),
    };
  }
  const link = ledger.prLinks({ project }).find((l) => l.number === number);
  if (!link) return { text: `No PR link ${ref({ project, number })}.` };
  if (verb === "pause") {
    if (link.state === "paused") return { text: `${ref(link)} is already paused.` };
    if (link.state !== "open") return { text: `${ref(link)} is ${link.state}; only an open link can be paused.` };
    ledger.updatePrLink(link.id, { state: "paused", pausedReason: "operator" }, now);
    return { text: `${ref(link)} paused — Neo records its events and does not react.` };
  }
  if (verb === "resume") {
    if (link.state !== "paused") return { text: `${ref(link)} is ${link.state}, not paused.` };
    ledger.updatePrLink(link.id, { state: "open", pausedReason: null }, now);
    return { text: `${ref(link)} resumed — Neo reacts to it again.` };
  }
  if (link.state === "forgotten") return { text: `${ref(link)} is already forgotten.` };
  ledger.updatePrLink(link.id, { state: "forgotten" }, now);
  return { text: `${ref(link)} forgotten — Neo no longer watches it.` };
}

/** Why `adopt` (and the Watch tap) refused, in plain words. */
export const ADOPT_REFUSED = {
  links_off: "PR links are off (config pr.links.enabled)", repo_unreadable: "the repository could not be read", not_found: "the PR was not found",
  fork: "it comes from a fork", dependency: "it is a dependency update",
} as const;
