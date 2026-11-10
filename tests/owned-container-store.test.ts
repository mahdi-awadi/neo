import { expect, test } from "bun:test";
import { createWorkspaceOperationLock, withOwnedContainer, reconcileOwnedContainer, type OwnedContainerDeps, type ContainerObservation } from "../src/engine/main-workspace-resources";
import type { GenericOwnedContainerRecord } from "../src/engine/main-workspace-types";

type Token = { key: string };
function fixture(scope = "consumer") {
  const token = { key: "opaque-token" };
  let record: GenericOwnedContainerRecord | undefined;
  let quarantined = false;
  let stale = false;
  let observed: ContainerObservation = { kind: "absent" };
  const calls: string[] = [];
  const deps: OwnedContainerDeps<Token, string, string> = {
    rootLockKey: 11, lock: createWorkspaceOperationLock(), operationId: () => "op-1", now: () => 10,
    identity: (_token, opId) => ({ opId, name: `${scope}-${opId}` }),
    labels: (identity) => ({ scope, token: token.key, operation: identity.opId }),
    attention: () => { calls.push("attention"); },
    store: {
      read: (t) => !stale && t.key === token.key ? { quarantined, container: record && { ...record } } : undefined,
      reserve: (_token, identity) => { if (stale || record) return false; calls.push("reserve"); record = { ...identity, state: "reserved" }; return true; },
      transition: (_token, opId, expected, next, id) => {
        if (stale || record?.opId !== opId || record.state !== expected || (id && record.containerId && record.containerId !== id)) return false;
        calls.push(next); record = { ...record, state: next, ...(id ? { containerId: id } : {}) }; return true;
      },
      clear: (_token, opId) => { if (stale || record?.opId !== opId || record.state !== "removed") return false; calls.push("clear"); record = undefined; return true; },
      quarantine: (_token, opId) => { if (stale || record?.opId !== opId) return false; calls.push("quarantine"); quarantined = true; return true; },
    },
    controller: {
      create: async (_op, identity) => { calls.push("create"); observed = { kind: "present", id: "immutable-id", name: identity.name, labels: deps.labels(identity), state: "created" }; return observed; },
      start: async () => { calls.push("start"); if (observed.kind !== "present") throw Error(); observed = { ...observed, state: "running" }; return observed; },
      wait: async () => { calls.push("wait"); return "done"; },
      inspect: async () => { calls.push("inspect"); return observed; },
      remove: async () => { calls.push("remove"); observed = { kind: "absent" }; },
    },
  };
  return { token, deps, calls, get record() { return record; }, set record(value: GenericOwnedContainerRecord | undefined) { record = value; }, get observed() { return observed; }, set observed(value: ContainerObservation) { observed = value; }, set stale(value: boolean) { stale = value; }, get quarantined() { return quarantined; } };
}

test("opaque-token store reserves before effects and clears after positive absence", async () => {
  const f = fixture();
  expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: true, value: "done" });
  expect(f.calls).toEqual(["reserve", "create", "created", "start", "running", "wait", "inspect", "remove", "inspect", "removed", "clear"]);
  expect(f.record).toBeUndefined();
});

for (const scope of ["workspace", "workspace-consumer"]) {
  test(`${scope} adapter supplies its own exact labels`, async () => {
    const f = fixture(scope);
    const create = f.deps.controller.create;
    f.deps.controller.create = async (op, identity) => {
      const result = await create(op, identity);
      expect(result.kind === "present" && result.labels.scope).toBe(scope);
      return result;
    };
    expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: true, value: "done" });
  });
}

test("generic recovery never creates, starts or waits, and duplicate operation reserves fail closed", async () => {
  const f = fixture();
  f.record = { opId: "op-1", name: "consumer-op-1", state: "reserved" };
  expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "operation_busy" });
  f.observed = { kind: "present", id: "immutable-id", name: "consumer-op-1", labels: f.deps.labels({ opId: "op-1", name: "consumer-op-1" }), state: "exited" };
  expect(await reconcileOwnedContainer(f.token, f.deps)).toBe("clear");
  expect(f.calls).toEqual(["inspect", "created", "remove", "inspect", "removed", "clear"]);
  expect(await reconcileOwnedContainer(f.token, f.deps)).toBe("clear");
});

for (const mismatch of ["labels", "id", "name"] as const) {
  test(`generic cleanup never removes foreign ${mismatch}`, async () => {
    const f = fixture();
    f.deps.controller.wait = async () => {
      if (f.observed.kind !== "present") throw Error();
      f.observed = { ...f.observed, ...(mismatch === "id" ? { id: "replacement" } : mismatch === "name" ? { name: "foreign" } : { labels: { scope: "foreign" } }) };
      return "done";
    };
    expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "container_identity_mismatch" });
    expect(f.calls).not.toContain("remove");
    expect(f.quarantined).toBe(true);
    expect(f.record?.containerId).toBe("immutable-id");
  });
}

