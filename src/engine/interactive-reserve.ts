import type { NeoConfig } from "../config";
import type { Ledger } from "./ledger";

const key = "usage.interactiveReservePercent";
type Config = Pick<NeoConfig, "subscriptionInteractiveReservePct">;

function valid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 99;
}

export function restoreInteractiveReserve(cfg: Config, ledger: Pick<Ledger, "getMeta">): void {
  const saved = ledger.getMeta(key);
  if (!saved) return;
  if (!valid(saved.value)) throw new Error("Invalid saved interactive reserve");
  cfg.subscriptionInteractiveReservePct = saved.value / 100;
}

export function saveInteractiveReserve(cfg: Config, ledger: Pick<Ledger, "setMeta">, percent: unknown): "invalid" | "unavailable" | "saved" {
  if (!valid(percent)) return "invalid";
  try {
    ledger.setMeta(key, percent, Date.now());
  } catch {
    return "unavailable";
  }
  cfg.subscriptionInteractiveReservePct = percent / 100;
  return "saved";
}
