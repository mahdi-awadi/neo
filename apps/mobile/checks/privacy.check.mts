import { strict as assert } from "node:assert";
import test from "node:test";
import { serverOrigin, inboxLink, visibleInbox } from "../src/privacy.ts";

test("pairing requires an explicit HTTPS origin and never accepts credentials, paths, fragments, queries or backslashes", () => {
  assert.equal(serverOrigin(" https://neo.example:8443/ "), "https://neo.example:8443");
  for (const url of ["http://neo.example", "neo.example", "https://someone:pass@neo.example", "https://neo.example/account", "https://neo.example?token=guess", "https://neo.example#token", "https://neo.example\\@wrong.example", "https://neo.example/..", "file:///tmp/neo", "https://neo.example/\nlogin"]) {
    assert.equal(serverOrigin(url), null);
  }
});

test("an external link can only request the inbox, never a pairing or mutation", () => {
  assert.equal(inboxLink("neo-companion://inbox"), true);
  for (const url of ["neo-companion://pair?code=1234", "neo-companion://inbox?token=x", "neo-companion://inbox/answer", "https://neo.example", "neo-companion://answer", null]) assert.equal(inboxLink(url), false);
});

test("a locked or unpaired phone has no visible inbox even if a response just arrived", () => {
  const inbox = { private: "confidential" };
  assert.equal(visibleInbox(true, true, inbox), inbox);
  assert.equal(visibleInbox(false, true, inbox), null);
  assert.equal(visibleInbox(true, false, inbox), null);
});
