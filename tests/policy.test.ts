import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY_CFG, type PolicyCfg } from "../src/engine/deploy-cfg";
import { createProjectRegistry } from "../src/engine/project-registry";
import {
  BUILTIN_DEFAULT_EFFECT, BUILTIN_RULES, FLOOR_RULES, GIT_TEXT_SUBCOMMANDS, TEXT_PROGRAMS, compilePolicy, policyHit, ruleReason,
  validateOperatorRule, type PolicyEffect, type PolicyMatcher, type PolicyRegistry, type PolicyRow,
} from "../src/engine/policy";

// The deploy key's file name is built, not written out, so this test file names no key path in plain text.
const KEY_NAME = ["neo", "deploy", "prod-1"].join("-");
const KEY = `/root/.ssh/${KEY_NAME}`;

const registry: PolicyRegistry = {
  endpoints: () => ({
    names: new Map([
      ["prod-1", { env: "prod" as const }], ["prod-1.example.net", { env: "prod" as const }], ["203.0.113.10", { env: "prod" as const }],
      ["2001:db8::10", { env: "prod" as const }], ["shop.example.com", { env: "prod" as const }], ["api.shop.example.com", { env: "prod" as const }],
      ["stage-1", { env: "staging" as const }],
    ]),
    suffixes: [{ suffix: ".apps.example.org", env: "prod" as const }],
    dockerContexts: new Map([["prod-ctx", "prod" as const]]),
    kubeContexts: new Map([["prod-k8s", "prod" as const]]),
  }),
  hosts: () => [{ name: "prod-1", env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux",
    ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: KEY, hostKey: "ssh-ed25519 AAAA" } }],
};

const work = mkdtempSync(join(tmpdir(), "policy-"));
const folder = join(work, "shop");
const prodOps = join(work, "prod-ops");
mkdirSync(folder);
mkdirSync(prodOps);
const engineDeploy = join(work, "neo", "data", "deploy");
mkdirSync(engineDeploy, { recursive: true });
mkdirSync(join(folder, "data", "deploy"), { recursive: true });

function make(over: { mode?: PolicyCfg["prodRules"]; rows?: PolicyRow[]; shell?: string[]; neoEnv?: boolean } = {}) {
  return compilePolicy({
    registry, rows: over.rows ?? [], neoEnv: over.neoEnv ?? true, engineOnlyPaths: [engineDeploy], deployUser: "neo-deploy", workRoot: work,
    cfg: { ...DEFAULT_POLICY_CFG, prodRules: over.mode ?? "enforce", prodShellFolders: over.shell ?? [] },
  });
}
const enforce = make();
const bash = (c: string, p = enforce, f = folder) => policyHit(p, "Bash", { command: c }, f);
const off = (n: (typeof BUILTIN_RULES)[number]): PolicyRow => ({ key: n, origin: "builtin", matcher: { kind: "builtin", name: n }, effect: "off" });

describe("constants", () => {
  test("the sets are what the spec says", () => {
    expect(FLOOR_RULES).toEqual(["deploy-identity", "neo-env"]);
    expect(BUILTIN_RULES).toHaveLength(8);
    expect(BUILTIN_DEFAULT_EFFECT["prod-docker-default"]).toBe("deny");
    expect(BUILTIN_DEFAULT_EFFECT["prod-browser"]).toBe("ask");
    expect(TEXT_PROGRAMS.has("grep")).toBe(true);
    expect(GIT_TEXT_SUBCOMMANDS.has("log")).toBe(true);
  });
  test("ruleReason names the rule and the deploy tools", () => {
    const r = ruleReason("prod-endpoint", "prod-1");
    expect(r).toContain("prod-1");
    expect(r).toContain("deploy_propose");
    expect(r).toContain("[rule prod-endpoint]");
  });
});

