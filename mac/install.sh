#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
root=$(pwd -P)
app="$HOME/Applications/Holmes.app"
test ! -e "$app" || { echo "Holmes.app already exists. Keep the existing launcher."; exit 1; }
test -x "$root/holmes"
bun_path=$(command -v bun)
build=$(mktemp -d)/Holmes.app
mkdir -p "$build/Contents/MacOS" "$HOME/Applications"
swiftc -O mac/Launcher.swift -o "$build/Contents/MacOS/Holmes"
python3 - "$build/Contents/Info.plist" "$root" "$bun_path" <<'PY'
import plistlib,sys
with open(sys.argv[1],"wb") as f:
    plistlib.dump(dict(CFBundleIdentifier="org.holmes.launcher", CFBundleName="Holmes",
        CFBundleExecutable="Holmes", CFBundlePackageType="APPL", CFBundleVersion="1",
        LSUIElement=True, HolmesRoot=sys.argv[2], BunPath=sys.argv[3]),f)
PY
codesign --sign - "$build"
codesign --verify --strict "$build"
mv -n "$build" "$app"
echo "Installed. To connect your agent, ask it to run: '$root/holmes' setup"
