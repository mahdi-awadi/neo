// Dependency updates, the pure core (WCCA W3 spec §3.6, §6.1-§6.5): a dependency PR read from an attention
// row's facts, the per-(project, base) groups, the set identity, the engine card and the combined update
// brief. No I/O: the gate and the handler are `deps-loop.ts` (T17). The producer (T13) writes the facts.
import { createHash } from "node:crypto";
import { engineText, type Catalogue, type EngineCard, type EngineOption } from "./engine-decisions";
import type { AttentionRow } from "./ledger";
import type { DepsCfg } from "./pr-cfg";
import type { DepChoice, DepGroup, DepPr, DepTitle, Jump } from "./pr-types";

const DAY_MS = 86_400_000;
const JUMPS: readonly Jump[] = ["major", "minor", "patch", "unknown"];
const CI_STATES = ["success", "failure", "pending", "none"] as const;
const SEVERE = new Set(["high", "critical"]);
const CHOICE_OPTIONS: readonly DepChoice[] = ["test_minor", "test_all", "security", "handled", "later"];

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function titleOf(f: Record<string, string | number>): DepTitle {
  const dep = text(f.dep);
  const from = text(f.from);
  const to = text(f.to);
  if (dep && from && to) return { kind: "single", name: dep, from, to };
  const deps = text(f.deps);
  if (deps) return { kind: "multi", names: deps.split(",").map((n) => n.trim()).filter(Boolean) };
  const group = text(f.group);
  if (group) {
    const n = count(f.count);
    return { kind: "group", group, ...(n !== undefined ? { count: n } : {}) };
  }
  return { kind: "unknown" };
}

/** A dependency PR from its `pr_open` row's facts only (T13 writes them); undefined for any other row. */
export function depPrOf(row: AttentionRow, now: number): DepPr | undefined {
  const f = row.facts;
  const number = count(f?.pr);
  if (!f || number === undefined || f.bot !== 1) return undefined;
  const jump = JUMPS.find((j) => j === f.jump) ?? "unknown";
  const ci = CI_STATES.find((c) => c === f.ci) ?? "none";
  const ecosystem = text(f.ecosystem);
  const mergeable = text(f.mergeable);
  return {
    project: row.project, folder: row.folder, number, url: row.url ?? "", title: titleOf(f), jump,
    ...(ecosystem ? { ecosystem } : {}), base: text(f.base) ?? "", ci, ...(mergeable ? { mergeable } : {}),
    ageDays: Math.max(0, Math.floor((now - row.firstSeen) / DAY_MS)),
  };
}

const namesOf = (t: DepTitle): string[] => (t.kind === "single" ? [t.name] : t.kind === "multi" ? t.names : []);

/** The open dependency PRs grouped per (project, base branch), with `fixesAlert` set when the PR's single
 *  dependency is the package of an open alert row of the same project. Sorted by project, base, number. */
export function depGroups(rows: AttentionRow[], alerts: AttentionRow[], now: number): DepGroup[] {
  const open = alerts.filter((a) => a.kind === "dependabot" && a.resolvedAt === undefined);
  const groups = new Map<string, DepGroup>();
  for (const row of rows) {
    if (row.kind !== "pr_open" || row.resolvedAt !== undefined) continue;
    const dep = depPrOf(row, now);
    if (!dep) continue;
    if (dep.title.kind === "single") {
      const name = dep.title.name;
      const hit = open.find((a) => a.project === dep.project && a.facts?.package === name);
      const number = count(hit?.facts?.alert) ?? (hit ? Number(hit.key) : undefined);
      if (hit && number !== undefined && Number.isFinite(number)) dep.fixesAlert = { number, severity: text(hit.facts?.severity) ?? "unknown" };
    }
    const key = `${dep.project}\u0000${dep.base}`;
    const g = groups.get(key) ?? { project: dep.project, folder: dep.folder, base: dep.base, prs: [] };
    g.prs.push(dep);
    groups.set(key, g);
  }
  const out = [...groups.values()];
  for (const g of out) g.prs.sort((a, b) => a.number - b.number);
  return out.sort((a, b) => a.project.localeCompare(b.project) || a.base.localeCompare(b.base));
}

/** One PR's identity: project, number, the dependency name(s) or group, and the target version. No head sha,
 *  no checks, no age: a rebase or a CI change is the same PR. */
export function depIdentity(pr: DepPr): string {
  const t = pr.title;
  const names = t.kind === "group" ? `group:${t.group}` : [...namesOf(t)].sort().join(",");
  return `${pr.project}#${pr.number}|${names}|${t.kind === "single" ? t.to : ""}`;
}

/** The sorted identities of every PR in the groups (the set a card was asked about). */
export function setIdentities(groups: DepGroup[]): string[] {
  return groups.flatMap((g) => g.prs.map(depIdentity)).sort();
}

/** sha256 of the sorted identities. */
export function setIdentity(groups: DepGroup[]): string {
  return createHash("sha256").update(setIdentities(groups).join("\n")).digest("hex");
}

const isLowRisk = (p: DepPr): boolean => p.jump === "minor" || p.jump === "patch" || p.title.kind === "group";

/** The PRs a choice puts on the combined branch. `handled` and `later` select none. */
export function selectFor(choice: DepChoice, prs: DepPr[]): DepPr[] {
  if (choice === "test_minor") return prs.filter(isLowRisk);
  if (choice === "test_all") return [...prs];
  if (choice === "security") return prs.filter((p) => p.fixesAlert !== undefined);
  return [];
}

