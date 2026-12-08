#!/usr/bin/env bash
set -euo pipefail
cd /workspace/.test-harness/debs
REPO="http://deb.debian.org/debian"
PACKAGES=(
  libxcomposite1
  libxdamage1
  libxfixes3
  libxrandr2
  libasound2
  libatk1.0-0
  libatspi2.0-0
  libdbus-1-3
  libgbm1
  libnspr4
  libnss3
  libxkbcommon0
)

for pkg in "${PACKAGES[@]}"; do
  # 在索引中找到该包（取最后一个匹配块里的 Filename）
  filename=$(awk -v p="$pkg" '
    BEGIN{RS=""; FS="\n"}
    $0 ~ "Package: " p "\n" {
      for (i=1;i<=NF;i++) if ($i ~ /^Filename: /) { sub(/^Filename: /,"",$i); print $i }
    }' Packages)
  if [ -z "$filename" ]; then echo "!! 找不到包 $pkg"; exit 1; fi
  deb=$(basename "$filename")
  if [ ! -f "$deb" ]; then
    echo "下载 $deb"
    curl -sSL -o "$deb" "$REPO/$filename"
  fi
  dpkg-deb -x "$deb" /workspace/.test-harness/syslib
  echo "解包 $deb"
done
echo "完成"
