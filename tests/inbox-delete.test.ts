import { test, expect } from "bun:test";
import { openInbox } from "../src/engine/inbox";

test("delete(id) removes the item: get() returns undefined and it drops out of list()", () => {
  const ib = openInbox(":memory:");
  const a = ib.record({ from: "a@x.com", subject: "keep", text: "keep me" }, 1000);
  const b = ib.record({ from: "b@x.com", subject: "drop", text: "delete me" }, 2000);

  ib.delete(b.id);

  expect(ib.get(b.id)).toBeUndefined();
  expect(ib.list().map((i) => i.id)).toEqual([a.id]);
});

test("delete(id) on an unknown id is a no-op", () => {
  const ib = openInbox(":memory:");
  const a = ib.record({ from: "a@x.com", subject: "s", text: "t" });
  ib.delete("no-such-id");
  expect(ib.list().map((i) => i.id)).toEqual([a.id]);
});

test("the console deletes an inbox item through the one card route, which reaches the inbox seam (source check)", async () => {
  const route = await Bun.file(new URL("../src/frontends/web.ts", import.meta.url)).text();
  expect(route).toContain('"/api/card-action"');
  expect(route).not.toMatch(/method === "DELETE" && path\.startsWith\("\/api\/inbox\//);
  const seam = await Bun.file(new URL("../src/engine/card-inbox.ts", import.meta.url)).text();
  expect(seam).toContain("inbox.delete(id)");
  // a delete button affordance on inbox rows in the console's client module
  const app = await Bun.file(new URL("../src/frontends/web/app.ts", import.meta.url)).text();
  expect(app).toMatch(/function deleteInbox/);
  expect(app).toContain('kind: "inbox", id, action: "delete"');
});
