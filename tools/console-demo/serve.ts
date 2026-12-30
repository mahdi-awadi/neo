// See docs/solo-pilot.md. Both fixtures use the loopback-only server and temporary credentials.
import { startConsoleDemo, startSoloDemo } from "./demo";

export function serveDemo(args: string[]) {
  const solo = args[0] === "--solo";
  const lang = solo ? args[1] ?? "en" : "en";
  const raw = args[solo ? 2 : 0] ?? "0";
  if (args.length > (solo ? 3 : 1) || (lang !== "en" && lang !== "ar") || !/^\d{1,5}$/.test(raw) || Number(raw) > 65535) {
    throw new Error("Usage: bun tools/console-demo/serve.ts [--solo en|ar] [port]");
  }
  return solo ? startSoloDemo(Number(raw), lang) : startConsoleDemo(Number(raw));
}

if (import.meta.main) {
  const demo = serveDemo(process.argv.slice(2));
  console.log(`console demo: ${demo.loginUrl}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void demo.stop(); });
}
