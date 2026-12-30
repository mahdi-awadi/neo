// Run from the isolated operator side. This command neither polls nor mutates Neo.
import { readMonitorEpisode } from "../../src/engine/incident-monitor";
import { operationsProgram } from "../../src/engine/operations-program";
import { openServiceMonitor } from "../../src/engine/service-monitor";

export function reportOperatorOperations(args: string[]) {
  return operationsProgram(args, (path, ledger) => {
    const monitor = openServiceMonitor(path, { readOnly: true });
    return { episode: id => readMonitorEpisode(ledger, id), behavior: monitor.behavior, close: monitor.close };
  });
}

if (import.meta.main) {
  const report = reportOperatorOperations(process.argv.slice(2));
  console.log(JSON.stringify(report));
  if (report.state === "invalid-arguments") process.exitCode = 2;
}
