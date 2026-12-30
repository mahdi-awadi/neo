import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { runDigest } from "../src/engine/attention-actions";
import { latestPortfolioReport } from "../src/engine/workspace-portfolio-reports";

test("portfolio reports survive local-only cuts, a missing sink, failed delivery, and restart without re-posting", async () => {
  const ledger = openLedger(":memory:");
  const monday = new Date(2027, 0, 4, 8, 0, 15).getTime();
  const day = 86_400_000;
  const seen: Array<{ text: string; priority: string }> = [];
  let outcome: "missing" | "throw" | "sent" = "missing";
  const deps = {
    ledger, digestAt: "0 8 * * *", maxLines: 5,
    portfolio: { weeklyDay: 1, send: false, snapshot: () => ({ facts: [], partial: true }) },
    send: async (text: string, priority: string) => {
      seen.push({ text, priority });
      if (outcome === "throw") throw Error("offline fixture");
      if (outcome === "sent") return { chatId: 6, messageId: 7 };
    },
  };
  expect(await runDigest(deps, monday)).toBe(true);
  expect(latestPortfolioReport(ledger, "weekly")).toMatchObject({
    delivery: "local", partial: true, report: { since: monday - 7 * day, at: monday },
  });
  expect(seen[0]?.text).not.toContain("Weekly portfolio");
  expect(await runDigest({ ...deps }, monday + 10_000)).toBe(false);

  deps.portfolio.send = true;
  expect(await runDigest(deps, monday + day)).toBe(true);
  expect(latestPortfolioReport(ledger, "daily")).toMatchObject({ delivery: "no_sink", report: { since: monday, at: monday + day } });
  expect(seen[1]).toMatchObject({ text: expect.stringContaining("Daily engineering"), priority: "progress" });
  outcome = "throw";
  await expect(runDigest(deps, monday + 2 * day)).rejects.toThrow("offline fixture");
  expect(latestPortfolioReport(ledger, "daily")?.delivery).toBe("failed");
  expect(await runDigest({ ...deps }, monday + 2 * day + 10_000)).toBe(false);
  outcome = "sent";
  expect(await runDigest(deps, monday + 7 * day)).toBe(true);
  expect(seen.at(-1)?.text).toContain("Weekly portfolio");
  expect(latestPortfolioReport(ledger, "weekly")).toMatchObject({ delivery: "delivered",
    report: { since: monday, at: monday + 7 * day } });
});
