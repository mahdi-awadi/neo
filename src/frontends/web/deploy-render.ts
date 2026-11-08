// The console's deploy views (WCCA W5 T27, spec §10.3, ADR-0096): the project's Environments panel (one row per
// environment, the open cards with their buttons) and the Hosts panel. Pure render functions over the page's
// helpers (`Fmt`, as pr-render.ts and usage-render.ts), so they are unit-tested in both languages. Every word comes
// from the `deploy.*` catalogue keys; every sha, digest, version, count, port and date is an isolated left-to-right
// run (`f.ltr`), so Arabic text never reorders them (operator rule). The buttons carry the card id, the action and
// the FULL manifest hash: the route refuses a short or stale one.
import type { DeployCardView } from "../../engine/deploy-card";
import type { Fmt } from "./history";

/** One target as `GET /api/deploys` sends it (the runner's status view). */
export interface EnvTarget {
  project: string; env: string; host: string; owner: string; hostFrozen: boolean; hostReachable?: boolean;
  live?: { sha: string; digests?: Record<string, string>; deployId?: number; at: number };
  open?: { id: number; state: string }; active?: { id: number; state: string };
  recent: Array<{ id: number; state: string; sha: string; at: number }>;
}
/** One open or active deploy as the API sends it: the full hash and the card view. */
export interface CardData { id: number; project: string; env: string; state: string; hash: string; card: DeployCardView }
export interface EnvironmentsData { frozen: boolean; targets: EnvTarget[]; cards: CardData[] }
/** One host as `GET /api/hosts` sends it. */
export interface HostView {
  name: string; env: string; reachable: boolean | null; frozen: boolean; frozenReason?: string;
  shimVersion?: string; diskFreeMb?: number; lastOkAt?: number;
}

const SHORT_SHA = 7;
const short = (sha: string): string => sha.slice(0, SHORT_SHA);
/** The deploy states the catalogue names; any other state shows as it is, escaped. */
function stateName(state: string, f: Fmt): string {
  const key = `deploy.state.${state}`;
  const text = f.tx(key);
  return text === key ? f.esc(state) : f.esc(text);
}

/** Card line params that are figures or identifiers read left to right. */
const LTR_PARAMS = new Set(["from", "to", "sha", "liveSince", "commits", "count", "total", "minutes", "windows", "id", "thread", "incident", "migrations", "host"]);

/** A card line's params as markup the catalogue text can take: figures and shas are LTR isolates, a list is its
 *  items joined, a name is a direction-neutral isolate. Nothing is left unfilled: an absent optional part is "". */
function params(p: Record<string, string | number | string[]>, f: Fmt): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) {
    if (Array.isArray(v)) out[k] = v.map((x) => f.ltr(x)).join(", ");
    else out[k] = LTR_PARAMS.has(k) ? f.ltr(v) : f.iso(v);
  }
  return out;
}

/** An optional part of a line ("of N", "since …"): a catalogue fragment filled from the line's params. */
const part = (key: string, vars: Record<string, string>, f: Fmt): string => f.tx(key, vars);

/** One card line, in words. The keys are the engine's (`deploy-card.ts cardView`); the optional parts of a line are
 *  catalogue fragments filled from the same params. */
function lineHtml(key: string, p: Record<string, string | number | string[]>, f: Fmt): string {
  const v = params(p, f);
  const name = key.slice("deploy.card.".length);
  switch (name) {
    case "fromTo": {
      const from = p.from ? v.from! : f.esc(f.tx("deploy.card.unknownFrom"));
      const since = p.liveSince !== undefined ? part("deploy.card.since", { liveSince: v.liveSince! }, f) : "";
      const onBranch = p.commits !== undefined ? part("deploy.card.onBranch", { commits: v.commits!, branch: v.branch! }, f) : "";
      return f.tx(key, { from, since, to: v.to!, onBranch });
    }
    case "services": {
      const of = p.total !== undefined ? part("deploy.card.of", { count: v.count!, total: v.total! }, f) : "";
      return f.tx(key, { services: v.services ?? "", of });
    }
    case "images": {
      const built = p.verified === 1 ? part("deploy.card.builtFrom", { sha: v.sha! }, f) : "";
      // Each item is "<service> <digest>": the service reads in its own direction, the digest left to right.
      const images = (Array.isArray(p.images) ? p.images : []).map((x) => {
        const i = x.indexOf(" ");
        return i < 0 ? f.ltr(x) : `${f.iso(x.slice(0, i))} ${f.ltr(x.slice(i + 1))}`;
      }).join(" · ");
      return f.tx(key, { images, built });
    }
    case "database": {
      const backup = p.backup === 1 ? f.esc(f.tx("deploy.card.backupFirst")) : "";
      const rb = f.esc(f.tx(p.autoRollback === 1 ? "deploy.card.rollsBack" : "deploy.card.noRollback"));
      if (p.migrations === 0) {
        // No migration file: "unknown" is a first deploy the engine could not compare, and it says so.
        const head = f.esc(f.tx(p.compat === "unknown" ? "deploy.card.databaseUnknown" : "deploy.card.databaseNone"));
        return `${head}${backup} ${rb}`;
      }
      const compat = f.esc(f.tx(`deploy.card.compat.${String(p.compat)}`));
      return f.tx(key, { migrations: v.migrations!, compat, backup, rollback: rb });
    }
    case "prodConfig":
      return f.tx(key, { files: v.files ? v.files : f.esc(f.tx("deploy.card.none")) });
    case "proposedBy": {
      const thread = p.thread !== undefined ? part("deploy.card.thread", { thread: v.thread! }, f) : "";
      const incident = p.incident !== undefined ? part("deploy.card.incident", { incident: f.ltr(`#${p.incident}`) }, f) : "";
      return f.tx(key, { by: v.by!, reason: v.reason!, thread, incident });
    }
    case "breakGlassDetail":
      return f.tx(key, { reason: v.reason!, skips: v.skips ? v.skips : f.esc(f.tx("deploy.card.none")) });
    case "state": {
      const step = p.step !== undefined ? part("deploy.card.step", { step: v.step! }, f) : "";
      return f.tx(key, { state: stateName(String(p.state), f), step });
    }
    case "title":
    case "titleRollback":
      return f.tx(key, { project: v.project!, env: v.env!, host: v.host!, id: f.ltr(`#${p.id}`) });
    default:
      return f.tx(key, v);
  }
}

