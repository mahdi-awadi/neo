# Neo Companion for iOS and Android

Use the phone to check **one project** and answer routine multiple-choice questions. It shows project health, revision, passing and failing check totals, queue length, connected clients, verification time, public failure names and a change summary when collected. **Refresh** fetches the latest evidence. The time above the project identifies the last successful read. The phone has no Claude, Codex, cloud or app-store credentials.

Inspect code, raw logs and full diffs on a trusted workstation. Keep sensitive decisions, releases and deployments on the operator console. A mobile answer records a choice and grants no execution or publication rights. The phone cannot open a shell, edit files or approve those actions. There is no push provider, background sync or notification content on a locked phone.

## Pair with your own Neo server

1. Set a screen lock on the phone. Use a native development build with a trusted HTTPS route to Neo. The certificate must be valid on the device. Use a trusted private network and an origin you control. Never paste an address sent by someone else or expose the development server publicly for pairing.
2. Sign in as the operator on your computer. Open `/workspace`, choose the project and select **Pair phone** (**ربط هاتف**). Click the code once to select it. The code is single use, disappears when changing project or tab, and expires within 90 seconds.
3. Open Neo Companion. Enter the HTTPS origin only, for example `https://neo.example.com`, and enter the 24-character code. Select **Pair device**. Verify the displayed project and revision. If either looks wrong, disconnect and revoke all phones on the computer.
4. Screen-reader labels include the question so you can distinguish identical options on different cards. Tap an answer to review the project, development target, recorded revision, verification result, failed checks, change counts, risk, question, exact option, authorization and deadline. Select **Authenticate and send** and complete the system prompt. Canceling authentication sends nothing. A review expires within 60 seconds. Starting a new choice on the same phone replaces the previous review, even if Neo is still checking the earlier choice. The app rechecks the decision and evidence online after the prompt. A stale review requires a refresh and a new selection. If delivery is uncertain, inspect the web console before considering another answer.
5. Select **Disconnect** to clear the local credential and request revocation from the server. If connectivity drops or the app is backgrounded during disconnect, use **Revoke all phones** on the computer to confirm revocation. Returning to the foreground waits for any pending secure storage write before checking the saved session. If offline, **Remove from phone** deletes only the local credential. On your computer select **Revoke all phones** (**إلغاء ربط كل الهواتف**) to invalidate every device and unused pairing code. Use this control immediately for a lost phone or a secure storage failure.

A session ends within 15 minutes or earlier at the original web session expiry. Server restarts invalidate the in-memory grants. A disconnected phone cannot receive remote revocations until reconnecting. The last visible snapshot remains read-only in the foreground until expiry. Backgrounding clears the inbox, cancels pending work and discards the review. No offline answer is queued. Refresh after reconnecting if the connection status remains read-only.

If connectivity drops while sending, the phone shows the delivery result alongside the offline warning. If Neo acknowledged the answer, the phone reports that it was recorded even when the next inbox read fails. If the acknowledgement never arrived, delivery is uncertain. Reconnecting reloads the inbox without retrying the submission. A missing question cannot identify who answered it, so the uncertainty warning remains after an automatic reload. Check the web console and use **Refresh** before considering another answer. These notices stay in memory while the app is in the foreground.

## Review the recorded change

Install matching server and app versions together. The mobile view uses wire format 2. An older client fails closed. The endpoint always selects the **development workspace**. This identifies the selected view and makes no claim about a cloud deployment target. An answer requires a full 40-character commit ID on the owning operator order. A project without that recorded head remains readable. When there is a verification, its project, folder, order and revision must all match. An earlier question cannot borrow the latest verification from another order.

The screen shows the verification result and time, plus up to eight public failed check names selected from the web view’s first 40 checks. Labels with unsupported characters, token patterns or path separators are omitted. Hidden public failure names still count toward the total. Private tests, excerpts, commands, filenames, raw patches and free-form risk descriptions never enter the proof. The warning derives from the failed count, verification result and change summary availability.

### Collect optional Git counts

From the Neo checkout, run the following command as the operator against a **trusted** local project. Replace the two absolute paths and the verification number with those for the same project. Use a protected ledger owned by the current user, mode 0600, outside the project being examined. A normal directory checkout with a real `.git` directory is required. Linked checkouts, symlink paths and group-writable directories are refused.

```sh
bun --no-env-file tools/companion/diff.ts /absolute/private/ledger.db /absolute/projects/shop-api 42
```