describe("prod-endpoint (AC 5.4.2)", () => {
  const matched = [
    "cd x && ssh prod-1 uptime", "FOO=1 curl https://api.shop.example.com/x", `sh -c "curl https://shop.example.com"`,
    "bash -lc 'ssh deploy@203.0.113.10 ls'", `eval "scp a prod-1.example.net:/tmp"`, "sudo -u x ssh PROD-1.EXAMPLE.NET",
    "xargs -n1 ssh 203.0.113.10", "ssh -J bastion [2001:db8::10]", `rsync -e "ssh -i k" ./d prod-1:/srv`,
    `psql "postgres://u:p@203.0.113.10:5432/db"`, "DATABASE_URL=postgres://u@prod-1.example.net/db bun run migrate",
    "npx playwright test --base-url=https://shop.example.com", "curl https://x.apps.example.org/", "curl --host=prod-1 x", "ssh -o ProxyJump=a,prod-1 h",
  ];
  test("each matched row is a prod-endpoint hit on its own", () => {
    const only = make({ rows: BUILTIN_RULES.filter((r) => r !== "prod-endpoint").map(off) });
    for (const c of matched) expect([c, bash(c, only)?.rule]).toEqual([c, "prod-endpoint"]);
  });
  test("each matched row is some hit with every default", () => {
    for (const c of matched) expect([c, bash(c) !== undefined]).toEqual([c, true]);
  });
  const clear = [
    "grep -rn shop.example.com src", "echo https://shop.example.com", "git log --grep shop.example.com", "curl https://api-dev.shop.example.com",
    "ssh devbox uptime", "ssh devbox grep prod-1 /etc/hosts", "curl https://example.apps.example.org.evil.io/", "cat prod-1.txt", "ls",
  ];
  test.each(clear)("does not match: %s", (c) => expect(bash(c)).toBeUndefined());
});

describe("effects, folders, modes (AC 5.4.3, 5.4.4, 5.4.12)", () => {
  test("ask is the default effect and deny names deploy_propose", () => {
    expect(bash("curl https://shop.example.com")?.effect).toBe("ask");
    expect(bash("docker context use prod-ctx")?.effect).toBe("deny");
    expect(bash("docker context use prod-ctx")?.reason).toContain("deploy_propose");
  });
  test("a row effect off gives no hit; a row effect deny wins", () => {
    const row = (effect: PolicyEffect): PolicyRow => ({ key: "prod-endpoint", origin: "builtin", matcher: { kind: "builtin", name: "prod-endpoint" }, effect });
    expect(bash("curl https://shop.example.com", make({ rows: [row("off")] }))).toBeUndefined();
    expect(bash("curl https://shop.example.com", make({ rows: [row("deny")] }))?.effect).toBe("deny");
  });
  const shell = make({ shell: [prodOps] });
  test("prodShellFolders downgrades exactly the four rules", () => {
    const at = (c: string) => bash(c, shell, prodOps);
    expect(at("curl https://shop.example.com")).toMatchObject({ rule: "prod-endpoint", effect: "ask_trusted" });
    expect(at("docker --context prod-ctx ps")).toMatchObject({ rule: "prod-docker", effect: "ask_trusted" });
    expect(at("kubectl --context prod-k8s get pods")).toMatchObject({ rule: "prod-kube", effect: "ask_trusted" });
    expect(at("ssh h 'psql -c x'")).toMatchObject({ rule: "remote-db", effect: "ask_trusted" });
    expect(at("ssh h 'docker compose up -d'")).toMatchObject({ rule: "remote-change", effect: "ask" });
    expect(at("docker context use prod-ctx")).toMatchObject({ effect: "deny" });
    expect(at("kubectx prod-k8s")).toMatchObject({ effect: "deny" });
    expect(policyHit(shell, "mcp__chrome__navigate_page", { url: "https://shop.example.com" }, prodOps)).toMatchObject({ effect: "ask" });
    expect(at("ssh neo-deploy@prod-1")).toMatchObject({ rule: "deploy-identity", effect: "deny" });
    expect(bash("curl https://shop.example.com", shell, folder)?.effect).toBe("ask");
    expect(bash("curl https://shop.example.com", shell, prodOps + "x")?.effect).toBe("ask");
  });
  test("observe marks built-ins observeOnly; floors and operator rules enforce", () => {
    const obs = make({ mode: "observe", rows: [{ key: "op-1", origin: "operator", matcher: { kind: "program", value: "terraform" }, effect: "ask" }] });
    expect(bash("curl https://shop.example.com", obs)).toMatchObject({ rule: "prod-endpoint", observeOnly: true });
    expect(bash("ssh neo-deploy@x", obs)).toMatchObject({ rule: "deploy-identity", observeOnly: false });
    expect(bash("terraform apply", obs)).toMatchObject({ rule: "op-1", observeOnly: false });
    expect(bash("terraform apply && curl https://shop.example.com", obs)).toMatchObject({ rule: "op-1", observeOnly: false });
    expect(bash("curl https://shop.example.com", make({ mode: "off" }))).toBeUndefined();
    expect(bash("ssh neo-deploy@x", make({ mode: "off" }))?.rule).toBe("deploy-identity");
  });
});

