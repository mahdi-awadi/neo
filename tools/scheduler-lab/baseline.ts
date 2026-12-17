// Fresh Bun process for each paired replay. Project folders and the on-disk
// SQLite database are always generated inside a disposable private home.
import { fixture } from "../bench/portfolio/trace";
import { exercise } from "../bench/portfolio/worker";
import { resultFor } from "./completion";

if (import.meta.main) {
  const projects = Number(process.argv[2]), seed = Number(process.argv[3]);
  if (![1, 3, 10].includes(projects) || !Number.isSafeInteger(seed)) throw Error("Expected a lab cohort and seed");
  const probe = { onDisk: true, script: resultFor };
  await exercise(fixture(projects, 0, 24), "folder", probe);
  const input = fixture(projects, seed);
  const measured = await exercise(input, "folder", probe);
  console.log(JSON.stringify({ input, ...measured }));
}
