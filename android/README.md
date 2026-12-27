# Nexus Hood Rally — Android app

A thin native Android shell over the **live** Nexus Hood Rally web app.
There is no separate Android codebase for the terminal itself: the app is
one full-screen WebView pointed at the Nexus Hood server running on Jeff's
MSI, so every future web feature arrives on the phone automatically the
moment the server has it.

- **Package:** `com.addinteractive.nexushoodrally`
- **Label:** Nexus Hood Rally · versionName `1.0`, versionCode `1`
- **minSdk 24 / targetSdk 36** · plain Java, framework widgets only — no
  Gradle, no AndroidX, no external dependencies.

## Default server address

```
http://100.94.217.46:4173
```

That's the MSI's Tailscale address; the server serves plain HTTP on the
tailnet, so the app allows cleartext traffic (scoped to this app only).

### Changing the server address

Open the app → **⋮ menu**:

- **Server address** — type any URL, Save. Persisted across launches.
- **Preset: MSI (Tailscale)** — `http://100.94.217.46:4173`
- **Preset: This device (localhost)** — `http://127.0.0.1:4173`
- **Preset: Emulator host** — `http://10.0.2.2:4173`
- **Reload** — reload the page.
- **Reset to MSI default** — back to the Tailscale address.

Links to the configured host stay inside the app; links to any other host
open in the system browser. The Back key walks WebView history first and
only exits at the root. If the server can't be reached (or answers
404/500), a dark error screen says so, shows the failing URL, and offers a
Retry button — *"Check Tailscale is on and the MSI is awake."*

## Build

Uses the local Android toolchain in `~/android-dev` (JDK 17, SDK 36,
build-tools 36.0.0) — the same javac → d8 → aapt2 → zipalign → apksigner
pipeline as `~/android-dev/smoke-build.sh`:

```bash
source ~/android-dev/env.sh
cd android/
python3 make-icons.py   # only if the launcher icons need regenerating
./build-apk.sh
```

Output: `~/workspace/nexus-hood-rally-android/NexusHoodRally.apk`
(kept outside the git repo on purpose — binaries don't ride the snapshot
push).

## Honest limits

- **Needs Tailscale on the phone and the MSI awake.** No tailnet, no
  server — the app shows the error screen, not a cached copy.
- **Sideload build, debug-signed.** The APK is signed with the local debug
  key (`~/android-dev/debug.keystore`). It's a personal build for Jeff's
  phone, not a Play Store build: install it by opening the APK file on the
  phone and allowing installs from that source.
- **Install-testing is on a real phone.** The build is verified here with
  `apksigner verify` and `aapt2 dump badging`; nobody here has run it on a
  device.