/** The card's project lines (`deps.card.line`, `deps.card.more`) in the language of `cat`, rebuilt from the card's
 *  stored facts. The EN catalogue serves Telegram and the decision row; the console passes the operator's own. */
export function depCardLines(cat: Catalogue, facts: Record<string, string | number>): string {
  const n = Number(facts.lineCount ?? 0);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(engineText(cat, "deps.card.line", {
      project: facts[`line${i}Project`] ?? "", count: facts[`line${i}Count`] ?? 0, major: facts[`line${i}Major`] ?? 0, failing: facts[`line${i}Failing`] ?? 0,
    }));
  }
  if (facts.moreN !== undefined) out.push(engineText(cat, "deps.card.more", { n: facts.moreN }));
  return out.join("\n");
}

/** The card (§6.3). The stored facts are numbers; the text lines are derived per locale (`depCardLines`). */
export function depCard(groups: DepGroup[], cfg: DepsCfg): EngineCard {
  const all = groups.flatMap((g) => g.prs);
  const perProject = new Map<string, { count: number; major: number; failing: number }>();
  for (const p of all) {
    const e = perProject.get(p.project) ?? { count: 0, major: 0, failing: 0 };
    e.count++;
    if (p.jump === "major") e.major++;
    if (p.ci === "failure") e.failing++;
    perProject.set(p.project, e);
  }
  const names = [...perProject.keys()].sort();
  const shown = names.slice(0, Math.max(1, cfg.cardMaxProjects));
  // Keys and numbers only: every locale rebuilds the text lines from them (`depCardLines`).
  const lineFacts: Record<string, string | number> = { lineCount: shown.length };
  shown.forEach((project, i) => {
    const e = perProject.get(project)!;
    Object.assign(lineFacts, { [`line${i}Project`]: project, [`line${i}Count`]: e.count, [`line${i}Major`]: e.major, [`line${i}Failing`]: e.failing });
  });
  if (names.length > shown.length) lineFacts.moreN = names.length - shown.length;
  const severe = all.filter((p) => p.fixesAlert && SEVERE.has(p.fixesAlert.severity.toLowerCase())).length;
  const lowRisk = selectFor("test_minor", all).length;
  const applies: Record<DepChoice, boolean> = {
    test_minor: lowRisk > 0, test_all: all.length > 0, security: all.some((p) => p.fixesAlert), handled: true, later: true,
  };
  const options: EngineOption[] = CHOICE_OPTIONS.filter((c) => applies[c]).map((id) => ({
    id, labelKey: `deps.opt.${id}.label`, explanationKey: `deps.opt.${id}.explain`,
  }));
  const recommended: DepChoice = severe > 0 ? "security" : lowRisk > 0 ? "test_minor" : "test_all";
  return {
    kind: "deps", ref: setIdentity(groups), titleKey: "deps.card.title", contextKey: "deps.card.context",
    facts: {
      total: all.length, projects: names.length, major: all.filter((p) => p.jump === "major").length, minor: lowRisk,
      failing: all.filter((p) => p.ci === "failure").length, alerts: all.filter((p) => p.fixesAlert).length, severe,
      snoozeDays: cfg.snoozeDays, ...lineFacts,
    },
    expand: (cat, facts) => ({ lines: depCardLines(cat, facts) }),
    options, recommended: { id: recommended, reasonKey: `deps.reason.${recommended}` },
  };
}

function pickedLine(p: DepPr): string {
  const t = p.title;
  const ci = `checks: ${p.ci}`;
  if (t.kind === "single") return `#${p.number} ${t.name} ${t.from} → ${t.to} (${p.jump}), ${ci}`;
  if (t.kind === "multi") return `#${p.number} ${t.names.join(", ")} (${p.jump}), ${ci}`;
  if (t.kind === "group") {
    return `#${p.number} the ${t.group} group${t.count !== undefined ? ` (${t.count} updates)` : ""} — read its list with \`gh pr view ${p.number}\`, ${ci}`;
  }
  return `#${p.number} — read it with \`gh pr view ${p.number}\`, ${ci}`;
}

/** The combined update brief (§6.5). `day` is the server-local day (`{date}`); `opts.depsBranch` is
 *  `projects.<name>.depsBranch`; `opts.cardId` is the card the choice came from. */
export function depBrief(group: DepGroup, picked: DepPr[], cfg: DepsCfg, day: string, opts: { cardId?: string; depsBranch?: string } = {}): string {
  const branch = opts.depsBranch?.trim() || cfg.branch.replaceAll("{date}", day);
  const head = `Dependency updates for ${group.project}${opts.cardId ? ` (card #${opts.cardId})` : ""}. On a new local branch \`${branch}\` from \`${group.base}\`, apply:`;
  return [
    head,
    ...picked.map((p) => `- ${pickedLine(p)}`),
    "",
    "Set each version with the project's own package manager and update the lockfiles. Do not merge or pull the bot branches: a merge needs the operator's fresh approval. Run the project's checks. If one update breaks them and a small fix does not help, leave it out and say why. Commit locally; do not push (the operator approves the push). End with `report`: the updates you applied and the ones you left out.",
  ].join("\n");
}