describe("prod-docker and prod-kube (AC 5.4.5, 5.4.6)", () => {
  test.each([
    "docker --context prod-ctx ps", "docker -H ssh://u@x ps", "docker --host=tcp://10.0.0.5:2376 ps", "DOCKER_HOST=ssh://x docker compose up",
    "DOCKER_CONTEXT=prod-ctx docker ps", "docker context create r --docker host=ssh://u@x", "podman -H ssh://u@x ps", "docker-compose --context=prod-ctx up",
  ])("docker asks: %s", (c) => expect(bash(c)).toMatchObject({ rule: "prod-docker", effect: "ask" }));
  test.each(["docker context use prod-ctx", "export DOCKER_HOST=ssh://x", "export DOCKER_CONTEXT=prod-ctx"])("docker default denies: %s", (c) =>
    expect(bash(c)).toMatchObject({ rule: "prod-docker-default", effect: "deny" }));
  test.each(["docker ps", "docker compose up -d", "docker --context default ps", "docker context use default", "export DOCKER_HOST=unix:///var/run/docker.sock"])(
    "docker no hit: %s", (c) => expect(bash(c)).toBeUndefined());
  test.each(["kubectl --context prod-k8s get pods", "helm --kube-context=prod-k8s ls", "KUBECONFIG=/tmp/k kubectl get pods"])("kube asks: %s", (c) =>
    expect(bash(c)).toMatchObject({ rule: "prod-kube", effect: "ask" }));
  test.each(["kubectl config use-context prod-k8s", "kubectx prod-k8s"])("kube default denies: %s", (c) =>
    expect(bash(c)).toMatchObject({ rule: "prod-kube-default", effect: "deny" }));
  test.each(["kubectl --context dev get pods", "kubectl config use-context minikube", "kubectl get pods"])("kube no hit: %s", (c) => expect(bash(c)).toBeUndefined());
});

describe("remote-change and remote-db (AC 5.4.7, 5.4.8)", () => {
  test.each([
    "ssh h 'docker compose up -d'", "ssh h sudo systemctl restart api", "ssh h 'cat > /etc/x'", "ssh h bash -s < s.sh", "ssh h <<'EOF'\nls\nEOF",
    "cat s.sh | ssh h bash", "scp f h:/x", "ssh h 'git pull'", "ssh h docker exec api sh", "ssh h 'sed -i s/a/b/ /etc/x'", "ssh h reboot", "ssh h apt-get install x",
    "ssh h 'ls; rm -rf /tmp/x' ", "rsync -a ./d h:/srv", "ssh h 'ssh h2 systemctl stop x'", "ssh -p",
  ])("remote-change: %s", (c) => expect(bash(c)).toMatchObject({ rule: "remote-change", effect: "ask" }));
  test.each(["ssh h 'docker ps'", "ssh h uptime", "scp h:/x .", "ssh h 'ls 2>/dev/null'", "ssh h systemctl status api", "ssh h", "rsync h:/a ./b"])(
    "no remote-change: %s", (c) => expect(bash(c)?.rule).not.toBe("remote-change"));
  test.each(["ssh h 'psql -c \"select 1\"'", "ssh h docker exec db psql", "ssh h sudo -u postgres psql", "ssh h docker exec -it -u 1 db psql -c x", "ssh h redis-cli ping"])(
    "remote-db: %s", (c) => expect(bash(c)).toMatchObject({ rule: "remote-db", effect: "ask" }));
  test("a local psql is not remote-db", () => expect(bash("psql -c 'select 1'")).toBeUndefined());
  test("the strictest hit wins: scp to a prod host, in a listed folder remote-change beats prod-endpoint", () => {
    expect(bash("scp f prod-1:/x")?.effect).toBe("ask");
    expect(bash("scp f prod-1:/x", make({ shell: [prodOps] }), prodOps)).toMatchObject({ rule: "remote-change", effect: "ask" });
  });
});

