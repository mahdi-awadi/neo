// Prod rules that hold (plan v2 S.2, D6 a; ADR-0095 amended): a shell call that names a production host or the
// production key asks the operator in every folder except the exempt one (prod-ops, ADR-0070), also in a trusted
// project, and also while `policy.prodRules` is off. Fixtures only: RFC 5737 addresses, `.test` names, a temp key path.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY_CFG, readPolicyCfg, type PolicyCfg } from "../src/engine/deploy-cfg";
import { decide, MONITOR_DENY, setPolicy } from "../src/engine/governor";
import { compilePolicy, policyHit, type PolicyRegistry } from "../src/engine/policy";
import { buildCanUseTool } from "../src/engine/session-runner";

const empty: PolicyRegistry = {
  endpoints: () => ({ names: new Map(), suffixes: [], dockerContexts: new Map(), kubeContexts: new Map() }),
  hosts: () => [],
};
const work = mkdtempSync(join(tmpdir(), "prod-reach-"));
const shop = join(work, "shop");
const ops = join(work, "ops");
const sshDir = join(work, "dot-ssh");
for (const d of [shop, ops, sshDir]) mkdirSync(d, { recursive: true });
const KEY = join(sshDir, ["fixture", "prod", "key"].join("_"));
writeFileSync(KEY, "not a key");
const LINK = join(work, "key-link");
symlinkSync(KEY, LINK);

const reach = { hosts: ["198.51.100.7", "box.prod.test"], keys: [KEY], exemptFolders: [ops], sshIdentities: false };
function make(over: Partial<PolicyCfg> = {}, identities?: Array<{ key: string; cwd: string }>) {
  return compilePolicy({
    registry: empty, rows: [], neoEnv: false, engineOnlyPaths: [], deployUser: "neo-deploy", workRoot: work,
    cfg: { ...DEFAULT_POLICY_CFG, prodReach: reach, ...over }, ...(identities ? { identities } : {}),
  });
}
const bash = (c: string, folder = shop, p = make(), project?: string) => policyHit(p, "Bash", { command: c }, folder, project);
afterEach(() => setPolicy(undefined));

const reaching = [
  "ssh deploy@198.51.100.7 uptime",
  "ssh -i /tmp/other deploy@box.prod.test",
  "scp build.tgz deploy@198.51.100.7:/srv/",
  "rsync -av dist/ deploy@box.prod.test:/srv/app/",
  "curl -s http://198.51.100.7:8080/health",
  `ssh -i ${KEY} deploy@203.0.113.99`,
  `ssh -o IdentityFile=${KEY} x@203.0.113.99`,
  `GIT_SSH_COMMAND="ssh -i ${KEY}" git fetch`,
  `ssh -i ${LINK} x@203.0.113.99`,
  "psql -h box.prod.test -U app",
  "cd /tmp && ssh BOX.PROD.TEST",
];

test("PR.1 a call that names a prod host or the prod key asks, fenced, with the rule off", () => {
  for (const c of reaching) {
    const hit = bash(c);
    expect({ c, hit }).toMatchObject({ hit: { rule: "prod-reach", effect: "ask", observeOnly: false } });
    expect(hit!.reason).toContain("[rule prod-reach]");
  }
  // The governor turns it into a fenced escalation: project trust never approves it.
  setPolicy(make());
  expect(decide("Bash", { command: "ssh deploy@198.51.100.7 uptime" }, { folder: shop, outOfFolderWrites: "allow" })).toMatchObject({ escalate: expect.stringContaining("prod-reach"), fenced: true });
});

test("PR.2 the exempt folder (prod-ops) gets no opinion from this rule; judged by the session's project, not the shell folder", () => {
  for (const c of reaching) expect(bash(c, ops)).toBeUndefined();
  expect(bash("ssh deploy@198.51.100.7", join(ops, "runbooks"))).toBeUndefined();
  // A worker of another project whose shell sits in prod-ops is still asked.
  expect(bash("ssh deploy@198.51.100.7", ops, make(), shop)).toMatchObject({ rule: "prod-reach" });
  setPolicy(make());
  expect(decide("Bash", { command: "ssh deploy@198.51.100.7" }, { folder: shop, shellFolder: ops, outOfFolderWrites: "allow" })).toMatchObject({ fenced: true });
});

test("PR.3 text programs and other hosts are not reach; the key is matched as a path, not as text", () => {
  for (const c of ["echo 198.51.100.7", "grep box.prod.test notes.md", "ssh dev.example.test", "git log --grep=198.51.100.7", "ls"]) expect(bash(c)).toBeUndefined();
});

