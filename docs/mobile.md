# Neo Companion for iOS and Android

Use the phone to check **one project** and answer routine multiple-choice questions. It shows project health, revision, passing and failing check totals, queue length and connected clients. **Refresh** fetches the latest evidence. The time above the project identifies the last successful read. The phone has no Claude, Codex, cloud or app-store credentials.

Use the web console for diffs, individual test failures, sensitive decisions, releases and deployments. A mobile answer records a choice and grants no execution or publication rights. The phone cannot open a shell, edit files or approve those actions. There is no push provider, background sync or notification content on a locked phone.

## Pair with your own Neo server

1. Set a screen lock on the phone. Use a native development build with a trusted HTTPS route to Neo. The certificate must be valid on the device. Use a trusted private network and an origin you control. Never paste an address sent by someone else or expose the development server publicly for pairing.
2. Sign in as the operator on your computer. Open `/workspace`, choose the project and select **Pair phone** (**ربط هاتف**). Click the code once to select it. The code is single use, disappears when changing project or tab, and expires within 90 seconds.
3. Open Neo Companion. Enter the HTTPS origin only, for example `https://neo.example.com`, and enter the 24-character code. Select **Pair device**. Verify the displayed project and revision. If either looks wrong, disconnect and revoke all phones on the computer.
4. Tap an answer to review the project, revision, failed count, question, exact option, scope and deadline. Select **Authenticate and send** and complete the system prompt. Canceling authentication sends nothing. A review expires within 60 seconds. The app rechecks the decision and evidence online after the prompt. A stale review requires a refresh and a new selection. If delivery is uncertain, inspect the web console before considering another answer.
5. Select **Disconnect** to revoke the current device and remove its local credential. If offline, **Remove from phone** deletes only the local credential. On your computer select **Revoke all phones** (**إلغاء ربط كل الهواتف**) to invalidate every device and unused pairing code. Use this control immediately for a lost phone or a secure storage failure.

A session ends within 15 minutes or earlier at the original web session expiry. Server restarts invalidate the in-memory grants. A disconnected phone cannot receive remote revocations until reconnecting. The last visible snapshot remains read-only in the foreground until expiry. Backgrounding clears the inbox, cancels pending work and discards the review. No offline answer is queued. Refresh after reconnecting if the connection status remains read-only.

## Security boundaries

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

### Isolated Docker check

On Linux with a local Docker engine, a glibc-compatible Node binary, an npm cache populated by the install above and the repository's pinned Bun base image already present, run `npm run docker` in `apps/mobile`. The script fails if the local base or dependency cache is missing. It stages an allowlist of mobile sources, the shared wire types, the host Node executable and a clean offline installation from the lockfile. The base image provides the same Debian environment as Neo's other checks. The mobile verifier runs Node.

The container runs as a non-root user without network access, host credentials, capabilities or a writable root filesystem. It runs protocol checks, mocked platform tests, type checking and both Hermes exports. Temporary bundles are discarded with the container. The separate integration check and fixture screenshots remain host commands.

### Native development

For native development use `npx expo run:ios` on macOS with Xcode or `npx expo run:android` with the Android SDK and JDK installed. Expo Go does not exercise the standalone Face ID entitlement. The app uses the development identifier `dev.neo.companion` on each platform. No signing keys, provider accounts, release identifiers or submission steps are included.

## Verification matrix

| Check | iOS | Android |
| --- | --- | --- |
| TypeScript, session and protocol checks, locale parity | Passed, shared | Passed, shared |
| Pair, review, lock, expiry, offline controls, labels and RTL using Jest platform presets | Passed | Passed |
| Local authentication and secure storage adapters with mocked native modules | Passed | Passed |
| In-memory server, ledger and phone flow including desktop race and revocation | Passed, shared | Passed, shared |
| Offline Hermes bundle export on host and in network-disabled Docker | Passed | Passed |
| Native compilation and simulator or emulator run | Unrun | Unrun |
| Physical phone with lock screen, interrupted auth, app switcher and screenshot checks | Unrun | Unrun |
| VoiceOver or TalkBack, largest text, RTL focus order and keyboard navigation on hardware | Unrun | Unrun |
| Real HTTPS transport, offline transitions, revocation and same-card desktop race on hardware | Unrun | Unrun |
| Distribution signing, store builds and submission | Unrun | Unrun |

The deterministic revocation check issues a device grant, opens a review, revokes all phones during the authentication callback and observes HTTP 401 on the final view. It verifies local deletion, an empty inbox and zero answer requests. The desktop race accepts only the desktop choice. A changed revision or offline transition also sends zero answers.

Before distribution, run the outstanding device checks on a simulator or emulator and at least one physical phone per platform using an isolated test project. Compare the selected revision, client list and check counts with the same project's web view. Verify that switching apps and locking hide all project content, cancellation submits nothing, offline choices are disabled and no stale answer replays on reconnect. Confirm both languages with assistive technology and review platform-specific signing and privacy requirements separately.
