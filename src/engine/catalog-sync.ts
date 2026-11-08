// The catalogue sync (W6 spec 4.3, 4.4, 4.5, ADR-0103): inside the repo scan, read a project's neo.yaml from the
// committed tip of its base branch (never the working tree), keep one `catalog_versions` row per new valid hash, and
// raise the attention items. A version counts only after the operator accepts it (like a verification policy).
// Fails closed: a parse failure keeps the last accepted version and raises one item; a git fault leaves everything as
// it was. Off unless `catalog.enabled`. The text is hostile: size is checked before it is read, and parseCatalog caps
// the rest. Plain code, no AI.
import type { AttentionDraft, Ledger } from "./ledger";
import type { GitRead } from "./git-read";
import type { CatalogCfg } from "./changeset-cfg";
import { catalogDiff, parseCatalog, type CatalogEntry } from "./catalog";
import { buildGraph } from "./project-graph";
import { acceptedCatalogsOf } from "./project-registry";
import { raise, reconcileScan } from "./attention";
import { faults } from "./fault";

/** The kinds the per-project read owns; the graph step leaves their rows alone. */
const READ_KINDS: ReadonlySet<string> = new Set(["catalog_changed", "catalog_invalid", "catalog_ignored"]);

export interface CatalogReadMeta { tip: string; at: number; error?: string }
export const catalogReadKey = (project: string): string => `catalog-read:${project}`;

export interface CatalogSyncDeps {
  ledger: Ledger;
  read: GitRead;
  cfg: () => CatalogCfg;
  now: () => number;
  /** Does a project folder exist (the same rule as `resolveProject`)? Used for dangling refs. */
  projectExists: (name: string) => boolean;
}
export interface CatalogSync {
  /** One project's read. Never throws; a fault is the meta row's `error`. */
  step(i: { folder: string; project: string; base?: string }): Promise<void>;
  /** Reconcile the graph items (dangling, cycles, conflicts) from the accepted versions. Never throws. */
  graphStep(): void;
}

const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,200}$/;
const ABSENT_RE = /exist|not a valid object|unknown revision|bad revision/i;

