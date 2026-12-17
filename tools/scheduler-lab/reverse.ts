// Strict, one-way verification of the lab's handback. The input must be the
// frozen projection and terminal delta of the prescribed disposable drill.
// Never imports a real ledger, contacts a worker, or gives the copy authority.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { z } from "zod";
import { openLedger } from "../../src/engine/ledger";

const natural = z.number().int().nonnegative();
const common = {
  Epoch: natural, Key: z.string(), Project: z.string(), State: z.string(), Reason: z.string(),
};
const snapshot = z.strictObject({
  Version: z.literal(1), Active: natural, Run: z.string().min(1), Owner: z.string(),
  Generation: natural, Cursor: natural, Depth: z.record(z.string(), natural),
  Rows: z.array(z.strictObject({ ...common, ID: natural.positive(), Max: z.literal(3),
    ReadyAt: natural, Receipt: z.boolean() })).max(30),
  Events: z.array(z.strictObject({ ...common, Seq: natural.positive() })).max(150),
});
type Snapshot = z.infer<typeof snapshot>;
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

function checked(projects: number, raw: unknown, expected: string, terminal: boolean) {
  // Verify exactly the bytes hashed by the Go owner before parsing or reordering keys.
  assert.equal(digest(raw), expected);
  const source = snapshot.parse(raw);
  assert.equal(source.Active, terminal ? 1 : 0);
  assert.equal(source.Owner, terminal ? "legacy" : "go");
  assert.equal(source.Generation, terminal ? 3 : 2);
  assert.equal(source.Rows.length, projects * 3);
  assert.deepEqual(source.Depth, terminal ? { done: projects * 3 } : { done: projects * 2, queued: projects });
  assert.equal(source.Cursor, source.Events.at(-1)?.Seq);
  for (const [i, event] of source.Events.entries()) {
    assert.ok(event.Seq > (source.Events[i-1]?.Seq ?? 0));
    assert.ok(source.Rows.some(r => r.Key === event.Key && r.Project === event.Project));
  }
  for (const [i, row] of source.Rows.entries()) {
    const project = Math.floor(i / 3), slot = i % 3;
    const done = terminal || slot !== 2;
    assert.ok(row.ID > (source.Rows[i-1]?.ID ?? 0));
    assert.equal(row.Key, `job-${project}-${slot}`);
    assert.equal(row.Project, "P"+String(project+1).padStart(2,"0"));
    assert.equal(row.State, done ? "done" : "queued");
    assert.equal(row.Epoch, done ? 1 : 0);
    assert.equal(row.Receipt, slot === 1);
    const history = source.Events.filter(e => e.Key === row.Key);
    assert.deepEqual(history.map(e => e.State), !done ? ["queued"] : slot !== 1 ?
      ["queued","running","done"] : project === 0 ?
      ["queued","running","executing","reconcile","done"] : ["queued","running","executing","done"]);
    assert.ok(history.every(e => e.Epoch === (e.State === "queued" ? 0 : 1)));
    assert.equal(row.Reason,history.at(-1)?.Reason);
  }
  return source;
}

export function projectReversal(projects: number, frozenRaw: unknown, terminalRaw: unknown,
    frozenHash: string, terminalHash: string) {
  assert.ok([1, 3, 10].includes(projects));
  const frozen = checked(projects, frozenRaw, frozenHash, false);
  const terminal = checked(projects, terminalRaw, terminalHash, true);
  assert.equal(frozen.Run, terminal.Run);
  assert.ok(terminal.Cursor > frozen.Cursor);
  assert.deepEqual(terminal.Events.slice(0, frozen.Events.length), frozen.Events);
  for (const [i, row] of frozen.Rows.entries()) {
    const next = terminal.Rows[i]!;
    assert.equal(next.ID, row.ID);
    assert.equal(next.ReadyAt, row.ReadyAt);
    if (row.State === "done") assert.deepEqual(next, row);
  }

  const ledger = openLedger(":memory:");
  const ids = new Map<string, number>();
  const folder = (project: string) => "/fixture/" + project;
  function replay(source: Snapshot) {
    let changes = 0;
    ledger.transaction(() => {
      for (const row of source.Rows) {
        const path = folder(row.Project);
        let id = ids.get(row.Key);
        if (!id) {
          ledger.setTodoPaused(path, "verification copy");
          id = ledger.addTodo({ project:row.Project, folder:path, brief:row.Key,
            workClass:"interactive", createdBy:"operator" }).id;
          ids.set(row.Key,id);
        }
        const todo = ledger.todoById(id)!;
        assert.ok(ledger.todoPaused(path));
        assert.equal(todo.project,row.Project);
        assert.equal(todo.brief,row.Key);
        if (todo.status === row.State) continue;
        assert.equal(todo.status,"queued");
        assert.equal(row.State,"done");
        ledger.updateTodo(id, { status:"done", attempts:row.Epoch });
        if (row.Receipt) ledger.recordEvent("lab_receipt", { data:{ id, project:row.Project } });
        changes++;
      }
    });
    const receipts = ledger.listEvents({ kind:"lab_receipt", limit:100 });
    assert.equal(receipts.length, projects);
    const projection = source.Rows.map(row => {
      const id = ids.get(row.Key)!;
      const todo = ledger.todoById(id)!;
      const observed = [todo.brief, todo.project, todo.status, todo.attempts,
        receipts.some(e => e.data?.id === id && e.data?.project === row.Project)];
      assert.deepEqual(observed,[row.Key,row.Project,row.State,row.Epoch,row.Receipt]);
      assert.equal(todo.orderId,undefined);
      return observed;
    });
    return { changes, hash:digest(projection) };
  }
  const base = replay(frozen);
  const delta = replay(terminal);
  const repeated = replay(terminal);
  assert.equal(base.changes,projects*2);
  assert.equal(delta.changes,projects);
  assert.deepEqual(repeated, {changes:0,hash:delta.hash});
  return { frozenDone:base.changes, finalDone:base.changes+delta.changes, receipts:projects,
    updates:delta.changes, repeatedUpdates:repeated.changes, dispatches:0,
    frozenProjectionSha256:base.hash, finalProjectionSha256:delta.hash };
}
