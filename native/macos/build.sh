#!/usr/bin/env bash
# Builds the native macOS helper. No-op on other platforms.
set -euo pipefail
cd "$(dirname "$0")"
if [[ "$(uname)" != "Darwin" ]]; then echo "skip native helper (not macOS)"; exit 0; fi
mkdir -p ../../dist/native
swiftc -O -o ../../dist/native/spidyy-helper SpidyyHelper.swift \
  -framework AppKit -framework ApplicationServices -framework AVFoundation -framework CoreGraphics
echo "built dist/native/spidyy-helper"
