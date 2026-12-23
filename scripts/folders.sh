#!/bin/sh
# Makes sure that the app can write in its two folders, "data" and "backups". Run it after the build and before the start:
# "make up" and "make deploy-prod" do that. It leaves folders with files in them alone, and also a choice made in .env.
set -eu
cd "$(dirname "$0")/.."

VOLUMES='APP_DATA=dump_postgres_data
APP_BACKUPS=dump_postgres_backups'

chosen() {
  [ -n "${APP_DATA:-}${APP_BACKUPS:-}" ] || grep -Eqs '^[[:space:]]*APP_(DATA|BACKUPS)=' .env
}

# A folder that cannot be read counts as one with files in it.
is_empty() {
  files=$(ls -A "$1") || return 1
  [ -z "$(printf '%s\n' "$files" | grep -vxE '\.gitkeep|\.DS_Store')" ]
}

create_volumes() {
  docker volume create dump_postgres_data > /dev/null
  docker volume create dump_postgres_backups > /dev/null
}

if chosen; then
  if printf '%s\n' "${APP_DATA:-}" "${APP_BACKUPS:-}" | cat - .env 2> /dev/null | grep -q 'dump_postgres_'; then create_volumes; fi
  exit 0
fi

mkdir -p data backups
if ! is_empty data || ! is_empty backups; then exit 0; fi

if [ "$(uname -s)" = Darwin ]; then
  # Docker on a Mac runs in a virtual machine, and with Colima only root can write in a folder of the Mac.
  create_volumes
  umask 077
  printf '\n# Added by scripts/folders.sh: on a Mac, the app keeps its files in Docker volumes.\n%s\n' "$VOLUMES" >> .env
  echo 'On a Mac, the app keeps its files in two Docker volumes and not in the folders "data" and "backups". This is now in .env.'
else
  # The app is user 1001, and these folders belong to whoever downloaded the project. When this fails, the app says what to do.
  docker compose run --rm --no-deps -T --user 0:0 --cap-add CHOWN --entrypoint chown app 1001:1001 /app/data /app/backups || true
fi
