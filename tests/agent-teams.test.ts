import { test, expect } from "bun:test";
import { frontendBackend, teamLeadPreamble } from "../src/engine/agent-teams";

test("frontendBackend defines exactly backend + frontend, each with sensible tools + inherit model", () => {
  expect(Object.keys(frontendBackend()).sort()).toEqual(["backend", "frontend"]);
  for (const agent of Object.values(frontendBackend())) {
    expect(agent.description.length).toBeGreaterThan(0);
    expect(agent.prompt.length).toBeGreaterThan(0);
    expect(agent.model).toBe("inherit"); // inherit the dispatch worker's model, no per-team override
    for (const t of ["Read", "Write", "Edit", "Bash", "Grep", "Glob"]) {
      expect(agent.tools).toContain(t);
    }
  }
});

test("the backend agent is scoped to server/API work, the frontend agent to UI/client work", () => {
  expect(frontendBackend().backend.description.toLowerCase()).toContain("backend");
  expect(frontendBackend().frontend.description.toLowerCase()).toContain("frontend");
});

test("teamLeadPreamble names both agents, states the file-ownership rule + shared-contract coordination, then the task verbatim", () => {
  const out = teamLeadPreamble("BUILD THE DASHBOARD");
  expect(out).toContain("backend"); // delegate to the backend agent
  expect(out).toContain("frontend"); // delegate to the frontend agent
  expect(out.toLowerCase()).toContain("file ownership"); // non-overlapping path boundaries
  expect(out.toLowerCase()).toContain("contract"); // coordinate via a shared contract file (no direct messaging)
  expect(out.endsWith("BUILD THE DASHBOARD")).toBe(true); // the original brief is appended verbatim, last
});

// ---- T16: caps and the return contract (AC S.1, S.4) ----
import { RETURN_CONTRACT } from "../src/engine/standing-rules";

test("frontendBackend() with no caps matches today's definitions: no maxTurns, no autoCompactWindow", () => {
  const t = frontendBackend();
  for (const a of Object.values(t)) {
    expect("maxTurns" in a).toBe(false);
    expect("autoCompactWindow" in a).toBe(false);
  }
  expect(frontendBackend({})).toEqual(t);
});

test("frontendBackend(caps) puts each agent's own caps on its definition; zero or missing is left off", () => {
  const t = frontendBackend({
    backend: { maxTurns: 30, autoCompactWindow: 150000 },
    frontend: { maxTurns: 0, autoCompactWindow: 0 },
  });
  expect(t.backend.maxTurns).toBe(30);
  expect(t.backend.autoCompactWindow).toBe(150000);
  expect("maxTurns" in t.frontend).toBe(false);
  expect("autoCompactWindow" in t.frontend).toBe(false);
});

test("the backend and frontend prompts end with the return contract exactly once", () => {
  for (const a of Object.values(frontendBackend())) {
    expect(a.prompt.endsWith(RETURN_CONTRACT)).toBe(true);
    expect(a.prompt.split(RETURN_CONTRACT).length - 1).toBe(1);
  }
});

test("frontendBackend() returns fresh objects each call", () => {
  const a = frontendBackend();
  a.backend.tools!.push("X");
  expect(frontendBackend().backend.tools).not.toContain("X");
});
