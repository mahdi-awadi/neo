// Operator-side collection only. No API connects a phone or web request to Git.
// Verify full commit identities before counting. Never store or log paths, patch
// text, commands, commit subjects or inherited process credentials.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { openLedger } from "../../src/engine/ledger";
import { readIsolatedGit } from "../../src/engine/native-handoff";

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid local proof");
}

function own(path: string) {
  const stat = lstatSync(path);
  check(isAbsolute(path) && realpathSync(path) === path && stat.uid === process.getuid?.() && !(stat.mode & 0o022));
  return stat;
}

function counts(records: string) {
  check(records === "" || records.endsWith("\0"));
  let files = 0, binary = 0, added = 0, removed = 0;
  // With --no-renames each NUL record holds additions, deletions and one
  // nonempty path. Paths may themselves contain tabs or newlines.
  for (const row of records.split("\0").slice(0,-1)) {
    const match = /^(\d+|-)\t(\d+|-)\t[\s\S]+$/.exec(row);
    check(match);
    files++;
    if (match[1] === "-" && match[2] === "-") binary++;
    else {
      added += Number(match[1]);
      removed += Number(match[2]);
      check(Number.isSafeInteger(added) && Number.isSafeInteger(removed));
    }
  }
  return { files, binary, added, removed };
}

function collect(argv: string[]) {
  const [path, folder, raw] = argv;
  check(argv.length === 3 && path && folder && raw && /^[1-9]\d*$/.test(raw));
  const verification = Number(raw);
  check(Number.isSafeInteger(verification));
  check(own(dirname(path)).isDirectory() && own(folder).isDirectory() && own(join(folder,".git")).isDirectory());
  check(!path.startsWith(folder + "/"));
  for (const suffix of ["","-wal","-shm","-journal"]) {
    if (suffix && !lstatSync(path + suffix, { throwIfNoEntry:false })) continue;
    const stat = own(path + suffix);
    check(stat.isFile() && stat.nlink === 1 && (suffix || !(stat.mode & 0o077)));
  }
  const ledger = openLedger(path, { noMigrate:true });
  const v = ledger.verificationById(verification);
  check(v && v.folder === folder);
  const order = ledger.orderById(v.orderId);
  check(order && order.source === "neo" && order.folder === folder);
  const base = v.baseSha, head = v.headSha;
  check(base && /^[a-f0-9]{40}$/.test(base) && /^[a-f0-9]{40}$/.test(head));
  function verify() {
    const facts = ledger.orderFacts(v!.orderId);
    check(facts.headSha === head && (!facts.baseSha || facts.baseSha === base) && facts.verificationId === verification);
    check(readIsolatedGit(folder!, ["rev-parse", "--verify", "HEAD^{commit}"]) === head + "\n");
  }
  check(readIsolatedGit(folder, ["rev-parse", "--show-toplevel"]) === folder + "\n");
  verify();
  check(readIsolatedGit(folder, ["merge-base", "--is-ancestor", base, head]) === "");
  const data = readIsolatedGit(folder, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--no-color", "--ignore-submodules=none", "--numstat", "-z", base, head, "--"]);
  check(data !== undefined);
  const summary = counts(data);
  verify();
  const latest = ledger.listEvents({ kind:"companion_diff", orderId:v.orderId, limit:1 })[0];
  const proof = { verification, base, head, ...summary };
  if (JSON.stringify(latest?.data) !== JSON.stringify(proof)) {
    ledger.recordEvent("companion_diff", { orderId:v.orderId, data:proof });
  }
  return { verified:true, ...summary };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(collect(process.argv.slice(2)))); }
  catch {
    console.error("Diff unavailable. Check the local ledger, checkout and verification ID. See docs/mobile.md.");
    process.exitCode = 2;
  }
}
