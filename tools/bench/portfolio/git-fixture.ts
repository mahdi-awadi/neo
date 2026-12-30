import { writeFileSync } from "node:fs";
import { join } from "node:path";

// A fixed, clean repository with no hooks, remotes or network protocols. Keep setup outside t0.
function git(folder: string, ...args: string[]) {
  const date = "2000-01-01T00:00:00Z";
  const r = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@neo.invalid", ...args], {
    cwd: folder, env: { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "",
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  if (!r.success) throw Error("Local fixture Git command failed: " + args[0]);
  return r.stdout.toString().trim();
}

export function cleanHead(folder: string) {
  if (git(folder, "status", "--porcelain") || git(folder, "remote")) throw Error("unexpected fixture change");
  return git(folder, "rev-parse", "--verify", "HEAD^{commit}");
}

export function initFixtureRepo(folder: string, label = "Queue fixture") {
  git(folder, "init", "--template=", "-b", "main");
  writeFileSync(join(folder, "README.md"), "# " + label + "\n");
  git(folder, "add", "README.md");
  git(folder, "commit", "-m", "Queue fixture");
  return cleanHead(folder);
}
