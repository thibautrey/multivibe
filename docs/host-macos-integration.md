# MultiVibe Host on macOS

MultiVibe Host installs a status-bar application and a background local
gateway. The application is menu-bar-only: it has no chat window, embedded
browser, App Intents, Services action or share extension.

## Menu bar

The status item shows the provider used most recently and its remaining
capacity: quota windows for a subscription provider, or the remaining prepaid
credit for pay-as-you-go. Clicking it opens a popover with:

- Host status and the current version.
- The provider and account overview, including quota windows, balances, reset
  times and health. Account tokens never cross into the interface process.
- Optional earnings and extension widgets.
- Update state, and explicit check/install actions.
- Launch-at-login, **Open Dashboard**, and **Quit**.

The popover is the only application window. Launching the app again leaves it in
the status bar; it does not open a separate chat surface. `LSUIElement` is set,
so the app has no Dock icon.

## Dashboard

**Open Dashboard** asks the Host for a one-time `desktop-session` link and opens
the local web dashboard in the default browser. The dashboard owns chat,
history, providers and settings; the menu-bar app only reports status and
controls the Host lifecycle.

## Packaging and verification

`scripts/provider-host/build-macos-native.mjs` compiles the remaining
`packaging/macos/*.swift` sources into the `MultiVibe Host` executable with
`swiftc`; no Chromium, face-recognition or App Intents resources are built.

The release packager signs, in order, the bundled Node binary check, updater,
Host launcher, Rust edge and the outer application bundle, then verifies the
sealed app. `scripts/provider-host/macos-menu-popover.test.mjs` compiles the
popover sources with a layout harness; `npm run test:provider-host` runs the
menu, updater, archive and packaging checks.
