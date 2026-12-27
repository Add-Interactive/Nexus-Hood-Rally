#!/bin/bash
# Build the Nexus Hood Rally Android shell APK — no Gradle, plain javac/d8/aapt2,
# mirroring ~/android-dev/smoke-build.sh.
#
#   source ~/android-dev/env.sh   (or just run this script — it sources it)
#   ./build-apk.sh
#
# Output: ~/workspace/nexus-hood-rally-android/NexusHoodRally.apk
# (kept OUTSIDE the git repo — binaries don't ride the snapshot push)
set -euo pipefail

source "$HOME/android-dev/env.sh"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$HOME/workspace/nexus-hood-rally-android"
BUILD="$OUT_DIR/build"
APK="$OUT_DIR/NexusHoodRally.apk"

BT="$ANDROID_HOME/build-tools/36.0.0"
AJ="$ANDROID_HOME/platforms/android-36/android.jar"
KS="$HOME/android-dev/debug.keystore"

rm -rf "$BUILD"
mkdir -p "$BUILD/classes" "$BUILD/dex" "$BUILD/compiled"

# Launcher icons are generated artifacts (binary PNGs don't ride the git
# snapshot push), so regenerate them when they're absent.
if [ ! -f "$HERE/res/mipmap-xxxhdpi/ic_launcher.png" ]; then
  echo "== generating launcher icons (make-icons.py)"
  (cd "$HERE" && python3 make-icons.py)
fi

echo "== compile resources"
"$BT/aapt2" compile --dir "$HERE/res" -o "$BUILD/compiled/res.zip"

echo "== javac"
javac -encoding UTF-8 -source 8 -target 8 -classpath "$AJ" -d "$BUILD/classes" \
    "$HERE/src/com/addinteractive/nexushoodrally/MainActivity.java"

echo "== d8"
"$BT/d8" --min-api 24 --output "$BUILD/dex" $(find "$BUILD/classes" -name '*.class')

echo "== aapt2 link"
"$BT/aapt2" link -o "$BUILD/unsigned.apk" -I "$AJ" \
    --manifest "$HERE/AndroidManifest.xml" \
    --java "$BUILD/gen" \
    "$BUILD/compiled/res.zip"

echo "== add dex + align"
(cd "$BUILD/dex" && zip -q "$BUILD/unsigned.apk" classes.dex)
"$BT/zipalign" -f 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"

echo "== sign (debug key — personal sideload build)"
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
    --out "$APK" "$BUILD/aligned.apk"

echo "== verify"
"$BT/apksigner" verify --print-certs "$APK" | head -3
"$BT/aapt2" dump badging "$APK" | head -6
ls -la "$APK"
echo "BUILD_OK $APK"
