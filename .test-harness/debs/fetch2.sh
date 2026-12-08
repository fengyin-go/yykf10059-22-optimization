#!/usr/bin/env bash
set -euo pipefail
cd /workspace/.test-harness/debs
REPO="http://deb.debian.org/debian"
for pkg in libxi6 libdrm2 libwayland-server0; do
  filename=$(awk -v p="$pkg" 'BEGIN{RS=""; FS="\n"} $0 ~ "Package: " p "\n" {for (i=1;i<=NF;i++) if ($i ~ /^Filename: /){sub(/^Filename: /,"",$i); print $i}}' Packages)
  deb=$(basename "$filename")
  [ -f "$deb" ] || curl -sSL -o "$deb" "$REPO/$filename"
  dpkg-deb -x "$deb" /workspace/.test-harness/syslib
  echo "解包 $deb"
done