export function createCatalogSync(d: CatalogSyncDeps): CatalogSync {
  const { ledger } = d;

  async function read(i: { folder: string; project: string; base?: string }): Promise<void> {
    const cfg = d.cfg();
    const now = d.now();
    const key = catalogReadKey(i.project);
    const prev = ledger.getMeta(key)?.value as CatalogReadMeta | undefined;
    if (prev && now - prev.at < cfg.readEveryMs) return;
    let base = i.base;
    if (!base) {
      const cur = await d.read.git(i.folder, ["rev-parse", "--abbrev-ref", "HEAD"]);
      base = cur.ok ? cur.out.trim() : undefined;
      if (base === "HEAD") base = undefined;
    }
    if (!base || !BRANCH_RE.test(base)) return; // no base branch: no entry, no item
    const rev = await d.read.git(i.folder, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    const tip = rev.ok ? rev.out.trim() : "";
    if (!/^[0-9a-f]{40,64}$/.test(tip)) return; // no repository or no such branch
    if (prev?.tip === tip) {
      ledger.setMeta(key, { tip, at: now }, now);
      return;
    }
    const spec = `${tip}:${cfg.file}`;
    const size = await d.read.git(i.folder, ["cat-file", "-s", spec]);
    if (!size.ok) {
      if (size.err && ABSENT_RE.test(size.err)) return fileGone(i, base, tip, now);
      throw new Error(`git cat-file: ${size.err ?? "failed"}`.slice(0, 160));
    }
    const bytes = Number(size.out.trim());
    let invalid: string | undefined;
    let text = "";
    if (!Number.isFinite(bytes)) throw new Error("git cat-file: unreadable size");
    if (bytes > cfg.maxBytes) invalid = `${cfg.file} is larger than ${cfg.maxBytes} bytes`;
    else {
      const shown = await d.read.git(i.folder, ["show", spec]);
      if (!shown.ok) throw new Error(`git show: ${shown.err ?? "failed"}`.slice(0, 160));
      text = shown.out;
    }
    const parsed = invalid ? ({ ok: false, error: invalid } as const) : parseCatalog(text, i.project, cfg);
    if (!parsed.ok) {
      ledger.transaction(() => {
        ledger.recordEvent("catalog_read", { folder: i.folder, data: { project: i.project, sha: tip, valid: false } });
        raise(ledger, {
          project: i.project, folder: i.folder, source: "catalog", kind: "catalog_invalid", key: i.project, severity: "normal",
          title: `${i.project}: ${cfg.file} is invalid`, detail: parsed.error, facts: { project: i.project, reason: parsed.error.slice(0, 200) },
        }, now, { reopenOnChange: true });
        ledger.setMeta(key, { tip, at: now }, now);
      });
      return;
    }
    const accepted = ledger.acceptedCatalogs().find((r) => r.project === i.project);
    ledger.transaction(() => {
      const fresh = ledger.saveCatalogVersion({
        project: i.project, hash: parsed.hash, folder: i.folder, entry: parsed.entry, warnings: parsed.warnings, branch: base!, sourceSha: tip, seenAt: now,
      });
      // A file back at a version seen before (a revert) is the newest again and waits for an answer like a new one.
      let revisit: "waiting" | "current" | false = false;
      if (!fresh && ledger.catalogVersions(i.project)[0]?.hash !== parsed.hash) revisit = ledger.revisitCatalogVersion(i.project, parsed.hash, now);
      if (fresh || revisit === "waiting") {
        ledger.recordEvent("catalog_read", { folder: i.folder, data: { project: i.project, hash: parsed.hash, sha: tip, valid: true } });
        const lines = catalogDiff(accepted?.entry as CatalogEntry | undefined, parsed.entry);
        // One card per version (keyed by the hash): a tap on an older card is refused, never read as the newer version.
        resolveKind(i.project, "catalog_changed", now);
        raise(ledger, {
          project: i.project, folder: i.folder, source: "catalog", kind: "catalog_changed", key: parsed.hash, severity: "normal",
          title: `${i.project}: ${cfg.file} has a new version`, detail: lines.join("\n"),
          facts: { project: i.project, hash: parsed.hash, lines: lines.length },
        }, now, { reopenOnChange: true });
      } else if (revisit === "current") resolveKind(i.project, "catalog_changed", now);
      resolveKind(i.project, "catalog_invalid", now);
      if (parsed.warnings.length) {
        raise(ledger, {
          project: i.project, folder: i.folder, source: "catalog", kind: "catalog_ignored", key: i.project, severity: "low",
          title: `${i.project}: ${cfg.file} names fields Neo never reads`, detail: parsed.warnings.join("\n"),
          facts: { project: i.project, count: parsed.warnings.length },
        }, now, { reopenOnChange: true });
      } else resolveKind(i.project, "catalog_ignored", now);
      ledger.setMeta(key, { tip, at: now }, now);
    });
  }

  /** The file is not on the branch's tip. Only a project with an accepted version has anything to say (spec 4.3). */
  function fileGone(i: { folder: string; project: string }, base: string, tip: string, now: number): void {
    const key = catalogReadKey(i.project);
    ledger.transaction(() => {
      resolveKind(i.project, "catalog_invalid", now);
      resolveKind(i.project, "catalog_ignored", now);
      const newest = ledger.catalogVersions(i.project)[0];
      const hasAccepted = ledger.catalogVersions(i.project).some((v) => v.acceptedAt !== undefined);
      if (hasAccepted && newest && newest.entry !== null) {
        const hash = removalHash(i.project, tip);
        if (ledger.saveCatalogVersion({ project: i.project, hash, folder: i.folder, entry: null, branch: base, sourceSha: tip, seenAt: now })) {
          ledger.recordEvent("catalog_read", { folder: i.folder, data: { project: i.project, hash, sha: tip, valid: true, removed: true } });
          resolveKind(i.project, "catalog_changed", now);
          raise(ledger, {
            project: i.project, folder: i.folder, source: "catalog", kind: "catalog_changed", key: hash, severity: "normal",
            title: `${i.project}: ${d.cfg().file} was removed`, detail: "- the file is gone from the base branch",
            facts: { project: i.project, hash, lines: 1, removed: 1 },
          }, now, { reopenOnChange: true });
        }
      }
      ledger.setMeta(key, { tip, at: now }, now);
    });
  }

  function resolveKind(project: string, kind: string, now: number): void {
    for (const r of ledger.attentionRows(project, "catalog")) {
      if (r.kind === kind && r.resolvedAt === undefined) ledger.updateAttention(r.id, { resolvedAt: now });
    }
  }

  return {
    async step(i) {
      if (!d.cfg().enabled) return;
      try {
        await read(i);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        faults.report("catalog.step", e, { project: i.project });
        const prev = ledger.getMeta(catalogReadKey(i.project))?.value as CatalogReadMeta | undefined;
        ledger.setMeta(catalogReadKey(i.project), { tip: prev?.tip ?? "", at: d.now(), error: msg.slice(0, 200) }, d.now());
      }
    },
    graphStep() {
      if (!d.cfg().enabled) return;
      faults.guard("catalog.graphStep", () => {
        const now = d.now();
        const accepted = acceptedCatalogsOf(ledger);
        const folderOf = new Map(accepted.map((a) => [a.project, a.folder]));
        const graph = buildGraph(accepted, { projectExists: d.projectExists });
        const byProject = new Map<string, AttentionDraft[]>();
        for (const p of ledger.attentionProjects("catalog")) byProject.set(p, []);
        const add = (project: string, x: Omit<AttentionDraft, "project" | "folder" | "source">): void => {
          byProject.set(project, [...(byProject.get(project) ?? []), { ...x, project, folder: folderOf.get(project) ?? "", source: "catalog" }]);
        };
        for (const p of graph.problems()) {
          if (p.kind === "dangling") {
            add(p.project, { kind: "catalog_dangling", key: p.ref, severity: "low", title: `${p.project}: ${p.ref} is not a known project or API`, facts: { project: p.project, ref: p.ref } });
          } else if (p.kind === "cycle") {
            const path = p.path.join(" → ");
            for (const project of new Set(p.path)) {
              add(project, { kind: "catalog_cycle", key: p.path.join(">"), severity: "low", title: `${project}: dependency cycle ${path}`, facts: { project, path } });
            }
          } else {
            for (const project of p.projects) {
              const others = p.projects.filter((x) => x !== project).join(", ");
              add(project, {
                kind: "catalog_conflict", key: `${p.what}:${p.name}`, severity: "normal",
                title: `${project}: ${p.what} ${p.name} is claimed by ${others} too`, facts: { project, name: p.name, others },
              });
            }
          }
        }
        for (const [project, drafts] of byProject) reconcileScan(ledger, "catalog", project, drafts, READ_KINDS, now);
      });
    },
  };
}

/** A removal has no text to hash: it is named by the project and the commit that dropped the file. */
function removalHash(project: string, sha: string): string {
  return new Bun.CryptoHasher("sha256").update(`removed\0${project}\0${sha}`).digest("hex");
}

export type CatalogAnswer = { ok: true; text: string } | { ok: false; text: string };

/** Accept or reject a catalogue version: the operator's act only (a tap, `/catalog accept`, the console). The hash is a
 *  full hash or a prefix of at least 8 characters; it must name the project's newest seen version, still unanswered —
 *  anything else is a stale card. */
export function answerCatalog(
  ledger: Ledger,
  o: { project: string; hash: string; how: "accept" | "reject"; by: string; now: number },
): CatalogAnswer {
  const stale: CatalogAnswer = { ok: false, text: "This card is out of date." };
  if (!/^[0-9a-f]{8,64}$/.test(o.hash)) return stale;
  const matches = ledger.catalogVersions(o.project).filter((v) => v.hash.startsWith(o.hash));
  if (matches.length !== 1) return stale;
  const v = matches[0]!;
  const done = ledger.transaction(() => {
    const ok = o.how === "accept" ? ledger.acceptCatalog(o.project, v.hash, o.by, o.now) : ledger.rejectCatalog(o.project, v.hash, o.by, o.now);
    if (!ok) return false;
    ledger.recordEvent(o.how === "accept" ? "catalog_accepted" : "catalog_rejected", { folder: v.folder, data: { project: o.project, hash: v.hash, by: o.by } });
    for (const r of ledger.attentionRows(o.project, "catalog")) {
      if (r.kind === "catalog_changed" && r.resolvedAt === undefined) ledger.updateAttention(r.id, { resolvedAt: o.now });
    }
    return true;
  });
  if (!done) return stale;
  const short = v.hash.slice(0, 12);
  return {
    ok: true,
    text: o.how === "accept"
      ? (v.entry === null ? `accepted: ${o.project} leaves the catalogue (${short})` : `accepted the catalogue version of ${o.project} (${short})`)
      : `rejected the catalogue version ${short} of ${o.project}; the accepted version stays`,
  };
}
