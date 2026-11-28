#!/bin/bash
# Double-click to start Spidyy (builds first if needed).
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
[ -f dist/main/main.js ] || npm run build
npx electron .
