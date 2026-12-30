import { basename, join } from "node:path";
import type { Registry } from "../../src/engine/registry";
import type { Order } from "../../src/types";

/** Reproduce an older build's duplicate for recovery tests. Current registration
 * rejects that state, so start with a namesake and then simulate the stale folder. */
export function addLegacySibling(registry: Registry, order: Order) {
  const session = registry.add({ ...order, folder: join(order.folder, order.id, basename(order.folder)) }, order.createdAt);
  session.order.folder = order.folder;
  return session;
}
