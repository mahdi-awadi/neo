import { expect, spyOn, test } from "bun:test";
import * as todoQueues from "../src/engine/todo-queue";
import { exercise } from "../tools/bench/portfolio/worker";
import { score } from "../tools/bench/portfolio/trace";

test.each([false, true])("the next wave counts eligible projects after their exact completions (delayed=%s)", async delay => {
  const create = todoQueues.createTodoQueue;
  let observed = false;
  const calls = spyOn(todoQueues, "createTodoQueue").mockImplementation(deps => create({
    ...deps,
    onDone(todo) {
      if (todo.project === "P01") {
        observed = true;
        if (delay) {
          setImmediate(() => setImmediate(() => deps.onDone?.(todo)));
          return;
        }
      }
      deps.onDone?.(todo);
    },
  }));
  try {
    const sample = await exercise([
      { project: "P01", approval: false, rank: 1 },
      { project: "P02", approval: false, rank: 2 },
      { project: "P02", approval: false, rank: 3 },
      { project: "P02", approval: true, rank: 4 },
    ], "git");
    const [lastInFirst, firstInSecond, , approval] = sample.events;
    expect(observed).toBe(true);
    expect(approval!.released).toBeGreaterThanOrEqual(Math.max(lastInFirst!.done!, firstInSecond!.done!));
    expect(score(sample.events)).toMatchObject({ jobs: 4, missing: 0, unstarted: 0, violations: 0, duplicates: 0, starved: [] });
  } finally {
    calls.mockRestore();
  }
}, 5_000);
