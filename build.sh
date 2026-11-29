#!/bin/bash
# Package the extension into dist/revive.vsix
set -e
cd "$(dirname "$0")/extension"
mkdir -p ../dist
npx --yes @vscode/vsce@latest package --skip-license -o ../dist/revive.vsix 2>&1 | grep -E 'DONE|ERROR|error' || true
