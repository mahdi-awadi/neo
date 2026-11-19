import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { bootReason, noteShutdown, UNCLEAN } from "../src/engine/boot-reason";

test("a graceful stop is read once at the next boot; a missing record means an unclean stop", () => {
  const ledger = openLedger(":memory:");
  expect(bootReason(ledger, true).previous).toBe("first boot");
  noteShutdown(ledger, "/reload", 1000);
  expect(bootReason(ledger, false)).toEqual({ previous: "/reload", stoppedAt: 1000 });
  expect(bootReason(ledger, false).previous).toBe(UNCLEAN); // read once: the next boot with no drain is unclean
});