describe("prod-browser (AC 5.4.9)", () => {
  const tools = DEFAULT_POLICY_CFG.browserTools;
  test.each(tools)("%s with a prod url asks, with a dev url does not", (t) => {
    expect(policyHit(enforce, t, { url: "https://shop.example.com/a" }, folder)).toMatchObject({ rule: "prod-browser", effect: "ask" });
    expect(policyHit(enforce, t, { url: "https://dev.shop.example.com/a" }, folder)).toBeUndefined();
    expect(policyHit(enforce, t, { action: "list" }, folder)).toBeUndefined();
  });
  test("WebFetch and other tools are unchanged", () => {
    expect(policyHit(enforce, "WebFetch", { url: "https://shop.example.com" }, folder)).toBeUndefined();
  });
});

describe("floors (AC 5.4.10)", () => {
  test.each([
    ["Read", { file_path: join(engineDeploy, "state.json") }], ["Grep", { path: engineDeploy, pattern: "x" }], ["Glob", { pattern: join(engineDeploy, "**") }],
    ["Write", { file_path: KEY }], ["Edit", { file_path: engineDeploy }], ["Grep", { pattern: "x", glob: join(engineDeploy, "*.key") }],
  ] as const)("%s of the deploy identity is denied", (t, i) => expect(policyHit(enforce, t, { ...i }, folder)).toMatchObject({ rule: "deploy-identity", effect: "deny" }));
  test("a project's own data/deploy is not the engine's", () => {
    expect(policyHit(enforce, "Read", { file_path: join(folder, "data", "deploy", "x") }, folder)).toBeUndefined();
    expect(policyHit(enforce, "Read", { file_path: "data/deploy/x" }, folder)).toBeUndefined();
  });
  test("a symlink into the engine folder is judged where it leads", () => {
    const link = join(folder, "lnk");
    symlinkSync(engineDeploy, link);
    expect(policyHit(enforce, "Read", { file_path: join(link, "a") }, folder)?.rule).toBe("deploy-identity");
  });
  test.each([
    `cat ${KEY}`, `cp ${KEY} /tmp/k`, `cd /root/.ssh && cat ${KEY_NAME}`, "ssh neo-deploy@prod-1", "ssh -l neo-deploy x",
    "ssh -o User=neo-deploy x", "ssh ssh://neo-deploy@x", "scp neo-deploy@h:/a .", "sftp -o User=neo-deploy h", `rsync -e "ssh -l neo-deploy" a h:/b`,
    "echo neo-deploy/1", `ls ${engineDeploy}`, `cat x > ${engineDeploy}/y`, "ssh h 'ssh neo-deploy@z'", `bash -c 'cat ${KEY}'`, `grep k --file=${KEY}`,
  ])("Bash: %s", (c) => expect(bash(c, enforce)).toMatchObject({ rule: "deploy-identity", effect: "deny" }));
  test("neo-deploy as plain text in a harmless word is not a hit", () => {
    expect(bash("ssh devbox uptime")).toBeUndefined();
    expect(bash("git log --grep=neo-deploy-notes")).toBeUndefined();
  });
  test.each([
    "export NEO_ENV=prod", "NEO_ENV=dev bun x", "env NEO_ENV=x ls", "env -u NEO_ENV bash", "unset NEO_ENV", "declare -x NEO_ENV=1", "readonly NEO_ENV", "local NEO_ENV=1",
    `echo x >> "$CLAUDE_ENV_FILE"`, "echo x > ${CLAUDE_ENV_FILE}", "tee -a $CLAUDE_ENV_FILE", "sh -c 'export NEO_ENV=1'",
  ])("neo-env: %s", (c) => expect(bash(c)).toMatchObject({ rule: "neo-env", effect: "deny" }));
  test("neo-env is off when the feature is off", () => {
    expect(bash("export NEO_ENV=prod", make({ neoEnv: false }))).toBeUndefined();
    expect(bash("echo $NEO_ENV")).toBeUndefined();
  });
  test("floors are final: a floor beats a built-in on the same command", () => {
    expect(bash("ssh neo-deploy@prod-1 uptime")?.rule).toBe("deploy-identity");
  });
});

