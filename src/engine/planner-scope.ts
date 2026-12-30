import type { PlannerContext } from "./planner-types";
import type { workspaceSources } from "./workspace";
import { canDelegatePortfolio, portfolioScope } from "./workspace-portfolio";

/** Due notices remain eligible when a known checkout drops below the Workspace display cap. */
export function plannerContext(
  sources: ReturnType<typeof workspaceSources>, workRoot: string | undefined, now: number,
): PlannerContext {
  const scopes: PlannerContext["scopes"][number][] = [];
  for (const [project, folder] of sources.byName) {
    if (sources.ambiguous.has(project)) continue;
    const scope = portfolioScope(project, folder);
    if (!scope || !canDelegatePortfolio(scope, workRoot)) continue;
    scopes.push({ kind: "project", project, stamp: scope.stamp, environment: "dev" });
  }
  return { now, scopes: scopes.sort((a, b) => a.project.localeCompare(b.project)), partial: sources.ambiguous.size > 0 };
}
