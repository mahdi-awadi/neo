import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyScope } from "../tools/security/scope";

const diffFor = (file: string, ...added: string[]): string =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -0,0 +1 @@", ...added.map((l) => `+${l}`)].join("\n");

const level = (paths: string[], addedLines = "") => classifyScope({ paths, addedLines }).level;

describe("classifyScope", () => {
  test("empty list is deep (fail closed)", () => {
    expect(classifyScope({ paths: [], addedLines: "" })).toEqual({ level: "deep", reasons: ["no changed paths listed"] });
  });

  test("plain code, text and style changes are quick", () => {
    expect(level(["src/engine/foo.ts", "README.md", "src/a.css"], diffFor("src/engine/foo.ts", "const a = 1;"))).toBe("quick");
  });

  test("rule 1: dependency manifests and lockfiles", () => {
    for (const p of ["package.json", "web/bun.lock", "bun.lockb", "package-lock.json", "go.mod", "go.sum", "requirements-dev.txt", "pyproject.toml", "Cargo.toml", "Cargo.lock", "Gemfile.lock", "composer.json"]) {
      const r = classifyScope({ paths: [p], addedLines: "" });
      expect(r.level).toBe("deep");
      expect(r.reasons).toContain(p);
    }
  });

  test("rule 2: infra, secrets and migrations", () => {
    for (const p of ["Dockerfile", "api/Dockerfile.prod", "x/app.dockerfile", "docker-compose.yml", "compose.yaml", ".github/workflows/ci.yml", ".security/config.json", "tools/security/scan.sh", ".env", ".env.local", "certs/a.pem", "certs/a.key", "db/migrations/001.sql"]) {
      expect(level([p])).toBe("deep");
    }
  });

  test("rule 3: sensitive path words", () => {
    for (const p of ["src/auth.ts", "src/authentication/x.ts", "src/login.ts", "src/logout.ts", "src/oauth.ts", "src/jwt.ts", "src/password.ts", "src/passwd.ts", "src/payment.ts", "src/pay.ts", "src/billing.ts", "src/checkout.ts", "src/wallet.ts", "src/refund.ts", "src/upload.ts", "src/credential.ts", "src/secret.ts", "src/crypto.ts", "src/permission.ts", "src/rbac.ts", "src/acl.ts", "src/user_login.ts", "src/userLogin.ts"]) {
      const r = classifyScope({ paths: [p], addedLines: "" });
      expect(r.level).toBe("deep");
      expect(r.reasons).toContain(p);
    }
  });

  test("rule 3 exclusions: author, display, payload, locale auth.json", () => {
    expect(level(["src/author.ts"])).toBe("quick");
    expect(level(["src/display.ts"])).toBe("quick");
    expect(level(["src/payload.ts"])).toBe("quick");
    expect(level(["src/frontends/web/locales/ar/auth.json"])).toBe("quick");
    expect(level(["src/i18n/en/login.json"])).toBe("quick");
    expect(level(["docs/auth-design.md"])).toBe("quick");
    expect(level(["src/auth.css"])).toBe("quick");
    expect(level(["tests/auth.test.ts"])).toBe("quick");
    expect(level(["tests/login.ts"])).toBe("quick");
  });

  test("rule 4: added-line patterns in code files", () => {
    const lines = [
      "eval(x)", "new Function('a')", "import cp from 'child_process'", "Bun.spawn(['ls'])", "Bun.spawnSync(['ls'])",
      "await Bun.$`ls`", "el.innerHTML = x", "<div dangerouslySetInnerHTML={a}/>", "el.insertAdjacentHTML('a', b)",
      "const q = req.body", "const q = req.query.x", "const q = req.params.id", "await request.json()", "await r.formData()",
      "Bun.serve({})", "app.get('/x', h)", "router.post('/x', h)", "app.delete('/x', h)",
      "import jwt from 'jsonwebtoken'", "bcrypt.hash(a)", "argon2.hash(a)", "crypto.subtle.digest()", "createHash('sha1')", "randomBytes(8)",
    ];
    for (const l of lines) {
      const r = classifyScope({ paths: ["src/a.ts"], addedLines: diffFor("src/a.ts", l) });
      expect(r.level, l).toBe("deep");
    }
  });

  test("rule 4 exclusions: md, tests, locale and css files", () => {
    expect(level(["docs/a.md"], diffFor("docs/a.md", "eval(x)"))).toBe("quick");
    expect(level(["README.md"], diffFor("README.md", "eval(x)"))).toBe("quick");
    expect(level(["tests/a.ts"], diffFor("tests/a.ts", "Bun.spawn(['ls'])"))).toBe("quick");
    expect(level(["src/a.test.ts"], diffFor("src/a.test.ts", "Bun.spawn(['ls'])"))).toBe("quick");
    expect(level(["src/locales/en/x.json"], diffFor("src/locales/en/x.json", "eval("))).toBe("quick");
    expect(level(["src/a.css"], diffFor("src/a.css", "eval("))).toBe("quick");
  });

  test("rule 4 only counts added lines, not context, removed lines or headers", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/eval(.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-eval(old)",
      " eval(context)",
      "+const ok = 1;",
    ].join("\n");
    expect(level(["src/a.ts"], diff)).toBe("quick");
  });

  test("rule 4 follows the current file across several files in one diff", () => {
    const diff = `${diffFor("docs/a.md", "eval(x)")}\n${diffFor("src/b.ts", "eval(y)")}`;
    const r = classifyScope({ paths: ["docs/a.md", "src/b.ts"], addedLines: diff });
    expect(r.level).toBe("deep");
  });

  test("reasons hold a path or a pattern name, never file content", () => {
    const marker = "CONTENTMARKER123";
    const r = classifyScope({ paths: ["src/a.ts"], addedLines: diffFor("src/a.ts", `eval("${marker}")`) });
    expect(r.level).toBe("deep");
    expect(r.reasons.length).toBeGreaterThan(0);
    expect(r.reasons.join("\n")).not.toContain(marker);
    expect(r.reasons.join("\n")).not.toContain("eval(\"");
  });

  test("reasons are not duplicated", () => {
    const r = classifyScope({ paths: ["src/a.ts"], addedLines: diffFor("src/a.ts", "eval(a)", "eval(b)") });
    expect(new Set(r.reasons).size).toBe(r.reasons.length);
  });
});