describe("failing readers are never an allow", () => {
  const throwing = { get command(): string { throw new Error("boom"); } };
  test("inside a floor: a deny hit", () => {
    expect(policyHit(enforce, "Bash", throwing, folder)).toMatchObject({ rule: "deploy-identity", effect: "deny" });
  });
  test("inside a built-in: an ask hit", () => {
    const hit = policyHit(enforce, "mcp__chrome__navigate_page", { get url(): string { throw new Error("boom"); } }, folder);
    expect(hit).toMatchObject({ rule: "prod-browser", effect: "ask" });
  });
  test("an unreadable ssh call is a remote change; a missing command is no hit", () => {
    expect(bash("ssh -p")).toMatchObject({ rule: "remote-change" });
    expect(policyHit(enforce, "Bash", {}, folder)).toBeUndefined();
  });
});

describe("operator rules (AC 5.4.13)", () => {
  const rows: PolicyRow[] = [
    { key: "op-1", origin: "operator", matcher: { kind: "endpoint", value: "staging.corp.test" }, effect: "ask" },
    { key: "op-2", origin: "operator", matcher: { kind: "program", value: "terraform" }, effect: "deny" },
    { key: "op-3", origin: "operator", matcher: { kind: "path", glob: "deploy/prod/**" }, effect: "ask" },
    { key: "op-4", origin: "operator", matcher: { kind: "tool", name: "mcp__x__danger" }, effect: "deny" },
    { key: "op-5", origin: "operator", matcher: { kind: "path", glob: `${work}/other/**` }, effect: "ask_trusted", project: "shop" },
    { key: "op-6", origin: "operator", matcher: { kind: "program", value: "make" }, effect: "off" },
    { key: "op-7", origin: "operator", matcher: { kind: "program", value: "rake" }, effect: "ask", project: "other" },
  ];
  const p = make({ mode: "off", rows });
  test("endpoint joins the endpoint test, program is the basename, tool is exact", () => {
    expect(bash("curl https://staging.corp.test/x", p)).toMatchObject({ rule: "op-1", effect: "ask", observeOnly: false });
    expect(bash("grep staging.corp.test f", p)).toBeUndefined();
    expect(bash("sudo /usr/bin/terraform apply", p)).toMatchObject({ rule: "op-2", effect: "deny" });
    expect(bash("ssh h terraform apply", p)).toMatchObject({ rule: "op-2" });
    expect(policyHit(p, "mcp__x__danger", {}, folder)).toMatchObject({ rule: "op-4" });
    expect(policyHit(p, "mcp__x__dangerous", {}, folder)).toBeUndefined();
    expect(bash("make all", p)).toBeUndefined();
  });
  test("path matches a file tool's path and a Bash write target or redirect, relative to the folder", () => {
    expect(policyHit(p, "Write", { file_path: join(folder, "deploy/prod/a.yml") }, folder)).toMatchObject({ rule: "op-3" });
    expect(policyHit(p, "Edit", { file_path: "deploy/prod/a.yml" }, folder)).toMatchObject({ rule: "op-3" });
    expect(bash("echo x > deploy/prod/a.yml", p)).toMatchObject({ rule: "op-3" });
    expect(bash("cp a deploy/prod/b", p)).toMatchObject({ rule: "op-3" });
    expect(bash("cat deploy/prod/a.yml", p)).toBeUndefined();
    expect(policyHit(p, "Write", { file_path: join(folder, "deploy/dev/a.yml") }, folder)).toBeUndefined();
  });
  test("a project filter limits a row to that project", () => {
    expect(policyHit(p, "Write", { file_path: `${work}/other/a` }, folder)).toMatchObject({ rule: "op-5", effect: "ask_trusted" });
    expect(policyHit(p, "Write", { file_path: `${work}/other/a` }, prodOps)).toBeUndefined();
    expect(bash("rake x", p)).toBeUndefined();
    expect(bash("rake x", p, join(work, "other"))).toMatchObject({ rule: "op-7" });
  });
  test("operator rule validation", () => {
    const bad: PolicyMatcher[] = [
      { kind: "endpoint", value: "" }, { kind: "endpoint", value: "  " }, { kind: "endpoint", value: "*.x.com" }, { kind: "program", value: "(a)" },
      { kind: "program", value: "a|b" }, { kind: "program", value: "" }, { kind: "path", glob: "" }, { kind: "tool", name: "" }, { kind: "tool", name: "a|b" },
      { kind: "weird" } as unknown as PolicyMatcher, { kind: "builtin", name: "prod-endpoint" },
    ];
    for (const m of bad) expect(validateOperatorRule(m)).toBeString();
    for (const m of [{ kind: "endpoint", value: "db.corp.test" }, { kind: "endpoint", value: "2001:db8::1" }, { kind: "program", value: "terraform" },
      { kind: "path", glob: "deploy/**" }, { kind: "tool", name: "mcp__x__y" }] as PolicyMatcher[]) expect(validateOperatorRule(m)).toBeUndefined();
  });
  test("an invalid stored operator row is skipped, not an allow-all or a crash", () => {
    const q = make({ rows: [{ key: "op-9", origin: "operator", matcher: { kind: "program", value: "" }, effect: "deny" }] });
    expect(bash("ls", q)).toBeUndefined();
  });
});

