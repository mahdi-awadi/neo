import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionDirectory, openConnectionStore } from "../src/engine/connection-store";
import { schemaHash, type Connection } from "../src/engine/connections";

const dirs: string[] = [];
function folder() {
  const path = mkdtempSync(join(tmpdir(), "connection-"));
  dirs.push(path);
  return path;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const settings: Connection = {
  name: "read", provider: "status", project: "app", environment: "dev", account: "dev-account",
  credentialRef: "STATUS_READ", endpoint: "https://api.example.com", version: "1.0.0",
  maxCallsPerMinute: 10, maxCostMicros: 0, scopes: ["status:read"],
  actions: [{ name: "check", method: "GET", path: "/v1/status/", scope: "status:read", schemaHash: schemaHash({}), costMicros: 0 }],
};
const grant = () => ({ value: "synthetic-" + crypto.randomUUID(), scopes: settings.scopes, expiresAt: Date.now() + 60_000 });

test("persist independent settings, expire earlier tickets on rotation, replace and revoke without secrets in DB or audit", () => {
  const dir = connectionDirectory(folder());
  const a = openConnectionStore(dir);
  const staging = { ...settings, environment: "staging" as const, credentialRef: "STAGE_READ" };
  expect(a.configure(settings)).toEqual({ ok: true, revision: 1 });
  expect(a.configure({ ...staging, credentialRef: settings.credentialRef }).ok).toBe(false);
  expect(a.configure(staging)).toEqual({ ok: true, revision: 1 });
  const first = grant(), second = grant();
  expect(a.rotate(settings, 1, first)).toEqual({ ok: true, revision: 2 });
  expect(a.rotate(settings, 1, second).ok).toBe(false);
  expect(a.rotate(settings, 2, second)).toEqual({ ok: true, revision: 3 });
  expect(a.get(settings)?.connection).toEqual(settings);
  expect(a.get(staging)?.revision).toBe(1);
  expect(a.get({ ...settings, project: "other" })).toBeUndefined();
  expect(JSON.stringify([a.list(), a.activity()])).not.toContain(second.value);
  expect(JSON.stringify(a.activity())).not.toContain(settings.credentialRef);
  a.close();
  const reader = openConnectionStore(dir, { readOnly: true });
  expect(reader.get(settings)?.revision).toBe(3);
  expect(reader.revoke(settings).ok).toBe(false);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const file of readdirSync(dir)) {
    expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    const data = readFileSync(join(dir, file));
    expect(data.includes(first.value)).toBe(false);
    if (file.endsWith(".sqlite")) expect(data.includes(second.value)).toBe(false);
  }
  const b = openConnectionStore(dir);
  expect(b.revoke(settings)).toEqual({ ok: true, revision: 4 });
  expect(reader.get(settings)).toBeUndefined();
  expect(reader.get(staging)?.revision).toBe(1);
  expect(b.configure(settings)).toEqual({ ok: true, revision: 5 });
  expect(reader.get(settings)?.revision).toBe(5);
  for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f)).includes(second.value)).toBe(false);
  reader.close();
  b.close();
});

test("unsafe settings, unsupported transports, secret-shaped values and out-of-scope tokens stay disabled", () => {
  const store = openConnectionStore(folder());
  const action = settings.actions[0]!;
  for (const patch of [
    { endpoint: "http://127.0.0.1" }, { endpoint: "stdio:sha256:" + "a".repeat(64) },
    { credentialRef: "session password" }, { account: "ghp_" + "a".repeat(36) }, { token: "no" },
    { maxCostMicros: 1, actions: [{ ...action, costMicros: 1 }] }, { actions: [{ ...action, method: "POST" }] },
    { actions: [{ ...action, method: "MCP", path: "admin" }] }, { actions: [{ ...action, path: "/v1/../admin" }] },
  ]) expect(store.configure({ ...settings, ...patch }).ok).toBe(false);
  expect(store.list()).toEqual([]);
  expect(store.configure(settings).ok).toBe(true);
  for (const patch of [{ value: "a\r\nb" }, { scopes: [] }, { scopes: [...settings.scopes, "write"] },
    { expiresAt: 0 }, { value: "" }, { admin: true }]) {
    expect(store.rotate(settings, 1, { ...grant(), ...patch }).ok).toBe(false);
  }
  expect(store.get(settings)?.revision).toBe(1);
  store.close();
});

test("private store refuses symlinks, loose permissions and read-only creation", () => {
  const dir = folder();
  const target = join(dir, "target");
  expect(() => openConnectionStore(target, { readOnly: true })).toThrow();
  expect(existsSync(target)).toBe(false);
  writeFileSync(target, "must stay unchanged", { mode: 0o600 });
  symlinkSync(target, join(dir, "connections.sqlite"));
  expect(() => openConnectionStore(dir)).toThrow();
  expect(readFileSync(target, "utf8")).toBe("must stay unchanged");
  const link = join(folder(), "link");
  symlinkSync(dir, link);
  expect(() => openConnectionStore(link)).toThrow();
  const loose = folder();
  chmodSync(loose, 0o755);
  expect(() => openConnectionStore(loose)).toThrow();
});

test("reservations cannot serialize a bearer, and opening a store never sweeps unrelated files", () => {
  const dir = folder();
  const other = join(dir, "grant-" + crypto.randomUUID() + ".json");
  writeFileSync(other, "separate application data");
  const store = openConnectionStore(dir);
  const credential = grant();
  try {
    expect(store.configure(settings).ok).toBe(true);
    expect(store.rotate(settings, 1, credential).ok).toBe(true);
    const reserved = store.reserve(store.get(settings)!, "check");
    expect(reserved.ok).toBe(true);
    expect(JSON.stringify(reserved)).not.toContain(credential.value);
    expect(readFileSync(other, "utf8")).toBe("separate application data");
  } finally { store.close(); }
});

test("an open store stops issuing credentials when its private directory loses protection", () => {
  const dir = folder();
  const store = openConnectionStore(dir);
  try {
    expect(store.configure(settings).ok).toBe(true);
    expect(store.rotate(settings, 1, grant()).ok).toBe(true);
    const entry = store.get(settings)!;
    chmodSync(dir, 0o755);
    expect(store.ready(entry)).toBe(false);
    expect(store.reserve(entry, "check").ok).toBe(false);
    expect(store.rotate(settings, 2, grant()).ok).toBe(false);
    expect(store.get(settings)?.revision).toBe(2);
  } finally { store.close(); }
});

test("recovery retires only generated grant filenames and preserves unrelated files", () => {
  const dir = folder();
  openConnectionStore(dir).close();
  const owned = "grant-" + crypto.randomUUID() + ".json";
  const unrelated = "grant-" + "0".repeat(36) + ".json";
  const db = new Database(join(dir, "connections.sqlite"));
  try {
    for (const name of [owned, unrelated]) {
      writeFileSync(join(dir, name), "fixture", { mode: 0o600 });
      db.run("INSERT INTO retired(file) VALUES(?)", [name]);
    }
  } finally { db.close(); }
  openConnectionStore(dir).close();
  expect(existsSync(join(dir, owned))).toBe(false);
  expect(existsSync(join(dir, unrelated))).toBe(true);
});
