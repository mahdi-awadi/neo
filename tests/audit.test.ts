import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuditDeps, renderAudit, runAudit } from "../src/engine/audit";
import type { HostEntry } from "../src/engine/deploy-types";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "audit-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const PLANTED = "sk-ant-PLANTEDSECRETVALUE1234567890abcd";
const uid = process.getuid?.() ?? 0;
const w = (name: string, text: string, mode = 0o600): string => {
  const p = join(root, name);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  chmodSync(p, mode);
  return p;
};
const remote = (key: string, hostKey = "ssh-ed25519 AAAA"): HostEntry => ({
  name: "prod1", env: "prod", local: false, addresses: ["1.2.3.4"], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux",
  ssh: { address: "1.2.3.4", port: 22, user: "neo-deploy", key, hostKey },
});

function deps(over: Partial<AuditDeps> = {}): AuditDeps {
  const key = w("keys/deploy_key.pem", "KEY", 0o600);
  return {
    uid,
    hosts: [remote(key)],
    localEnv: "dev",
    sshIdentitiesFile: join(root, "ssh-identities.json"),
    hostJsonFile: w("host.json", JSON.stringify({ hostEnv: "dev" })),
    neoDotenv: w("neo.env", "A=1\n", 0o600),
    engineSecrets: "strip",
    ownsProdTarget: false,
    prodRules: "enforce",
    frozen: false,
    audit: { scanProjectEnvFiles: true, maxEnvFileBytes: 65_536 },
    projectFolders: [],
    endpoints: { names: ["shop.example.com"], suffixes: [".prod.example.com"] },
    ...over,
  };
}
const by = (cs: ReturnType<typeof runAudit>) => Object.fromEntries(cs.map((c) => [c.id, c]));

