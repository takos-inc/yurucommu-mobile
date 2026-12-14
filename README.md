# Yurucommu Mobile

日本語: [README.ja.md](README.ja.md)

Feed-first Tauri mobile client for Yurucommu family servers (`iOS` and `Android` only; use the Yurucommu web client on desktop).

Yurucommu is personal-use software that each owner deploys for themselves. The mobile client connects to that owner's server through the **Takosumi App Install Roundtrip**, a trusted QR payload, or a manually entered HTTPS URL (including servers deployed directly to Cloudflare via the product adapter's direct-deploy URL). Federated contacts and community participants are not additional instance owners.

## Architecture & Boundaries

- **Shared mobile foundation (`../mobile-kit`)**: Consumed from the sibling standalone [`@takosjp/mobile-kit`](https://github.com/tako0614/mobile-kit) checkout (`file:../mobile-kit`). Owns host discovery (`/.well-known/yurucommu`), OIDC PKCE & token handling, multi-account Stronghold storage, Takosumi `/install` roundtrip nonce & callback validation, and shared Solid shell chrome.
- **Typed API contract (`@takosjp/yurucommu-api`)**: Consumed from the public npm registry (`3.4.0`). This repository has no path dependency on a Takosumi source checkout.
- **Product shell (`src/`)**: Native feed, bookmarks, post detail & inline editing/deletion, conversations & replies, likes, search, profiles & profile editing, media attachments, notification inbox, durable encrypted draft/intent recovery, and Android Back handling.
- **Native layer (`src-tauri/`)**: Mobile-only Tauri v2 configuration (`com.yurucommu`, scheme `yurucommu`, Android `minSdkVersion: 28`), restrictive WebView CSP, and product-owned `keystore` and `mobile-push` plugins.
- **Authentication**: Supports both the host-advertised OIDC PKCE native public client (requesting only `openid profile`) and host password login. Both exchange into a revocable host bearer token before product API calls. Required host capabilities: `api.social.v1`, `client.yurucommu.feed.v1`.

## Getting Started & Local Development

Requires Bun and an adjacent standalone `mobile-kit` checkout at `../mobile-kit`.

```sh
bun install --frozen-lockfile
bun run check          # portable gate: fmt:check, typecheck, test, build
bun run mobile:check   # Tauri mobile doctor + portable gate
```

Desktop Tauri targets (`tauri:dev`, `tauri:build`) are intentionally disabled via `scripts/reject-desktop.mjs`.

### Run Android from the Command Line

With Android SDK/NDK, Rust Android targets, a generated Android project (`bun run tauri:android:init`), and a connected device or emulator, launch directly without opening Android Studio:

```sh
bun run tauri:android:dev "<device-name>"
```

For a physical device connecting to the dev server over LAN, pass the reachable development host IP via `--host` (forwarded to Vite as `TAURI_DEV_HOST`):

```sh
bun run tauri:android:dev "<device-name>" --host "<dev-host-ip>"
```

Pass `--open` only when you want to open Android Studio:

```sh
bun run tauri:android:dev --open --host "<dev-host-ip>"
```

## Portable & Release Quality Gates

| Command | Purpose |
| --- | --- |
| `bun run check` | Portable gate (`fmt:check`, `typecheck`, `test`, `build`) |
| `bun run mobile:doctor` | Static validation of Tauri config, mobile-only capabilities, plugins, and local toolchain |
| `bun run mobile:check` | Runs `mobile:doctor` followed by `check` |
| `bun run mobile:native-release-check` | Strict native/store readiness gate (generated projects, keystore, APNs/FCM wiring, native toolchains) |
| `bun run mobile:release-evidence-check` | Verifies operator-private signing, store, device, OIDC, and push evidence |
| `bun run release:repo-check` | Fails only repository-actionable release blockers |

### Inspecting an Assembled Android APK

On a host with Android SDK `build-tools`, `unzip`, and `readelf`:

```sh
bun run inspect:android-apk -- /path/to/app.apk --build-tools <build-tools-dir>
```

Checks application ID, version, deep-link schemes, FCM service, non-debug configuration, signature status (`--require-signed` to fail unsigned APKs), native libraries, and 16 KiB ELF alignment (`--readelf /path/to/llvm-readelf`). This static inspection does not sign, install, or replace native/device/release gates.

## Takosumi Handoff & Deep-Link Format

### Takosumi App Install Roundtrip

Tapping **Start with Takosumi** (**Takosumiで始める**) — or supplying a custom `https://<origin>` under **Use another Takosumi** (**別の Takosumi を使う**) — generates a single-use 192-bit `handoff_nonce` (30-minute TTL) and launches the HTTPS install URL via the OS URL handler (`openSystemUrl`, never an in-app browser sheet) so iOS Universal Links and Android App Links open the Takosumi app when installed or fall back to the system browser otherwise:

```text
https://app.takosumi.com/install
  ?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fyurucommu.git
  &path=deploy%2Ftakoform-edge-v1
  &product=yurucommu
  &return_uri=yurucommu%3A%2F%2Fconnect
  &handoff_nonce=<nonce>
```

After deploying or selecting an existing Yurucommu server, Takosumi redirects back via:

```text
yurucommu://connect?host_url=<encoded-https-origin>&product=yurucommu&handoff_nonce=<nonce>
```

The app verifies scheme (`yurucommu`), action (`connect`), parameter uniqueness, product key, HTTPS origin, and constant-time one-time `handoff_nonce` match, then discovers `/.well-known/yurucommu` and checks `requiredHostCapabilities`. Sign-in is never automatic. Transient post-deploy discovery errors keep the host and pending nonce for explicit retry.

### Connect & Screen Deep Links

When Takosumi opens this app as a screen's native client (`com.yurucommu`, scheme `yurucommu`), it sends:

- `yurucommu://connect?host_url=<origin>`
- `yurucommu://connect?host_url=<origin>&product=yurucommu`

Behavior:
- Signed out: discovers the server and stops before sign-in.
- Signed in to another server: keeps the active session intact and shows the target as another host so the user explicitly chooses to switch or sign in to add it.
- Signed in to the same server: opens the app without prompting or re-discovering.

Screen links (`yurucommu://open?path=/…`, optionally with `host_url=`, or `yurucommu://open?url=https://<server>/…`) accept only absolute same-origin paths (`<= 2,048` characters, no whitespace/control bytes, no cross-origin escapes such as `//host` or `/\host`, ASCII-only parameter names, and best-effort refusal of credential-named parameters including `code`). Supported in-app routes:

- `/` and `/bookmarks`: home feed and saved posts.
- `/notifications` and `/post/<URL-encoded AP ID>`: native notification inbox and post detail.
- `/profile`, `/profile/<identifier>`, `/users/<username>`: native profile and post timeline.
- `/search?search=<query>&tab=posts|users` (tabless checks both, preferring users when found; `tab=communities` is reported unsupported).
- Unrecognized routes remain on the home screen with an in-app notice; the app never opens an unauthenticated external browser or forwards its bearer token to another origin.

Notification taps follow the same route screening and account boundaries (`event_id`-only taps open `/notifications`; same-host post paths open that post). Universal Links / App Links on a publisher domain are not yet enabled until store IDs exist.

## In-App Contracts & Recovery Guarantees

- **Startup & retry**: If startup cannot read saved account data or the launch bridge, the screen shows a generic error with explicit deduplicated **Retry** without leaking raw exceptions or treating read failure as an empty account list. Replacement launch listeners wait for confirmed cleanup of the prior listener.
- **Request budgets & cancellation**: Home, saved posts, notifications, search, profiles, and post detail enforce a 15-second budget through response-body consumption. Invalid responses become retryable errors rather than false empty lists. Navigation, disposal, or account/endpoint changes abort obsolete reads and fence late responses.
- **Feed, composer, replies, likes, edits, & profiles**:
  - Up to 8 image/video attachments per post/reply with explicit load-on-demand viewing (no autoplay; authenticated media routes only on the selected host; temporary object URLs revoked on navigation/account switch).
  - Account-scoped secure-storage persistence (150 ms debounce, separated by host, saved account row, verified actor, and API root) for feed drafts, reply drafts, post edits, and profile edits.
  - Pre-send intent checkpointing prevents silent resend on unknown outcomes: uncertain writes require an explicit canonical read and user confirmation before allowing the next mutation.
  - Current-format, same-scope corrupt draft records expose read-only inspection, cancellation, and conditional discard with re-verified bytes; unknown headers/formats are never discarded automatically.
  - Account sign-out or credential invalidation retires only that saved account row with durable cleanup retry.
- **Android Back**: Dispatches to the active profile, editor, post, notification, or search screen without losing drafts or closing while saving; removes the listener at the feed root to restore default OS Back, with explicit reconnect on listener failure.

> Note: Source and portable tests verify client logic and HTTP fixtures; real-device OS behavior, Stronghold/Keystore lifecycle, OIDC IdP integration, APNs/FCM push delivery, and store signing/distribution require separate native qualification.

## Push Notification Gateway

Set `VITE_YURUCOMMU_NOTIFICATION_PUSHER_GATEWAY_URL` at build time to the public notification pusher gateway URL when a host does not advertise one dynamically. APNs/FCM provider credentials belong exclusively to the gateway and are never bundled into the app.
