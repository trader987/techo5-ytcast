#!/bin/sh
# Builds the add-on into out/: the bridge (arm), runtime.tar.gz (Alpine's Python and Node for armv7,
# yt-dlp, the receiver) and the entry, its files served from $1 (the laptop's address and port).
# The runtime folder is made once by Alpine's apk.static (see README); yt-dlp is the zipapp in $YTDLP.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
base=${1:?usage: build.sh http://<laptop>:8766}
rt=${RUNTIME_ROOT:?the Alpine root with python3 and nodejs (apk.static --arch armv7)}
ytdlp=${YTDLP:?the yt-dlp zipapp}
cd "$here"
mkdir -p out
GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags=-s -o out/techo5-ytcast-arm .
pkg=$(mktemp -d)
trap 'rm -rf "$pkg"' EXIT
cp -a "$rt"/. "$pkg"/
rm -rf "$pkg/dev" "$pkg/proc" "$pkg/sys" "$pkg/etc/apk"
mkdir -p "$pkg/app"
cp -r app/cast.mjs app/ytcr.cjs app/resolver.py app/jsc-server.cjs app/xml "$pkg/app/"
cp "$ytdlp" "$pkg/app/yt-dlp"
tar --owner=0 --group=0 -C "$pkg" -czf out/runtime.tar.gz .
cp addon.json out/addon.json
python3 mkentry.py "$base" >/dev/null
ls -l out
