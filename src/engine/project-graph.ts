// The project graph (W6 spec 4.5, ADR-0103): who provides and consumes which API, who depends on whom, the blast radius
// of a change, and the problems (dangling refs, cycles, conflicts). Pure over the accepted catalogue entries: no I/O,
// the one outside fact (does a project folder exist) is injected. Every value handed out is frozen. Fails closed:
// a name or API claimed twice counts for nobody, so no change-set can rest on it.
import type { ApiEntry, CatalogEntry } from "./catalog";

export interface AcceptedCatalog { project: string; folder: string; hash: string; entry: CatalogEntry; acceptedAt: number }
export interface BlastRadius { project: string; direct: string[]; transitive: string[]; viaApi: Record<string, string[]> }
export type GraphProblem =
  | { kind: "dangling"; project: string; ref: string }
  | { kind: "cycle"; path: string[] }
  | { kind: "conflict"; what: "api" | "name"; name: string; projects: string[] };
export interface ProjectGraph {
  entry(project: string): AcceptedCatalog | undefined;
  projects(): readonly string[];
  providerOf(api: string): { project: string; api: ApiEntry } | undefined;
  consumersOf(api: string): readonly string[];
  dependencies(project: string, depth: number): readonly string[];
  blastRadius(project: string): BlastRadius;
  problems(): readonly GraphProblem[];
  stamp(): string;
}

const sorted = (xs: Iterable<string>): string[] => [...xs].sort();
const freezeAll = <T extends readonly unknown[]>(a: T): T => Object.freeze(a);

export function buildGraph(entries: readonly AcceptedCatalog[], d: { projectExists: (name: string) => boolean }): ProjectGraph {
  const problems: GraphProblem[] = [];
  const stamp = sorted(entries.map((e) => `${e.project}:${e.hash}`)).join("\n");

  // names: a name used by two entries counts for neither
  const byName = new Map<string, AcceptedCatalog[]>();
  for (const e of entries) byName.set(e.entry.name, [...(byName.get(e.entry.name) ?? []), e]);
  const kept = new Map<string, AcceptedCatalog>();
  for (const [name, list] of [...byName].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (list.length > 1) problems.push({ kind: "conflict", what: "name", name, projects: sorted(list.map((x) => x.project)) });
    else kept.set(list[0]!.project, list[0]!);
  }
  // a project key that two entries share would also be ambiguous
  const projectNames = new Map<string, string>(); // component name -> project
  for (const e of kept.values()) projectNames.set(e.entry.name, e.project);

  // APIs
  const providersOf = new Map<string, Array<{ project: string; api: ApiEntry }>>();
  for (const e of kept.values()) {
    for (const a of e.entry.provides) providersOf.set(a.name, [...(providersOf.get(a.name) ?? []), { project: e.project, api: a }]);
  }
  const provider = new Map<string, { project: string; api: ApiEntry }>();
  for (const [name, list] of [...providersOf].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const projs = sorted(new Set(list.map((x) => x.project)));
    if (list.length > 1) problems.push({ kind: "conflict", what: "api", name, projects: projs });
    else provider.set(name, Object.freeze({ project: list[0]!.project, api: Object.freeze({ ...list[0]!.api }) }));
  }
  const consumers = new Map<string, Set<string>>();
  for (const e of kept.values()) for (const a of e.entry.consumes) (consumers.get(a) ?? consumers.set(a, new Set()).get(a)!).add(e.project);

  // edges and dangling refs
  const fwd = new Map<string, Set<string>>();
  const rev = new Map<string, Set<string>>();
  const link = (p: string, q: string): void => {
    if (p === q) return;
    (fwd.get(p) ?? fwd.set(p, new Set()).get(p)!).add(q);
    (rev.get(q) ?? rev.set(q, new Set()).get(q)!).add(p);
  };
  for (const e of [...kept.values()].sort((a, b) => (a.project < b.project ? -1 : 1))) {
    for (const dep of e.entry.dependsOn) {
      if (dep.kind !== "component") continue;
      const target = projectNames.get(dep.name);
      if (target) link(e.project, target);
      else if (!d.projectExists(dep.name)) problems.push({ kind: "dangling", project: e.project, ref: `component:${dep.name}` });
    }
    for (const api of e.entry.consumes) {
      const p = provider.get(api);
      if (p) link(e.project, p.project);
      else if (!providersOf.has(api)) problems.push({ kind: "dangling", project: e.project, ref: `api:${api}` });
    }
  }

  // cycles: depth-first, each distinct cycle once, rotated to start at its smallest project
  const seenCycles = new Set<string>();
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (p: string): void => {
    state.set(p, 1); stack.push(p);
    for (const q of sorted(fwd.get(p) ?? [])) {
      if (state.get(q) === 1) {
        const cyc = stack.slice(stack.indexOf(q));
        const min = cyc.reduce((m, x) => (x < m ? x : m), cyc[0]!);
        const i = cyc.indexOf(min);
        const path = [...cyc.slice(i), ...cyc.slice(0, i)];
        const key = path.join(">");
        if (!seenCycles.has(key)) { seenCycles.add(key); problems.push({ kind: "cycle", path: [...path, path[0]!] }); }
      } else if (!state.has(q)) visit(q);
    }
    stack.pop(); state.set(p, 2);
  };
  for (const p of sorted(kept.keys())) if (!state.has(p)) visit(p);

  // closure by levels, cycle-safe
  const closure = (start: string, edges: Map<string, Set<string>>, depth: number): string[][] => {
    const seen = new Set([start]);
    let level = [start];
    const levels: string[][] = [];
    for (let i = 0; i < depth && level.length; i++) {
      const next = new Set<string>();
      for (const p of level) for (const q of edges.get(p) ?? []) if (!seen.has(q)) { seen.add(q); next.add(q); }
      level = sorted(next);
      if (level.length) levels.push(level);
    }
    return levels;
  };

  const frozenProblems = freezeAll(problems.map((p) => Object.freeze(p)));
  const projects = freezeAll(sorted(kept.keys()));
  return Object.freeze({
    entry: (project: string) => kept.get(project),
    projects: () => projects,
    providerOf: (api: string) => provider.get(api),
    consumersOf: (api: string) => freezeAll(sorted(consumers.get(api) ?? [])),
    dependencies: (project: string, depth: number) =>
      freezeAll(sorted(closure(project, fwd, Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0).flat())),
    blastRadius: (project: string): BlastRadius => {
      const levels = closure(project, rev, Number.MAX_SAFE_INTEGER);
      const viaApi: Record<string, readonly string[]> = {};
      for (const a of kept.get(project)?.entry.provides ?? []) if (provider.get(a.name)?.project === project) viaApi[a.name] = freezeAll(sorted(consumers.get(a.name) ?? []));
      return Object.freeze({
        project, direct: freezeAll([...(levels[0] ?? [])]),
        transitive: freezeAll(sorted(levels.slice(1).flat())), viaApi: Object.freeze(viaApi),
      }) as BlastRadius;
    },
    problems: () => frozenProblems,
    stamp: () => stamp,
  });
}

export const EMPTY_GRAPH: ProjectGraph = buildGraph([], { projectExists: () => false });
