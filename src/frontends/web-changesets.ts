// The console's change-set routes (WCCA W6 T19, spec §10.3, ADR-0103): the open change-sets and one sheet, the
// catalogue with Accept / Reject, and the compatibility matrix. Admin session only; the caller (web.ts) has already
// checked the session cookie and the Sec-Fetch-Site fence for a POST. Every route is a thin adapter over the runner,
// `answerCatalog` and the decision answer path, so ADR-0102 can take the taps over later without a console change.
// Pure reads over the ledger and the graph: nothing here starts a change or deploys.
import { catalogDiff, type CatalogEntry } from "../engine/catalog";
import { answerCatalog } from "../engine/catalog-sync";
import type { ChangesetRunner } from "../engine/changeset-runner";
import { approvalRef } from "../engine/changeset-runner";
import { csCardView, csListView } from "../engine/changeset-text";
import { ENVIRONMENTS, type Environment } from "../engine/deploy-types";
import { openEngineDecision } from "../engine/engine-decisions";
import { faults } from "../engine/fault";
import type { Ledger } from "../engine/ledger";
import type { ProjectGraph } from "../engine/project-graph";

/** What T22 wires into `WebAppDeps.changesets`. */
export interface ChangesetsWeb {
  runner: Pick<ChangesetRunner, "status" | "cancel">;
  /** The accepted project graph (catalogue block, matrix rows). Absent → those routes answer 503. */
  graph?: () => ProjectGraph;
  /** Runs the missing live x live cells in the background (the Check button). Absent → the check route answers 503. */
  compat?: { check(api: string, env: Environment | undefined, by: string): Promise<{ text: string }> };
}

export interface ChangesetRouteDeps {
  cs: ChangesetsWeb;
  ledger: Ledger;
  /** The console's decision answer path (`channel.answerDecision`): the Approve / Reject taps ride it (ADR-0049). */
  answerDecision: (id: string, input: { picks: number[][] }) => Promise<{ ok: boolean; text: string }>;
  now: () => number;
}

const NO_STORE = { headers: { "cache-control": "no-store" } } as const;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const HASH_RE = /^[0-9a-f]{8,64}$/;
const HANDOFF_MAX = 2000;
const bad = (status: number, error: string): Response => Response.json({ ok: false, error }, { status, ...NO_STORE });
const isEnv = (s: string): s is Environment => (ENVIRONMENTS as readonly string[]).includes(s);

export type CellWord = "pass" | "fail" | "unavailable" | "not_checked";
export interface MatrixView {
  api: string; provider?: string; envs: Environment[];
  rows: Array<{ consumer: string; cells: Array<{ env: Environment; result: CellWord; sha?: string }> }>;
}

/** Rows = consumers, columns = environments, each cell the newest result with the consumer commit it ran on. */
export function matrixView(d: Pick<ChangesetRouteDeps, "ledger"> & { graph: ProjectGraph }, api: string, env?: Environment): MatrixView | undefined {
  const prov = d.graph.providerOf(api);
  if (!prov) return undefined;
  const envs: Environment[] = env ? [env] : [...ENVIRONMENTS];
  const cells = d.ledger.cellsForApi(api, env); // newest first
  return {
    api, provider: prov.project, envs,
    rows: d.graph.consumersOf(api).map((consumer) => ({
      consumer,
      cells: envs.map((e) => {
        const c = cells.find((x) => x.consumer === consumer && x.env === e);
        return c ? { env: e, result: c.result, sha: c.consumerSha } : { env: e, result: "not_checked" as const };
      }),
    })),
  };
}

function catalogBlock(d: ChangesetRouteDeps, project: string): Record<string, unknown> | undefined {
  const graph = d.cs.graph?.();
  const acc = graph?.entry(project);
  const newest = d.ledger.catalogVersions(project)[0];
  const waiting = newest && newest.acceptedAt === undefined && newest.rejectedAt === undefined ? newest : undefined;
  if (!acc && !waiting) return undefined;
  const e = acc?.entry;
  const br = graph && acc ? graph.blastRadius(project) : undefined;
  return {
    ok: true, project,
    ...(e && acc ? {
      accepted: {
        hash: acc.hash, type: e.type, lifecycle: e.lifecycle, ...(e.owner ? { owner: e.owner } : {}), ...(e.system ? { system: e.system } : {}),
        provides: e.provides.map((a) => ({ name: a.name, type: a.type, contract: a.contract })),
        consumes: e.consumes, dependsOn: e.dependsOn,
        blast: { direct: br?.direct ?? [], transitive: br?.transitive ?? [] },
      },
    } : {}),
    ...(waiting ? {
      waiting: {
        hash: waiting.hash, removed: waiting.entry === null, seenAt: waiting.seenAt, warnings: waiting.warnings ?? [],
        lines: waiting.entry === null ? [] : catalogDiff(e, waiting.entry as CatalogEntry),
      },
    } : {}),
  };
}

