// Isolated operator CLI. The event verb reads one original receiver envelope and does not listen.
import { openServiceMonitor } from "../../src/engine/service-monitor";

async function delivery() {
  const maxBytes = 96 * 1024;
  const reader = Bun.stdin.stream().getReader();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 5000);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw Error("invalid receiver delivery");
      chunks.push(value);
    }
    if (timedOut) throw Error("receiver delivery timed out");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
  } finally { clearTimeout(timeout); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

if (import.meta.main) {
  const [verb, file, arg, ...extra] = process.argv.slice(2);
  try {
    if (!file || extra.length || (verb === "status" && arg !== undefined) ||
      (verb === "tick" && arg !== undefined && arg !== "--quiet") || (verb === "event" && !arg) ||
      (verb !== "status" && verb !== "tick" && verb !== "event")) throw Error("invalid arguments");
    const monitor = openServiceMonitor(file, { readOnly: verb === "status" });
    try {
      if (verb === "status") console.log(JSON.stringify(monitor.status()));
      else if (verb === "event") {
        const result = await monitor.event(arg!, await delivery());
        console.log(JSON.stringify(result));
        if (result.outcome === "held" || result.outcome === "unavailable" || result.outcome === "superseded") process.exitCode = 1;
      } else {
        const result = await monitor.tick();
        if (arg !== "--quiet") console.log(JSON.stringify(result));
      }
    } finally { monitor.close(); }
  } catch {
    if (verb !== "tick" || arg !== "--quiet") console.log(JSON.stringify({ ok: false, reason: "service monitor refused" }));
    process.exitCode = 1;
  }
}
