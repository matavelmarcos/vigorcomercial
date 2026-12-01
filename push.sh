#!/bin/bash
cd "$(dirname "$0")" || exit 1
git add .
if git diff --cached --quiet; then
  echo "Nothing to commit"
  exit 0
fi
git commit -m "${1:-Update from VPS $(date '+%Y-%m-%d %H:%M')}"
git pull --rebase
git push
