#!/usr/bin/env bash
# Push the server to the Pi (ssh alias "pi") and (re)start it: bash deploy.sh
# Copies code + compose files only; .env, data/ and ts-state/ on the Pi are never touched.
set -euo pipefail
cd "$(dirname "$0")"
DEST=homelab/apps/talkapp

tar -cf - -C server/deploy/pi docker-compose.yml serve.json \
  | ssh pi "mkdir -p $DEST/server $DEST/data && tar -xf - -C $DEST"
tar -cf - -C server Dockerfile package.json package-lock.json index.js db.js \
  | ssh pi "tar -xf - -C $DEST/server"

ssh pi bash -s <<EOF
set -e
cd $DEST
if [ ! -f .env ]; then
  umask 077
  {
    echo "JWT_SECRET=\$(openssl rand -hex 32)"
    echo "SIGNUP_KEY=\$(openssl rand -hex 3)"
    echo "TURN_SECRET=\$(openssl rand -hex 32)"
    echo "TURN_URLS="
  } > .env
  echo "wrote new .env"
fi
docker compose up -d --build
docker compose ps
EOF