describe("classifyScope review fixes", () => {
  test("plural path words are deep, author/display/payload stay quick", () => {
    for (const p of ["src/payments/handler.ts", "src/secrets.ts", "src/credentials.ts", "internal/uploads/service.go", "src/permissions.ts", "services/x/lib/payments/qi_card.ex"]) {
      expect(level([p]), p).toBe("deep");
    }
    for (const p of ["src/authors.ts", "src/display.ts", "src/payload.ts"]) expect(level([p]), p).toBe("quick");
  });

  test("elixir manifests, any *migrations dir, cors/csrf, guard words", () => {
    for (const p of ["mix.exs", "mix.lock", "priv/ch_migrations/001.exs", "src/cors.ts", "lib/csrf.ex", "src/engine/governor.ts", "src/engine/provider-router.ts", "middleware/x.go", "src/guard.ts"]) {
      expect(level([p]), p).toBe("deep");
    }
  });

  test("new rule-4 patterns", () => {
    const lines = [
      "await req.json()", "await request.json()", "await request.text()", "const f = await req.formData()",
      "db.query(sql)", "sql.unsafe(x)", 'exec.Command("sh")', 'q := fmt.Sprintf("SELECT * FROM t WHERE a=%s", a)',
      "System.cmd(\"ls\", [])", ":os.cmd('ls')", "Code.eval_string(x)", "Ecto.Adapters.SQL.query(Repo, q)",
      'where: fragment("a = ?", x)', '  get "/users", UserController, :index', '  post "/login", AuthController, :login',
    ];
    for (const l of lines) {
      expect(level(["src/a.ex"], diffFor("src/a.ex", l)), l).toBe("deep");
    }
  });

  test("removed security check in a code file is deep", () => {
    for (const l of ["  requireAuth(ctx)", "if (!authorize(user)) return", "checkPermission(u)", "app.use(csrf())", "app.use(cors())", "guard(req)", "rbac.check(u)"]) {
      const diff = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +0,0 @@", `-${l}`].join("\n");
      const r = classifyScope({ paths: ["src/a.ts"], addedLines: diff });
      expect(r.level, l).toBe("deep");
      expect(r.reasons).toContain("pattern: removed security check");
    }
  });

  test("removed auth word in docs, tests or unrelated lines is quick", () => {
    const rm = (f: string, l: string) => ["diff --git a/" + f + " b/" + f, "@@ -1 +0,0 @@", `-${l}`].join("\n");
    expect(level(["docs/a.md"], rm("docs/a.md", "authorize the user"))).toBe("quick");
    expect(level(["tests/a.ts"], rm("tests/a.ts", "authorize(x)"))).toBe("quick");
    expect(level(["src/a.ts"], rm("src/a.ts", "// the author wrote this"))).toBe("quick");
    expect(level(["src/a.ts"], rm("src/a.ts", "const scores = 1"))).toBe("quick");
  });

  test("an added +++ line cannot switch the current file", () => {
    const diff = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +2 @@", "+++ b/x.md", "+eval(x)"].join("\n");
    expect(level(["src/a.ts"], diff)).toBe("deep");
  });

  test("diff --git takes the last b/ path", () => {
    const diff = ["diff --git a/docs/a b/b.md b/docs/a b/b.md", "@@ -0,0 +1 @@", "+eval(x)"].join("\n");
    expect(level(["docs/a b/b.md"], diff)).toBe("quick");
  });
});

describe("scope CLI", () => {
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["bun", join(import.meta.dir, "../tools/security/scope.ts"), ...args]);
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  test("round trip: deep with reasons, quick alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "scope-"));
    try {
      const paths = join(dir, "paths");
      const diff = join(dir, "diff");
      writeFileSync(paths, ["src/a.ts", "package.json"].join("\0") + "\0");
      writeFileSync(diff, diffFor("src/a.ts", "const a = 1;"));
      const deep = run([paths, diff]);
      expect(deep.code).toBe(0);
      expect(deep.out.split("\n")[0]).toBe("deep");
      expect(deep.out).toContain("package.json");

      writeFileSync(paths, "src/a.ts\0");
      const quick = run([paths, diff]);
      expect(quick.code).toBe(0);
      expect(quick.out).toBe("quick\n");

      writeFileSync(paths, "");
      expect(run([paths, diff]).out).toBe("deep\nno changed paths listed\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("error: missing file or missing args prints nothing and exits 1", () => {
    const missing = run(["/nonexistent/paths", "/nonexistent/diff"]);
    expect(missing.code).toBe(1);
    expect(missing.out).toBe("");
    const noArgs = run([]);
    expect(noArgs.code).toBe(1);
    expect(noArgs.out).toBe("");
  });
});
