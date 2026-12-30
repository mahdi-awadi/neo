import { openLedger, type Ledger } from "./ledger";
import { reportOperations, type OperationsMonitor } from "./operations-evidence";
import { openOperationsReceipts } from "./operations-receipts";

type Monitor = OperationsMonitor & { close(): void };

/** Adapter for the read-only CLI. It cannot consume report bodies or test transports as arguments. */
export function operationsProgram(args: string[], openMonitor: (manifest: string, ledger: Ledger) => Monitor) {
  const unknown = { state: "unknown", next: "protected-receipts" } as const;
  const [policy, id] = args;
  if (args.length !== 2 || !policy || !id || !/^[1-9]\d{0,14}$/.test(id)) return { state: "invalid-arguments" } as const;
  const config = openOperationsReceipts(policy);
  if (!config) return unknown;
  try {
    const ledger = openLedger(config.ledger, { readonly: true });
    try {
      const monitor = openMonitor(config.monitor, ledger);
      try {
        const report = reportOperations(ledger, monitor, Number(id), config.source);
        return config.current() ? report : unknown;
      } finally { monitor.close(); }
    } finally { ledger.close?.(); }
  } catch { return unknown; }
}