export async function changesetRoute(req: Request, url: URL, uid: number, d: ChangesetRouteDeps): Promise<Response> {
  const path = url.pathname;
  const by = `web:${uid}`;
  const { ledger, cs } = d;

  if (req.method === "GET" && path === "/api/changesets") {
    if (url.searchParams.get("state") !== "open") return bad(400, "state=open is the only list");
    const list = cs.runner.status().list;
    const rows = csListView(list);
    return Response.json({ ok: true, items: list.map((f, i) => ({ ...rows[i]!, card: csCardView(f) })) }, NO_STORE);
  }

  const one = /^\/api\/changesets\/([1-9]\d{0,14})(?:\/(cancel|answer))?$/.exec(path);
  if (one) {
    const id = Number(one[1]);
    const sub = one[2];
    if (req.method === "GET" && !sub) {
      const v = cs.runner.status(id);
      if (!v.sheet) return bad(404, "no such change-set");
      const graph = cs.graph?.();
      const item = { ...csListView([v.sheet])[0]!, card: csCardView(v.sheet) };
      return Response.json({
        ok: true, ...item,
        steps: (v.legs ?? []).map((l) => ({
          key: l.key, seq: l.seq, project: l.project, role: l.role, state: l.state, after: l.after,
          ...(l.todoId !== undefined ? { todoId: l.todoId } : {}), ...(l.reason ? { reason: l.reason.slice(0, 300) } : {}),
          ...(l.handoff ? { handoff: l.handoff.slice(0, HANDOFF_MAX) } : {}),
        })),
        matrices: graph ? v.sheet.apis.flatMap((api) => { const m = matrixView({ ledger, graph }, api); return m ? [m] : []; }) : [],
      }, NO_STORE);
    }
    if (req.method === "POST" && sub === "cancel") return Response.json(cs.runner.cancel(id, by), NO_STORE);
    if (req.method === "POST" && sub === "answer") {
      const body = (await req.json().catch(() => ({}))) as { action?: unknown; hash?: unknown };
      if ((body.action !== "approve" && body.action !== "reject") || typeof body.hash !== "string") return bad(400, "action and hash required");
      const row = ledger.changesetById(id);
      if (!row) return bad(404, "no such change-set");
      // The card carries the first 12 characters of the plan hash; a different one is a card that is out of date.
      if (row.state !== "proposed" || body.hash !== row.planHash.slice(0, 12)) return bad(409, "This card is out of date. Reload the change-set.");
      const dec = openEngineDecision(ledger, "changeset", approvalRef(row));
      const at = dec?.spec?.questions[0]?.optionIds?.indexOf(body.action) ?? -1;
      if (!dec || at < 0) return bad(409, "This change-set has no open card to answer.");
      const out = await d.answerDecision(dec.id, { picks: [[at]] });
      return Response.json({ ok: out.ok, text: out.text }, { status: out.ok ? 200 : 409, ...NO_STORE });
    }
    return bad(404, "not found");
  }

  if (req.method === "GET" && path === "/api/catalog") {
    const graph = cs.graph?.();
    if (!graph) return bad(503, "the catalogue is not enabled");
    const projects = ledger.acceptedCatalogs().map((a) => {
      const newest = ledger.catalogVersions(a.project)[0];
      const waiting = newest && newest.acceptedAt === undefined && newest.rejectedAt === undefined ? newest.hash : undefined;
      const e = a.entry as CatalogEntry; // acceptedCatalogs drops a removal
      return { project: a.project, type: e.type, lifecycle: e.lifecycle, hash: a.hash, ...(waiting ? { waiting } : {}) };
    });
    return Response.json({ ok: true, projects, problems: graph.problems().length }, NO_STORE);
  }
  if (req.method === "GET" && path.startsWith("/api/catalog/")) {
    if (!cs.graph) return bad(503, "the catalogue is not enabled");
    let name: string;
    try { name = decodeURIComponent(path.slice("/api/catalog/".length)); } catch { return bad(400, "bad project"); }
    if (!NAME_RE.test(name)) return bad(400, "bad project");
    const block = catalogBlock(d, name);
    return block ? Response.json(block, NO_STORE) : bad(404, "no catalogue entry");
  }
  if (req.method === "POST" && (path === "/api/catalog/accept" || path === "/api/catalog/reject")) {
    const body = (await req.json().catch(() => ({}))) as { project?: unknown; hash?: unknown };
    if (typeof body.project !== "string" || !NAME_RE.test(body.project) || typeof body.hash !== "string" || !HASH_RE.test(body.hash)) return bad(400, "project and hash required");
    const out = answerCatalog(ledger, { project: body.project, hash: body.hash, how: path.endsWith("accept") ? "accept" : "reject", by, now: d.now() });
    return Response.json(out, { status: out.ok ? 200 : 409, ...NO_STORE });
  }

  if (req.method === "GET" && path === "/api/compat") {
    const graph = cs.graph?.();
    if (!graph) return bad(503, "compatibility is not enabled");
    const api = url.searchParams.get("api") ?? "";
    const env = url.searchParams.get("env") ?? undefined;
    if (!NAME_RE.test(api) || (env !== undefined && !isEnv(env))) return bad(400, "a known api (and env) is required");
    const m = matrixView({ ledger, graph }, api, env as Environment | undefined);
    return m ? Response.json({ ok: true, ...m }, NO_STORE) : bad(404, "no accepted provider for this API");
  }
  if (req.method === "POST" && path === "/api/compat/check") {
    const graph = cs.graph?.();
    if (!graph || !cs.compat) return bad(503, "compatibility checks are not enabled");
    const body = (await req.json().catch(() => ({}))) as { api?: unknown; env?: unknown };
    if (typeof body.api !== "string" || !NAME_RE.test(body.api) || (body.env !== undefined && (typeof body.env !== "string" || !isEnv(body.env)))) return bad(400, "a known api (and env) is required");
    if (!graph.providerOf(body.api)) return bad(404, "no accepted provider for this API");
    // The check runs in the background (it can take minutes); the matrix is read again when it ends.
    faults.contain("web.compatCheck", cs.compat.check(body.api, body.env as Environment | undefined, by));
    return Response.json({ ok: true, started: true }, { status: 202, ...NO_STORE });
  }
  return bad(404, "not found");
}
