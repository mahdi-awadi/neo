// Own work only (plan v2 track L, ADR-0119): the history firewall's order rules (ADR-0067) for the learning steps that put
// an order's text into a prompt (skill drafts, the trace review). An order passes when its lineage passes `orderVerdict`
// and no other order of its folder in its run window fails it (a customer-driven brief delivered into the same run:
// the `customer_delivery` rule of the history sources). A folder with more orders in the window than one read holds
// fails closed, as in the history indexer.
import { orderVerdict } from "./history/firewall";
import type { Ledger } from "./ledger";

/** Orders one delivery check reads (the history indexer's bound). */
const DELIVERY_SCAN = 500;

export type OwnWorkReader = Pick<Ledger, "historyLineage" | "historyFolderOrders">;

export function ownWorkOrder(ledger: OwnWorkReader, o: { orderId: string; folder: string; from: number; to: number }): boolean {
  if (orderVerdict(ledger.historyLineage([o.orderId], { maxDepth: 8 }).get(o.orderId)).verdict !== "ok") return false;
  if (!(o.to >= o.from)) return true;
  const ids = ledger.historyFolderOrders(o.folder, o.from, o.to, DELIVERY_SCAN).filter((id) => id !== o.orderId);
  if (ids.length >= DELIVERY_SCAN) return false;
  const lineage = ledger.historyLineage(ids, { maxDepth: 8 });
  return ids.every((id) => orderVerdict(lineage.get(id)).verdict === "ok");
}
