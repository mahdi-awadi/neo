# ADR-0194: A quick test check runs the tests that use the changed lines

Date: 2027-01-01 · GitHub #18 · extends ADR-0192

## Decision

`bun tools/test-shards.ts --quick` is for work in progress. The complete check stays the gate before a merge.

- **Map:** `--record` runs each test file alone with Bun's line coverage and saves which lines it runs. The file is in the
  shared Git folder (`neo-test-map.json.gz`): untracked, and the same for every worktree. Each test keeps the commit of its
  own record. The next `--record` measures only the tests that the change touches.
- **Choice:** the tests that run a changed line. Comments, blank lines and type imports do not count.
- **Order, without AI:** new and changed tests first, then the tests that run most of the changed file. The run stops after
  the first failed batch.
- **Files with no recorded lines** (styles, scripts, programs that a test starts): the code that names the file decides.
- **Documents:** only a test that names the document counts, because code often means the document of another project.
- **Complete check instead:** no map, a changed package, lock or compiler file, or a file that nothing names. A Markdown
  file that no test names runs nothing.

## Jev was tried and left out

On 9 planted bugs, Jev alone chose a test that failed for 2; the recorded lines did for all 9. For the two long lists Jev put
the failing test on place 2 and 1 of 36. The free order put it on place 1 both times. Jev would also send code to an outside
service.

## Measured

- First trial, 60 test files and a simple version of the map: every one of the 9 bugs that the 60 files could catch.
- 14 recent commits, this version: 61 of 766 test files in the median, 8 to 503.
- Complete record: about 14 minutes.
- Two changes that pass: 29 files in 23 s, 61 files in 44 s. The complete check takes about 8 minutes.

## Limits

- **The final rules were not tried with planted bugs on the whole project.** The operator chose to merge without that trial.
- A line that runs while its file loads (a constant) is run by every test that loads the file. The check then takes only
  the tests that run more of that file, so it can miss a test that uses nothing but the constant.
- A test that reads a whole folder is not found by a change in that folder, unless it also names the file.
- Bun 1.3 reports the end of a function that did not run as one character. The record leaves such lines out. If a later Bun
  counts in another way, `tests/test-map.test.ts` fails.