The collector uses the verified base and head from the local ledger. It checks ownership, ancestry and the current Git head, reads a bounded local `git diff --numstat`, then rechecks the recorded verification and head. External diff drivers, text conversion, replacement objects and network fetches are disabled. It inserts one diagnostic event with verification ID, revisions and aggregate counts. No project files change. The summary counts files, lines added and removed, and binary files. Binary changes contribute no line counts. Renames appear as one deletion and one addition. Working-tree edits outside the two commits are excluded.

The operator can refresh the phone after collection. Counts expire with ledger event retention, or when a different verification becomes current. Missing, over-limit or inconsistent evidence stays unavailable. Neither a phone request nor a browser view runs Git. Review and submission revalidate **ledger evidence**. A local checkout that moves without any new ledger observation will not automatically invalidate an answer. A choice can only record the answer to an ordinary question. It cannot authorize a code operation or release.

## Security boundaries

Pairing codes and paired devices share a limit of 32 per running server. A code being redeemed occupies one slot until the project check finishes, the code expires or the operator revokes access. A failed check consumes the code. Request a fresh one to try again.

- The only persistent application session data is a short-lived bearer credential, HTTPS origin and expiry in Expo SecureStore. iOS uses a non-migrating passcode-protected Keychain entry. Android uses encrypted storage backed by the Keystore and disables app backup. No fallback writes plain text.
- The app requests native screen capture prevention and iOS app-switcher protection before rendering private content. If setup fails it offers the web console. Treat a device with a compromised OS, keyboard or development debugger as untrusted.
- The app accepts only the exact `neo-companion://inbox` link for foreground refresh. No URL supplies a pairing code, project, server or answer. All network requests stay on the manually selected HTTPS origin, reject redirects and omit cookies. The application has no analytics SDK.
- A one-use challenge binds the selected answer to the project and evidence. The local OS prompt protects the app interaction. It does not attest device identity to the server. A stolen bearer credential remains sensitive until revocation or expiry. Keep proxy logs free of request bodies and authorization headers. Use a disposable account and synthetic project for development.
- For a read-only fallback set `NEO_COMPANION_READ_ONLY=1` on the Neo server and restart it. The restart discards current grants. Pair again for a read-only view. The web console remains available independently.

## Local verification

Use Node 24.3 or newer and npm in `apps/mobile`. Mobile dependencies and the npm lockfile are isolated from the root Bun project. The optional integration check also needs Bun and the repository's installed server dependencies. It calls Neo's companion handler in memory with a disposable ledger and no real accounts.

```sh
cd apps/mobile
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run integration
CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 npm run export
CHROMIUM_PATH=/usr/bin/chromium npm run screenshots
```

The export writes iOS and Android Hermes bundles under `dist/`. The last command needs local Chromium and creates ten network-blocked React Native Web fixture renders under `dist/screens/`, in English and Arabic. These previews exercise the presentation component with synthetic data.

### Reproducible development exports

Run `bun --no-env-file tools/ops/check-mobile-repro.ts` from the repository root with the frozen dependencies installed. The check reverses the platform order in two fresh exports and compares the SHA-256 receipts for both bundles and their assets. It also compares the exact bytes of `metadata.json`. Use Linux or macOS with the same toolchain for both builds.

The export script selects Metro’s path-based module IDs so the platform that finishes first cannot change the other platform’s IDs. The script sorts the platform keys in Metro’s metadata because their original order depends on completion time. It preserves asset order and bundle paths. The Hermes wrapper compiles from Expo’s temporary directory using the relative name `index.js`. This keeps the random directory out of the bytecode. The original bundle bytes are hashed without rewriting them. Both exports remain unsigned and blocked for release.

### Recheck a saved development inventory

The local build check rereads its receipt and recomputes the recorded hashes from disk. To repeat that read-only check later, supply the original output directory and the Git revision used to build it. Choose the revision from your build record independently of the receipt.

```sh
bun --no-env-file tools/ops/build-evidence.ts --verify "$output_dir" \
  "$(git rev-parse "$revision^{commit}")" "$(git rev-parse "$revision^{tree}")"
```

The check requires distinct Android and iOS bundles. It verifies the pinned Hermes v99 header, declared byte length and format-defined SHA-1 footer checksum before computing SHA-256 digests of the original bytes. It compares all recorded mobile assets, raw mobile metadata, workspace files, eight copied dependency inputs, dependency scan and SBOM hashes, revision identifiers and release blocks. A Hermes format upgrade needs a corresponding verifier update. An unsigned receipt only establishes local consistency. Anyone who can replace both the files and the receipt can change the evidence. Store signing, provenance and release approval remain separate.

