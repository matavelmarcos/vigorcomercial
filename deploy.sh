#!/bin/bash
# Deploy script for the Vigor Messaging app. It runs on the VPS.
#   By hand:      bash deploy.sh
#   Automatic:    GitHub Actions runs it after every push to main.
# It never touches .env or data.json (it only makes a backup of data.json).

# Everything lives inside a function so that bash reads the whole script
# before running it. Otherwise "git pull" could change this file while it runs.
main() {
  # Load Node if it was installed with nvm (harmless if it was not).
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
  set -eo pipefail

  cd "$(dirname "$0")"
  APP_NAME="${PM2_NAME:-vigor}"

  echo "==> Backing up data.json (the last 10 copies are kept)"
  if [ -f data.json ]; then
    mkdir -p backups
    cp data.json "backups/data-$(date +%Y%m%d-%H%M%S).json"
    ls -1t backups/data-*.json | tail -n +11 | xargs -r rm --
  fi

  echo "==> Pulling the latest code"
  git pull --ff-only

  echo "==> Installing packages"
  npm ci

  echo "==> Building the front end"
  npm run build

  echo "==> Restarting $APP_NAME"
  pm2 restart "$APP_NAME" --update-env
  pm2 save

  echo "==> Checking that the app answers"
  PORT_TO_CHECK="$(grep -E '^PORT=' .env 2>/dev/null | tail -n1 | cut -d= -f2 | tr -d '\r"' || true)"
  PORT_TO_CHECK="${PORT_TO_CHECK:-3000}"
  for _ in $(seq 1 25); do
    if curl -fsS "http://localhost:${PORT_TO_CHECK}/api/auth/session" > /dev/null 2>&1; then
      echo "==> Deploy finished: the app is answering on port ${PORT_TO_CHECK}"
      return 0
    fi
    sleep 1
  done

  echo "ERROR: the app did not answer on port ${PORT_TO_CHECK}. Last log lines:"
  pm2 logs "$APP_NAME" --lines 30 --nostream || true
  return 1
}

main "$@"
exit