for (const failure of ["unknown", "inspect-throws", "remove-throws", "still-present"] as const) {
  test(`generic cleanup ${failure} retains quarantine despite attention failure`, async () => {
    const f = fixture();
    f.deps.attention = async () => { f.calls.push("attention"); throw Error("private details"); };
    if (failure === "unknown") f.deps.controller.inspect = async () => ({ kind: "unknown" });
    if (failure === "inspect-throws") f.deps.controller.inspect = async () => { throw Error("private details"); };
    if (failure === "remove-throws") f.deps.controller.remove = async () => { throw Error("private details"); };
    if (failure === "still-present") f.deps.controller.remove = async () => {};
    expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "cleanup_unavailable" });
    expect(f.quarantined).toBe(true);
    expect(f.record?.state).toBe("unknown");
    expect(f.calls).not.toContain("clear");
    expect(await reconcileOwnedContainer(f.token, f.deps)).toBe("quarantined");
    expect(f.calls.filter((call) => call === "attention")).toHaveLength(1);
  });
}

for (const stage of ["create", "start", "inspect"] as const) {
  test(`stale store after late ${stage} callback cannot advance or clean replacement`, async () => {
    const f = fixture();
    const original = f.deps.controller[stage];
    if (stage === "create") f.deps.controller.create = async (op, identity) => {
      const result = await fOriginalCreate(op, identity);
      f.stale = true;
      return result;
    };
    const fOriginalCreate = original as typeof f.deps.controller.create;
    if (stage === "start") f.deps.controller.start = async (id, identity) => {
      const result = await (original as typeof f.deps.controller.start)(id, identity);
      f.stale = true;
      return result;
    };
    if (stage === "inspect") f.deps.controller.inspect = async () => { f.stale = true; return f.observed; };
    expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "stale_attempt" });
    expect(f.calls).not.toContain("remove");
    expect(f.calls).not.toContain("clear");
    if (stage === "create") expect(f.calls).not.toContain("start");
    if (stage === "start") expect(f.calls).not.toContain("wait");
  });
}

test("reservation CAS loss prevents all controller side effects", async () => {
  const f = fixture();
  f.deps.store.reserve = () => false;
  expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "stale_attempt" });
  expect(f.calls).toEqual([]);
});

test("recovery of create-before-record uses matching labels and only then adopts immutable id", async () => {
  const f = fixture();
  f.deps.controller.create = async (_op, identity) => {
    f.observed = { kind: "present", id: "immutable-id", name: identity.name, labels: f.deps.labels(identity), state: "created" };
    throw Error("create response lost");
  };
  expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "operation_failed" });
  expect(f.calls).toEqual(["reserve", "inspect", "created", "remove", "inspect", "removed", "clear"]);
});

test("generic leased operations register exactly one child and drain before unlocking", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.deps.controller.wait = async () => { f.calls.push("waiting"); await gate; return "done"; };
  const owner = f.deps.lock.withLease(11, async (lease) => {
    void withOwnedContainer(f.token, "check", f.deps, lease);
  });
  let released = false;
  const next = f.deps.lock.run(11, async () => { released = true; });
  for (let i = 0; i < 20 && !f.calls.includes("waiting"); i++) await Promise.resolve();
  expect(f.calls).toContain("waiting");
  expect(released).toBe(false);
  release();
  await owner;
  await next;
  expect(f.record).toBeUndefined();
  expect(released).toBe(true);
  await f.deps.lock.withLease(11, async (lease) => {
    expect(await withOwnedContainer(f.token, "check", f.deps, lease)).toEqual({ ok: true, value: "done" });
    expect(await reconcileOwnedContainer(f.token, f.deps, lease)).toBe("clear");
  });
});

test("late operation callback cannot mutate a new operation on the same token", async () => {
  const f = fixture();
  const create = f.deps.controller.create;
  f.deps.controller.create = async (op, identity) => {
    const result = await create(op, identity);
    f.record = { opId: "op-2", name: "consumer-op-2", state: "reserved" };
    return result;
  };
  expect(await withOwnedContainer(f.token, "check", f.deps)).toEqual({ ok: false, reason: "stale_attempt" });
  expect(f.record).toEqual({ opId: "op-2", name: "consumer-op-2", state: "reserved" });
  expect(f.calls).toEqual(["reserve", "create"]);
});

test('cleanup-specific adoption runs only after complete controller proof and never starts',async()=>{
 const f=fixture();
 f.record={opId:'op-1',name:'consumer-op-1',state:'reserved'};
 f.observed={kind:'present',id:'immutable-id',name:'consumer-op-1',labels:f.deps.labels({opId:'op-1',name:'consumer-op-1'}),state:'created'};
 f.deps.store.adoptForCleanup=(_t,identity,expected,id)=>{
  f.calls.push('adopt-cleanup');expect(expected).toBe('reserved');expect(identity.name).toBe('consumer-op-1');
  f.record={...f.record!,state:'created',containerId:id};return true;
 };
 expect(await reconcileOwnedContainer(f.token,f.deps)).toBe('clear');
 expect(f.calls).toEqual(['inspect','adopt-cleanup','remove','inspect','removed','clear']);
});
test('cleanup adoption is never called for a foreign labelled observation',async()=>{
 const f=fixture();f.record={opId:'op-1',name:'consumer-op-1',state:'reserved'};
 f.observed={kind:'present',id:'immutable-id',name:'consumer-op-1',labels:{scope:'foreign'},state:'created'};
 f.deps.store.adoptForCleanup=()=>{throw new Error('foreign observation must not reach adoption');};
 expect(await reconcileOwnedContainer(f.token,f.deps)).toBe('quarantined');expect(f.calls).not.toContain('remove');
});
