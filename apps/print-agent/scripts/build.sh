#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

raw_version="${VERSION:-$(git describe --tags --match 'print-agent-v*' --always --dirty 2>/dev/null || echo 0.1.15)}"
version="${raw_version#print-agent-v}"
mkdir -p dist
rm -rf dist/windows-amd64 dist/linux-amd64 dist/linux-arm64 \
  dist/darwin-amd64 dist/darwin-arm64
rm -f dist/bikri-print-agent* dist/SHA256SUMS dist/*.zip dist/*.tar.gz

build() {
  local goos="$1" goarch="$2" out="$3" extra="${4:-}"
  echo "building ${goos}/${goarch} -> dist/${out}"
  # shellcheck disable=SC2086
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags "-s -w -X main.version=${version} ${extra}" \
    -o "dist/${out}" ./cmd/bikri-print-agent
}

stage_readme() {
  local file="$1" platform="$2"
  cat > "$file" <<EOF
Bikri Print Agent ${version}
============================

Platform: ${platform}
Build:    ${version}

This package is unsigned. Windows SmartScreen or macOS Gatekeeper may warn on
first launch; verify the download against SHA256SUMS and only use builds from
the official Algovyn/Bikri release page.

The agent listens only on 127.0.0.1:17890 and prints through the operating
system's installed print queues. It does not send shop data to Algovyn.
EOF
}

if [[ -n "${PREBUILT_WINDOWS_EXE:-}" ]]; then
  echo "using prebuilt windows executable: ${PREBUILT_WINDOWS_EXE}"
  cp "${PREBUILT_WINDOWS_EXE}" dist/bikri-print-agent.exe
else
  build windows amd64 bikri-print-agent.exe "-H=windowsgui"
fi
build linux amd64 bikri-print-agent
build linux arm64 bikri-print-agent-linux-arm64
build darwin amd64 bikri-print-agent-darwin-amd64
build darwin arm64 bikri-print-agent-darwin-arm64

# Windows portable package.
mkdir -p dist/windows-amd64
cp dist/bikri-print-agent.exe dist/windows-amd64/
cp install/windows/install.ps1 install/windows/uninstall.ps1 \
  install/windows/README.txt dist/windows-amd64/
stage_readme dist/windows-amd64/BUILD.txt "windows/amd64"

# Linux packages.
mkdir -p dist/linux-amd64 dist/linux-arm64
cp dist/bikri-print-agent dist/linux-amd64/
cp dist/bikri-print-agent-linux-arm64 dist/linux-arm64/bikri-print-agent
for dir in linux-amd64 linux-arm64; do
  cp install/linux/install.sh install/linux/uninstall.sh \
    install/linux/bikri-print-agent.service "dist/${dir}/"
  stage_readme "dist/${dir}/BUILD.txt" "${dir}"
done

# macOS packages.
mkdir -p dist/darwin-amd64 dist/darwin-arm64
cp dist/bikri-print-agent-darwin-amd64 dist/darwin-amd64/bikri-print-agent
cp dist/bikri-print-agent-darwin-arm64 dist/darwin-arm64/bikri-print-agent
for dir in darwin-amd64 darwin-arm64; do
  cp install/macos/install.sh install/macos/uninstall.sh "dist/${dir}/"
  stage_readme "dist/${dir}/BUILD.txt" "${dir}"
done

python3 - <<'PY'
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

# Reproducible archive: fixed timestamps, sorted names and fixed permissions, so
# the same source tree produces the same zip (and SHA256SUMS) on every run.
# archive.write() embeds each file's current mtime and mode otherwise.
STAMP = (1980, 1, 1, 0, 0, 0)
root = Path("dist/windows-amd64")
with ZipFile("dist/bikri-print-agent-windows-amd64.zip", "w", ZIP_DEFLATED) as archive:
    for path in sorted(root.iterdir()):
        info = ZipInfo(path.name, STAMP)
        info.compress_type = ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        archive.writestr(info, path.read_bytes())
PY

# --sort/--mtime/--owner/--numeric-owner strip the build machine's mtimes,
# user names and uids from the tarball. Keep the file mode meaningful (the
# binary and scripts stay executable); the source tree is not shipped.
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf dist/bikri-print-agent-linux-amd64.tar.gz -C dist/linux-amd64 .
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf dist/bikri-print-agent-linux-arm64.tar.gz -C dist/linux-arm64 .
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf dist/bikri-print-agent-darwin-amd64.tar.gz -C dist/darwin-amd64 .
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf dist/bikri-print-agent-darwin-arm64.tar.gz -C dist/darwin-arm64 .

(
  cd dist
  sha256sum \
    bikri-print-agent-windows-amd64.zip \
    bikri-print-agent-linux-amd64.tar.gz \
    bikri-print-agent-linux-arm64.tar.gz \
    bikri-print-agent-darwin-amd64.tar.gz \
    bikri-print-agent-darwin-arm64.tar.gz > SHA256SUMS
)

echo "version: ${version}"
ls -lh dist/*.zip dist/*.tar.gz dist/SHA256SUMS
