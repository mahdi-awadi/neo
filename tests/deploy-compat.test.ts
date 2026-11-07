import { describe, expect, test } from "bun:test";
import { autoRollbackAllowed, compatFor, migrationFiles } from "../src/engine/deploy-compat";

describe("migrationFiles", () => {
  test("keeps matching files in order, no duplicates", () => {
    expect(migrationFiles(["src/a.ts", "db/migrations/002.sql", "db/migrations/001.sql", "db/migrations/002.sql"],
      ["db/migrations/*.sql"])).toEqual(["db/migrations/002.sql", "db/migrations/001.sql"]);
  });
  test("supports ** and several globs", () => {
    expect(migrationFiles(["a/b/c/1.sql", "x.prisma"], ["**/*.sql", "*.prisma"])).toEqual(["a/b/c/1.sql", "x.prisma"]);
  });
  test("no globs, no changes, or an invalid glob match nothing", () => {
    expect(migrationFiles(["a.sql"], [])).toEqual([]);
    expect(migrationFiles([], ["*.sql"])).toEqual([]);
    expect(migrationFiles(["a.sql"], ["[unclosed"])).toEqual([]);
  });
});

describe("compatFor", () => {
  const f = ["m/1.sql", "m/2.sql"];
  test("no files -> none, even when the live sha is unknown", () => {
    expect(compatFor({ migrations: [], claims: [], liveKnown: true })).toBe("none");
    expect(compatFor({ migrations: [], claims: [], liveKnown: false })).toBe("none");
  });
  test("all covered backward -> backward", () => {
    expect(compatFor({ migrations: f, claims: [{ files: ["m/1.sql"], compat: "backward" }, { files: ["m/2.sql"], compat: "backward" }], liveKnown: true })).toBe("backward");
  });
  test("one forward_only -> forward_only; it wins over backward on the same file", () => {
    expect(compatFor({ migrations: f, claims: [{ files: f, compat: "backward" }, { files: ["m/2.sql"], compat: "forward_only" }], liveKnown: true })).toBe("forward_only");
  });
  test("one uncovered file -> unknown (also beside a forward_only)", () => {
    expect(compatFor({ migrations: f, claims: [{ files: ["m/1.sql"], compat: "backward" }], liveKnown: true })).toBe("unknown");
    expect(compatFor({ migrations: f, claims: [{ files: ["m/1.sql"], compat: "forward_only" }], liveKnown: true })).toBe("unknown");
    expect(compatFor({ migrations: f, claims: [], liveKnown: true })).toBe("unknown");
  });
  test("liveKnown false with files -> unknown", () => {
    expect(compatFor({ migrations: f, claims: [{ files: f, compat: "backward" }], liveKnown: false })).toBe("unknown");
  });
});

describe("autoRollbackAllowed", () => {
  test("true only for none and backward", () => {
    expect(autoRollbackAllowed("none")).toBe(true);
    expect(autoRollbackAllowed("backward")).toBe(true);
    expect(autoRollbackAllowed("forward_only")).toBe(false);
    expect(autoRollbackAllowed("unknown")).toBe(false);
  });
});