describe("runAudit", () => {
  test("a clean setup gives the stable checks, all ok/accepted", () => {
    const c = by(runAudit(deps()));
    for (const id of ["deploy.key.mode", "deploy.key.owner", "deploy.key.path", "deploy.key.allowlisted", "deploy.hostkey.pinned", "host.env", "neo.dotenv.mode", "projects.dotenv.prod", "policy.mode"]) {
      expect(c[id]?.status).toBe("ok");
    }
    expect(c["prod.general-key"].status).toBe("ok");
    expect(c["env.scrub"].status).toBe("ok");
    expect(c["workers.same-uid"].status).toBe("accepted");
    expect(c["deploy.frozen"].status).toBe("ok");
  });

  test("a 0644 key fails the mode check and names the key path", () => {
    const key = w("keys/loose.pem", "KEY", 0o644);
    const c = by(runAudit(deps({ hosts: [remote(key)] })));
    expect(c["deploy.key.mode"].status).toBe("fail");
    expect(c["deploy.key.mode"].detail).toContain(key);
  });

  test("a missing key file fails closed", () => {
    const c = by(runAudit(deps({ hosts: [remote(join(root, "nope"))] })));
    expect(c["deploy.key.mode"].status).toBe("fail");
    expect(c["deploy.key.owner"].status).toBe("fail");
  });

  test("a key owned by another uid fails the owner check", () => {
    const c = by(runAudit(deps({ uid: uid + 1 })));
    expect(c["deploy.key.owner"].status).toBe("fail");
  });

  test("a deploy key the guard does not treat as a secret fails the path check", () => {
    const key = w("keys/plain-file", "KEY");
    expect(by(runAudit(deps({ hosts: [remote(key)] })))["deploy.key.path"].status).toBe("fail");
    const named = w("keys/deploy.pem", "KEY");
    expect(by(runAudit(deps({ hosts: [remote(named)] })))["deploy.key.path"].status).toBe("ok");
  });

  test("a deploy key in ssh-identities.json fails; the general key shows as a warn without content", () => {
    const key = w("keys/deploy_key.pem", "KEY");
    const general = w("keys/prod_general.pem", "TOPSECRETCONTENT");
    const id = w("ssh-identities.json", JSON.stringify({ allow: [{ key, cwd: "/home/prod-ops" }, { key: general, cwd: "/home/prod-ops" }] }));
    const c = by(runAudit(deps({ hosts: [remote(key)], sshIdentitiesFile: id })));
    expect(c["deploy.key.allowlisted"].status).toBe("fail");
    expect(c["prod.general-key"].status).toBe("warn");
    expect(c["prod.general-key"].detail).toContain(general);
    expect(c["prod.general-key"].detail).toContain("/home/prod-ops");
    expect(renderAudit(Object.values(c))).not.toContain("TOPSECRETCONTENT");
  });

  test("a remote host without a pinned host key fails", () => {
    const key = w("keys/deploy_key.pem", "KEY");
    expect(by(runAudit(deps({ hosts: [remote(key, "")] })))["deploy.hostkey.pinned"].status).toBe("fail");
  });

  test("engineSecrets report warns", () => {
    expect(by(runAudit(deps({ engineSecrets: "report" })))["env.scrub"].status).toBe("warn");
  });

  test("host.env: missing warns, differing fails", () => {
    expect(by(runAudit(deps({ hostJsonFile: join(root, "none.json") })))["host.env"].status).toBe("warn");
    const prod = w("hostprod.json", JSON.stringify({ hostEnv: "prod" }));
    expect(by(runAudit(deps({ hostJsonFile: prod })))["host.env"].status).toBe("fail");
    expect(by(runAudit(deps({ localEnv: undefined, hostJsonFile: prod })))["host.env"].status).toBe("ok");
  });

  test("Neo's .env must be 0600", () => {
    const env = w("loose.env", "A=1\n", 0o644);
    expect(by(runAudit(deps({ neoDotenv: env })))["neo.dotenv.mode"].status).toBe("fail");
    expect(by(runAudit(deps({ neoDotenv: join(root, "absent.env") })))["neo.dotenv.mode"].status).toBe("ok");
  });

  test("a project .env naming a prod endpoint warns with file and key names only", () => {
    const dir = join(root, "proj");
    w("proj/.env", `API_URL=https://shop.example.com/v1\nOTHER=${PLANTED}\nDB=db.prod.example.com\nSAFE=localhost\n`);
    w("proj/.env.example", "API_URL=https://shop.example.com\n");
    const checks = runAudit(deps({ projectFolders: [dir] }));
    const c = by(checks);
    expect(c["projects.dotenv.prod"].status).toBe("warn");
    expect(c["projects.dotenv.prod"].detail).toContain(join(dir, ".env"));
    expect(c["projects.dotenv.prod"].detail).toContain("API_URL");
    expect(c["projects.dotenv.prod"].detail).toContain("DB");
    expect(c["projects.dotenv.prod"].detail).not.toContain("SAFE");
    expect(c["projects.dotenv.prod"].detail).not.toContain(".env.example");
    const text = renderAudit(checks) + JSON.stringify(checks);
    expect(text).not.toContain(PLANTED);
    expect(text).not.toContain("shop.example.com");
  });

  test("a planted secret in a project .env never appears even when the key line names prod", () => {
    const dir = join(root, "p2");
    w("p2/.env", `PROD_TOKEN=${PLANTED}@shop.example.com\n`);
    const checks = runAudit(deps({ projectFolders: [dir] }));
    expect(JSON.stringify(checks) + renderAudit(checks)).not.toContain("PLANTEDSECRET");
  });

  test("scanProjectEnvFiles off and oversize files are skipped", () => {
    const dir = join(root, "p3");
    w("p3/.env", "A=shop.example.com\n");
    expect(by(runAudit(deps({ projectFolders: [dir], audit: { scanProjectEnvFiles: false, maxEnvFileBytes: 100 } })))["projects.dotenv.prod"].status).toBe("ok");
    expect(by(runAudit(deps({ projectFolders: [dir], audit: { scanProjectEnvFiles: true, maxEnvFileBytes: 3 } })))["projects.dotenv.prod"].status).toBe("ok");
  });

  test("policy.mode warns when a neo-owned prod target exists and rules are not enforcing", () => {
    expect(by(runAudit(deps({ ownsProdTarget: true, prodRules: "observe" })))["policy.mode"].status).toBe("warn");
    expect(by(runAudit(deps({ ownsProdTarget: true, prodRules: "enforce" })))["policy.mode"].status).toBe("ok");
    expect(by(runAudit(deps({ ownsProdTarget: false, prodRules: "off" })))["policy.mode"].status).toBe("ok");
  });

  test("deploy.frozen is info when frozen", () => {
    expect(by(runAudit(deps({ frozen: true })))["deploy.frozen"].status).toBe("info");
  });

  test("a throwing check becomes a failing line, not a crash", () => {
    const boom = deps({ fs: { stat() { throw new Error("EIO"); }, read() { throw new Error("EIO"); }, readdir() { throw new Error("EIO"); } } });
    const c = by(runAudit(boom));
    expect(c["deploy.key.mode"].status).toBe("fail");
  });
});

describe("renderAudit", () => {
  test("lists every check with its status and fix", () => {
    const text = renderAudit([{ id: "a.b", status: "fail", detail: "bad", fix: "do x" }, { id: "c", status: "ok", detail: "fine" }]);
    expect(text).toContain("fail");
    expect(text).toContain("a.b");
    expect(text).toContain("do x");
    expect(text).toContain("c");
  });
});
