import { expect, test } from "bun:test";
import { publicationAction } from "../src/engine/github-actions-policy";
import { decide } from "../src/engine/governor";

const F = "/p";

// G.1: every listed write form, plain and through the shell reader's wrappers.
const WRITES = [
  "gh pr create --title x --body y",
  "gh pr ready 3", "gh pr reopen 3", "gh pr close 3", "gh pr comment 3 -b x", "gh pr review 3 --approve",
  "gh pr edit 3 --title z", "gh pr update-branch 3", "gh pr lock 3", "gh pr unlock 3",
  "gh issue create -t x", "gh issue comment 4 -b x", "gh issue close 4", "gh issue reopen 4", "gh issue edit 4",
  "gh issue delete 4", "gh issue transfer 4 o/r", "gh issue lock 4", "gh issue unlock 4", "gh issue pin 4",
  "gh issue unpin 4",
  "gh label create bug", "gh label edit bug", "gh label delete bug", "gh label clone o/r",
  "gh -R o/r pr comment 3 -b x",
  "gh api -X POST repos/o/r/issues/3/comments -f body=x",
  "gh api repos/o/r/pulls -f title=x -f head=a -f base=b",
  "gh api -X PATCH repos/o/r/pulls/3 -f state=closed",
  "gh api -X DELETE repos/o/r/issues/3/labels/bug",
  "gh api -X POST repos/o/r/labels -f name=x",
  "gh api graphql -f query='mutation { addComment(input:{}) { clientMutationId } }'",
  "gh api graphql --raw-field query='mutation{x}'",
  "gh api graphql -F query=@q.graphql",
  "sh -c \"gh pr comment 3 -b x\"",
  "bash -lc 'gh issue comment 4 -b x'",
  "FOO=1 gh pr create --title x",
  "true && gh issue comment 4 -b x",
  "npx gh pr review 3 --approve",
  "bunx gh pr comment 3 -b x",
];
for (const command of WRITES) {
  test(`G.1 GitHub write: ${command}`, () => {
    expect(publicationAction(command, F)).toBe("GitHub write");
  });
}

// G.2: reads stay allowed; merge and Actions keep their own names.
const READS = [
  "gh pr view 3", "gh pr list", "gh pr checks 3", "gh pr diff 3", "gh pr status", "gh pr checkout 3",
  "gh issue view 4", "gh issue list", "gh run view 5", "gh run list", "gh run watch 5",
  "gh api repos/o/r/pulls/3", "gh api -X GET repos/o/r/issues",
  "gh api graphql -f query='query { viewer { login } }'",
  "echo 'gh pr comment 3'",
];
for (const command of READS) {
  test(`G.2 read stays allowed: ${command}`, () => {
    expect(publicationAction(command, F)).toBeUndefined();
  });
}
test("G.2 merge and Actions launches keep their names", () => {
  expect(publicationAction("gh pr merge 3 --squash", F)).toBe("remote merge");
  expect(publicationAction("gh api -X PUT repos/o/r/pulls/3/merge", F)).toBe("remote release configuration");
  expect(publicationAction("gh api -X POST repos/o/r/actions/workflows/ci.yml/dispatches -f ref=main", F)).toBe("GitHub Actions launch/rerun");
  expect(publicationAction("gh workflow run ci.yml", F)).toBe("GitHub Actions launch/rerun");
  expect(publicationAction("gh release create v1", F)).toBe("image/artifact publication");
});

// G.3: decide() escalates, fenced, with the publication text and the workflow warning; trust cannot lift it.
test("G.3 decide(): fenced escalation with the publication text", () => {
  const v = decide("Bash", { command: "gh pr comment 3 -b x" }, { folder: F });
  expect(v).toMatchObject({ fenced: true });
  const why = "escalate" in v ? v.escalate : "";
  expect(why).toContain("GitHub write");
  expect(why).toContain("fresh explicit operator approval");
  expect(why).toContain("can start GitHub workflows");
});
test("G.3 decide(): a trusted-like folder context still escalates fenced", () => {
  const v = decide("Bash", { command: "gh issue create -t x" }, { folder: F, outOfFolderWrites: "allow" });
  expect(v).toMatchObject({ fenced: true });
  expect("escalate" in v).toBe(true);
});
test("G.3 decide(): other publication reasons do not carry the workflow warning", () => {
  const v = decide("Bash", { command: "git push origin dev" }, { folder: F });
  expect("escalate" in v && v.escalate).not.toContain("can start GitHub workflows");
});