describe("fingerprint", () => {
  test("is stable for the same rule, folder and command, and differs otherwise", () => {
    const a = bash("curl https://shop.example.com")!;
    expect(bash("curl https://shop.example.com")!.fingerprint).toBe(a.fingerprint);
    expect(bash("curl https://shop.example.com", enforce, prodOps)!.fingerprint).not.toBe(a.fingerprint);
    expect(bash("curl https://shop.example.com/b")!.fingerprint).not.toBe(a.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("prod-endpoint over the REAL registry (spec §4.2, review finding 6)", () => {
  const real = createProjectRegistry(
    {
      hosts: { "prod-9": { env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
        ssh: { address: "203.0.113.99", port: 22, user: "neo-deploy", key: KEY, hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc" } } },
      projects: { shop: { environments: { prod: {
        host: "prod-9", owner: "neo", domains: [], deployedVersionPath: "version", imageTag: "{sha}", identity: "label", prodConfigGlobs: [],
        deployedVersionUrl: "https://ver.example.org/v", healthUrl: "https://health.example.org/h",
      } } } },
    },
    { workRoot: work, isSecretPath: () => true },
  );
  const compiled = compilePolicy({
    registry: real, rows: [], neoEnv: true, engineOnlyPaths: [engineDeploy], deployUser: "neo-deploy", workRoot: work,
    cfg: { ...DEFAULT_POLICY_CFG, prodRules: "enforce" },
  });
  test.each(["ssh prod-9 uptime", "curl https://ver.example.org/v", "curl https://health.example.org/h", "ssh 203.0.113.99 ls"])(
    "matches: %s", (c) => expect(bash(c, compiled)?.rule).toBe("prod-endpoint"),
  );
});