test("PR.4 the ADR-0070 identities add their key and exempt their folder when sshIdentities is on", () => {
  const ids = [{ key: KEY, cwd: ops }];
  const p = make({ prodReach: { hosts: [], keys: [], exemptFolders: [], sshIdentities: true } }, ids);
  expect(bash(`ssh -i ${KEY} x@203.0.113.99`, shop, p)).toMatchObject({ rule: "prod-reach" });
  expect(bash(`ssh -i ${KEY} x@203.0.113.99`, ops, p)).toBeUndefined();
  const offIds = make({ prodReach: { hosts: [], keys: [], exemptFolders: [], sshIdentities: false } }, ids);
  expect(bash(`ssh -i ${KEY} x@203.0.113.99`, shop, offIds)).toBeUndefined();
});

test("PR.5 the default is today's behaviour: nothing set, no hit", () => {
  const p = compilePolicy({ registry: empty, rows: [], neoEnv: false, engineOnlyPaths: [], deployUser: "neo-deploy", workRoot: work, cfg: DEFAULT_POLICY_CFG });
  for (const c of reaching) expect(bash(c, shop, p)).toBeUndefined();
  expect(DEFAULT_POLICY_CFG.prodReach).toEqual({ hosts: [], keys: [], exemptFolders: [], sshIdentities: false });
});

test("PR.6 the config reader keeps good values and defaults bad ones with a warning", () => {
  const warns: string[] = [];
  const c = readPolicyCfg({ prodReach: { hosts: ["box.prod.test"], keys: [KEY], exemptFolders: [ops], sshIdentities: true } }, (m) => warns.push(m));
  expect(c.prodReach).toEqual({ hosts: ["box.prod.test"], keys: [KEY], exemptFolders: [ops], sshIdentities: true });
  expect(warns).toEqual([]);
  const bad = readPolicyCfg({ prodReach: { hosts: "x", keys: ["relative/key"], exemptFolders: ["rel"], sshIdentities: "yes" } }, (m) => warns.push(m));
  expect(bad.prodReach).toEqual(DEFAULT_POLICY_CFG.prodReach);
  expect(warns.length).toBe(4);
});

test("PR.7 a trusted project's card still reaches the operator", async () => {
  setPolicy(make());
  let asked = 0;
  const can = buildCanUseTool({ onEscalation: async () => (asked++, "deny" as const), autoApprove: () => true } as never, shop, "neo", "allow");
  expect(await can("Bash", { command: "ssh deploy@box.prod.test" })).toMatchObject({ behavior: "deny" });
  expect(asked).toBe(1);
});

test("PR.8 boot reads the ADR-0070 identities file (paths only) when sshIdentities is on", async () => {
  const { bootPolicy, bootRegistry } = await import("../src/engine/deploy-boot");
  const { openLedger } = await import("../src/engine/ledger");
  const idFile = join(work, "ssh-identities.json");
  writeFileSync(idFile, JSON.stringify({ allow: [{ key: KEY, cwd: ops }] }));
  const cfg = { workRoot: work, hosts: {}, projects: {}, policy: { ...DEFAULT_POLICY_CFG, prodReach: { hosts: [], keys: [], exemptFolders: [], sshIdentities: true } }, neoEnv: { enabled: false } } as never;
  const ledger = openLedger(":memory:");
  const registry = bootRegistry({ cfg, ledger, now: () => 1, log: () => {} });
  bootPolicy({ cfg, ledger, registry, dataDir: join(work, "data"), now: () => 1, identitiesFile: idFile }).recompile();
  const cmd = { command: `ssh -i ${KEY} x@203.0.113.99` };
  expect(decide("Bash", cmd, { folder: shop, outOfFolderWrites: "allow" })).toMatchObject({ escalate: expect.stringContaining("prod-reach"), fenced: true });
  expect(decide("Bash", cmd, { folder: ops, outOfFolderWrites: "allow" })).toMatchObject({ escalate: expect.stringContaining("risky") });
});

test("PR.9 prod-reach recognizes Monitor, but ADR-0126 denies it without escalation even in a trusted project", async () => {
  setPolicy(make());
  expect(policyHit(make(), "Monitor", { command: "ssh deploy@198.51.100.7 tail -f /var/log/app" }, shop)).toMatchObject({ rule: "prod-reach" });
  let asked = 0;
  const can = buildCanUseTool({ onEscalation: async () => (asked++, "deny" as const), autoApprove: () => true } as never, shop, "neo", "allow");
  expect(await can("Monitor", { command: "ssh deploy@box.prod.test journalctl -f" })).toEqual({ behavior: "deny", message: MONITOR_DENY });
  expect(asked).toBe(0);
});
