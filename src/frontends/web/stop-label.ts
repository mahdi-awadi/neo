// What a project row's stop control says it stops (ADR-0167): the running task, this run, or an idle project.
// Pure, so both languages are unit-tested.
import type { ProjectStop } from "../../engine/dashboard";

export function stopLabel(stop: ProjectStop, state: string): [key: string, vars?: { id: number }] {
  if (stop.kind === "task" && stop.todoId !== undefined) return ["projects.stopTask", { id: stop.todoId }];
  return [state === "idle" ? "projects.closeIdle" : "projects.stopRun"];
}
