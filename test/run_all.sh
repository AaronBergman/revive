#!/bin/bash
# Run every sandbox test in turn (each launches the sandbox Cursor fresh and stops it at the end).
# Build first: ./build.sh (the tests install dist/revive.vsix into the sandbox only).
cd "$(dirname "$0")"
rc=0
for t in t_dedup.py t_double_request.py t_midrestore.py t_doubling.py; do
  echo "=== $t"
  python3 "$t" || rc=1
done
exit $rc