#### Linux verification on 2026-12-17

At `c39dabb` with Node 24.22.3 and Bun 1.3.11, the two original export orders changed both Hermes source hashes. Each single-platform build matched the source hash for the run where that platform finished first. Absolute compiler input names added separate variation even for identical source. The new exports matched byte for byte per platform in both orders, in standalone exports and in the clean development inventory. Each platform referenced one PNG. The checks verified the Hermes v99 length and footer checksum separately from the SHA-256 receipts.

| Platform | Bytes | Bundle SHA-256 | Bundle and assets digest |
| --- | ---: | --- | --- |
| iOS | 1,799,935 | `705616b563d8d0f246e586fad88470a84ee9a16b4175a740c2dba9f7dd33d8f9` | `ca24b8625c1a5f424e5faa3f984f9b37602c571b750850a16802987caac061bb` |
| Android | 1,804,838 | `14683a024c583193c6dbd316104a8b7b86da15c601e8583bcdcbd754a934dafa` | `ba979c31d1f22e31f69f0750c540eeb77e059d068dc93d5ba7bfb63e8c56576b` |

### Isolated Docker check

On Linux with a local Docker engine, a glibc-compatible Node binary, an npm cache populated by the install above and the repository's pinned Bun base image already present, run `npm run docker` in `apps/mobile`. The script fails if the local base or dependency cache is missing. It stages an allowlist of mobile sources, the shared wire types, the host Node executable and a clean offline installation from the lockfile. The base image provides the same Debian environment as Neo's other checks. The mobile verifier runs Node.

The container runs as a non-root user without network access, host credentials, capabilities or a writable root filesystem. It runs protocol checks, mocked platform tests, type checking and both Hermes exports. Temporary bundles are discarded with the container. The separate integration check and fixture screenshots remain host commands.

### Native development

For native development use `npx expo run:ios` on macOS with Xcode or `npx expo run:android` with the Android SDK and JDK installed. Expo Go does not exercise the standalone Face ID entitlement. The app uses the development identifier `dev.neo.companion` on each platform. No production signing keys, provider accounts, release identifiers or submission steps are included.

A disposable offline Expo prebuild produced both native projects and resolved the native modules. The generated iOS settings retained the Face ID purpose, localized strings and transport protections. The Android manifests retained backup exclusions. **Do not distribute the generated Android project as-is.** Expo development overlays allow cleartext and request `SYSTEM_ALERT_WINDOW`. The generated release configuration also defaults to debug signing. Review the final merged manifest, replace the debug signing configuration and verify the signed artifact and privacy settings separately before considering distribution.

## Verification matrix

| Check | iOS | Android |
| --- | --- | --- |
| TypeScript, session and protocol checks, locale parity | Passed, shared | Passed, shared |
| Pair, review, lock, expiry, offline controls, labels and RTL using Jest platform presets | Passed | Passed |
| Local authentication and secure storage adapters with mocked native modules | Passed | Passed |
| In-memory server, ledger and phone flow including desktop race and revocation | Passed, shared | Passed, shared |
| Offline Hermes bundle export on host and in network-disabled Docker | Passed | Passed |
| Disposable Expo prebuild, native module resolution and generated settings inspection | Passed | Passed |
| Native compilation and simulator or emulator run | Unrun | Unrun |
| Physical phone with lock screen, interrupted auth, app switcher and screenshot checks | Unrun | Unrun |
| VoiceOver or TalkBack, largest text, RTL focus order and keyboard navigation on hardware | Unrun | Unrun |
| Real HTTPS transport, offline transitions, revocation and same-card desktop race on hardware | Unrun | Unrun |
| Distribution signing, store builds and submission | Unrun | Unrun |

The deterministic revocation check issues a device grant, opens a review, revokes all phones during the authentication callback and observes HTTP 401 on the final view. It verifies local deletion, an empty inbox and zero answer requests. The desktop race accepts only the desktop choice. A changed revision, replaced change summary, server read-only switch or offline transition also sends zero answers.

Before distribution, run the outstanding device checks on a simulator or emulator and at least one physical phone per platform using an isolated test project. Compare the selected revision, client list and check counts with the same project's web view. Verify that switching apps and locking hide all project content, cancellation submits nothing, offline choices are disabled and no stale answer replays on reconnect. Confirm both languages with assistive technology and review platform-specific signing and privacy requirements separately.