/** The open cards: their lines in words, and the buttons their state allows. A final card has none. */
export function cardsHtml(cards: readonly CardData[], f: Fmt): string {
  return cards
    .map((c) => {
      const lines = c.card.lines.map((l) => `<div class="tart" dir="auto">${lineHtml(l.key, l.params, f)}</div>`).join("");
      const buttons = c.card.buttons
        .map((b) => {
          const cls = b.action === "approve" || b.action === "confirm" ? "chip ok" : "chip";
          return `<button class="${cls}" type="button" data-act="deploy-answer" data-id="${c.id}" data-action="${f.esc(b.action)}" data-hash="${f.esc(c.hash)}">${f.esc(f.tx(b.key))}</button>`;
        })
        .join("");
      return `<div class="dcard" data-deploy="${c.id}" data-state="${f.esc(c.state)}"${c.card.breakGlass ? ' data-break-glass="1"' : ""}>${lines}${buttons ? `<div class="acts">${buttons}</div>` : ""}</div>`;
    })
    .join("");
}

function hostChip(reachable: boolean | null | undefined, frozen: boolean, f: Fmt): string {
  const state = reachable === true ? "reachable" : reachable === false ? "unreachable" : "unknown";
  const cls = reachable === true ? "st-done" : reachable === false ? "st-failed" : "";
  return `<span class="tchip ${cls}">${f.esc(f.tx(`deploy.hostState.${state}`))}</span>${frozen ? `<span class="tchip st-waiting">${f.esc(f.tx("deploy.hostState.frozen"))}</span>` : ""}`;
}

function targetHtml(t: EnvTarget, f: Fmt): string {
  const owner = f.esc(f.tx(`deploy.env.owner.${t.owner}`));
  const live = t.live
    ? f.tx("deploy.env.live", { sha: f.ltr(short(t.live.sha)), when: f.ltr(f.date(t.live.at)) })
    : f.esc(f.tx("deploy.env.notLive"));
  const last = t.recent[0];
  const lastHtml = last
    ? `<span class="rfo">${f.tx("deploy.env.last", { id: f.ltr(`#${last.id}`), state: stateName(last.state, f), sha: f.ltr(short(last.sha)), when: f.ltr(f.date(last.at)) })}</span>`
    : `<span class="rfo">${f.esc(f.tx("deploy.env.noDeploys"))}</span>`;
  const older = t.recent
    .slice(1)
    .map((r) => `<span class="rfo">${f.ltr(`#${r.id}`)} ${stateName(r.state, f)} ${f.ltr(short(r.sha))}</span>`)
    .join("");
  return (
    `<div class="tart denv" data-env="${f.esc(t.env)}"><span class="tchip">${f.iso(t.env)}</span>${f.ltr(t.host)}` +
    `<span class="rfo">${owner}</span>${hostChip(t.hostReachable, t.hostFrozen, f)}<span>${live}</span>${lastHtml}${older}</div>`
  );
}

/** The project's Environments panel; empty when the project has no deploy target. */
export function environmentsHtml(data: EnvironmentsData, f: Fmt): string {
  if (data.targets.length === 0 && data.cards.length === 0) return "";
  let h = `<div class="tsect denvs"><h4>${f.t("deploy.env.title")}</h4>`;
  if (data.frozen) h += `<div class="tart memwarn">${f.t("deploy.env.frozen")}</div>`;
  h += data.targets.map((t) => targetHtml(t, f)).join("");
  if (data.cards.length) h += `<h4>${f.t("deploy.env.openCards")}</h4>${cardsHtml(data.cards, f)}`;
  return `${h}</div>`;
}

function hostHtml(x: HostView, f: Fmt): string {
  const parts = [
    `<b>${f.ltr(x.name)}</b>`, `<span class="tchip">${f.iso(x.env)}</span>`, hostChip(x.reachable, x.frozen, f),
  ];
  if (x.shimVersion) parts.push(`<span class="rfo">${f.tx("deploy.hosts.shim", { version: f.ltr(x.shimVersion) })}</span>`);
  if (x.diskFreeMb !== undefined) parts.push(`<span class="rfo">${f.tx("deploy.hosts.disk", { mb: f.ltr(x.diskFreeMb) })}</span>`);
  if (x.lastOkAt !== undefined) parts.push(`<span class="rfo">${f.tx("deploy.hosts.lastOk", { when: f.ltr(f.date(x.lastOkAt)) })}</span>`);
  if (x.frozen) {
    parts.push(`<button class="chip" type="button" data-act="host-ack" data-name="${f.esc(x.name)}">${f.t("deploy.hosts.acknowledge")}</button>`);
  }
  return `<div class="tart dhost">${parts.join("")}</div>`;
}

/** The Hosts panel; empty when there is no host. */
export function hostsHtml(hosts: readonly HostView[], f: Fmt): string {
  if (hosts.length === 0) return "";
  return `<div class="tsect dhosts"><h4>${f.t("deploy.hosts.title")}</h4>${hosts.map((x) => hostHtml(x, f)).join("")}</div>`;
}
