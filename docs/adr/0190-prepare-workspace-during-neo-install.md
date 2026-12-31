# ADR 0190 · Prepare Workspace during Neo install

Accepted locally on 31 December 2026.

Neo's frozen verification runs the root install in a clean checkout. The root
test suite exercises Workspace, whose React dependencies have a separate Bun
lockfile and package manifest. A root-only install previously left the browser
bundle unresolved even though the same revision passed after the documented
Workspace install.

Use the root package's `postinstall` lifecycle to run the documented frozen
Workspace install with scripts disabled in the nested install. Require the
Workspace lockfile first because Bun can resolve dependencies without one
even with the frozen flag. Bun propagates a failure to the root install.
The independent package keeps its existing
dependency graph and lockfile. The accepted verification policy retains its
commands and test configuration.

A separate command in the verification policy would require acceptance and
leave ordinary clean root installs without Workspace. A shared lockfile would
change dependency resolution across both packages. Installing dependencies
from the tests would make test execution depend on network and cache state.
