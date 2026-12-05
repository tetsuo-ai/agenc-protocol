#!/bin/sh
# Regenerate the Windows x64 helper bundled in the otherwise standalone service.
# MinGW-w64 GCC 13.2.0. No CRT, DLLs shipped alongside it or build timestamps.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"${CC:-x86_64-w64-mingw32-gcc}" -Os -nostdlib -fno-ident -s \
  -Wl,--entry,entry,--subsystem,console,--no-insert-timestamp \
  -o "$work/retire.exe" retire-legacy-pid.c -lkernel32
node -e 'const fs = require("node:fs"); process.stdout.write(JSON.stringify(fs.readFileSync(process.argv[1]).toString("base64")) + "\n")' \
  "$work/retire.exe" > retire-legacy-pid.json
