import { expect, test } from "bun:test";
import { decide } from "../src/engine/governor";

const ctx = { folder: "/p" };

// The real governor's fenced verdict is consumed before trust; do not execute these commands.
for (const command of [
  "git push origin dev", "git subtree push --prefix=web origin main",
  "git merge --ff-only feature", "git pull origin dev", "git -C /p merge feature",
  "env MODE=dev git pull", "bash -lc 'git merge feature'", "bash -lc 'git -C /p pull'",
  "gh -R owner/repo pr merge 42 --merge", "bash -lc 'gh pr merge 42 --auto'",
  "gh workflow run ci.yml", "gh run rerun 123 --failed",
  "gh workflow enable release.yml", "gh workflow disable release.yml",
  "act", "act push",
  "gh api -X PUT repos/o/r/pulls/42/merge",
  "gh api repos/o/r/git/refs/heads/main -X PATCH -f sha=abc",
  "gh api -X PUT repos/o/r/contents/.github/workflows/release.yml -f content=abc",
  "gh api -X PUT repos/o/r/actions/workflows/release.yml/enable",
  "gh release create v1.0.0", "gh release upload v1.0.0 app.zip",
  "docker push registry.example/app:dev", "docker image push registry.example/app:dev",
  "docker buildx build --push .", "docker buildx build --output=type=registry .",
  "docker buildx build --output type=image,push=true .",
  "docker build --push .", "docker buildx bake --push", "docker manifest push registry.example/app:dev",
  "docker compose push", "docker compose build --push", "podman compose push",
  "docker-compose push", "docker compose -f compose.yml push",
  "docker --context dev push registry.example/app:dev",
  "env MODE=dev /usr/bin/docker push registry.example/app:dev",
  "bash -lc 'docker push registry.example/app:dev'",
  "npm publish", "pnpm publish", "yarn npm publish", "bun publish",
  "npm --workspace web publish", "pnpm --filter web publish", "npx --yes wrangler deploy",
  "twine upload dist/*", "cargo publish", "dotnet nuget push app.nupkg",
  "wrangler deploy", "npx wrangler deploy", "bunx wrangler deploy",
  "vercel --prod", "fly deploy", "eas build --platform android", "eas submit --platform ios",
  "kubectl apply -f deployment.yml", "helm upgrade app chart",
]) {
  test(`fresh operator-only approval: ${command}`, () => {
    const verdict = decide("Bash", { command }, ctx);
    expect(verdict).toMatchObject({ fenced: true });
    expect("escalate" in verdict && verdict.escalate).toContain("fresh explicit operator approval");
  });
}

for (const command of [
  "git commit -m checkpoint", "git status", "git fetch origin",
  "bun test", "bunx tsc --noEmit", "docker build -t local-test .",
  "docker buildx build --load .", "docker image inspect local-test",
  "npm pack", "npm publish --dry-run", "cargo publish --dry-run",
  "gh run list", "gh run view 123 --log", "gh run cancel 123", "gh pr view 42",
  "gh release view v1.0.0", "gh api -X GET repos/o/r/actions/runs -f per_page=100",
  "gh api -X GET repos/o/r/git/refs/heads/main",
  "eas build --local --platform android", "wrangler dev", "kubectl get pods",
  "wrangler versions list", "wrangler deployments list", "kubectl rollout status deployment/app",
  "vercel --help", "vercel --version",
  "docker compose build", "docker compose ps", "act --list", "act --dryrun",
  "npm --workspace web test", "pnpm --filter web build", "npx --yes wrangler --version",
  "echo 'docker push registry.example/app:dev'", "rg 'wrangler deploy' docs/",
]) {
  test(`local/read-only work has no publication fence: ${command}`, () => {
    // Existing independent risk rules may still escalate a command; no new publication fence.
    expect("fenced" in decide("Bash", { command }, ctx)).toBe(false);
  });
}
