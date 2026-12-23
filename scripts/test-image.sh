#!/usr/bin/env bash
# Runs the integration tests inside the image, against a server of every PostgreSQL version:
#   docker build -t postgres-backup . && scripts/test-image.sh
# Only some versions: scripts/test-image.sh 16 17
set -euo pipefail
cd "$(dirname "$0")/.."

export IMAGE=${IMAGE:-postgres-backup}
export NAME=postgres-backup-test
LOGS=$(mktemp -d)
export LOGS
if [ $# -eq 0 ]; then set -- 14 15 16 17 18 19; fi

clean() {
  docker ps -aq --filter "label=$NAME" | xargs -r docker rm -fv > /dev/null
  docker network rm "$NAME" > /dev/null 2>&1 || true
}
trap 'clean; rm -rf "$LOGS"' EXIT
clean
docker network create "$NAME" > /dev/null

docker run -d --label "$NAME" --network "$NAME" --name "$NAME-s3" \
  -e ROOT_ACCESS_KEY=test-key -e ROOT_SECRET_KEY=test-secret versity/versitygw:latest posix /tmp > /dev/null
for version in "$@"; do
  docker run -d --label "$NAME" --network "$NAME" --name "$NAME-$version" \
    -e POSTGRES_PASSWORD=test "postgres:$version-alpine" -c fsync=off > /dev/null
done
for version in "$@"; do
  for _ in $(seq 120); do
    docker exec "$NAME-$version" pg_isready -q -h 127.0.0.1 && continue 2
    sleep 0.5
  done
  echo "PostgreSQL $version did not start."
  exit 1
done

# The same limits as in docker-compose.yml, so that a missing right shows up here.
test_version() {
  local started=$SECONDS
  if docker run --rm --label "$NAME" --network "$NAME" \
    --read-only --tmpfs /tmp --tmpfs /var/tmp:mode=1777 --cap-drop ALL --security-opt no-new-privileges --init \
    -v "$PWD/test:/app/test:ro" \
    -e "TEST_PG_HOST=$NAME-$1" -e TEST_PG_PORT=5432 -e TEST_PG_PASSWORD=test \
    -e "TEST_S3_ENDPOINT=http://$NAME-s3:7070" \
    "$IMAGE" sh -c 'node --test --test-concurrency=1 --test-reporter=spec test/integration/*.test.ts' \
    > "$LOGS/$1" 2>&1; then
    echo "PostgreSQL $1: $(awk '/^ℹ pass/ { print $3 }' "$LOGS/$1") tests passed in $((SECONDS - started)) s"
  else
    cat "$LOGS/$1"
    echo "PostgreSQL $1: FAILED"
    return 1
  fi
}
export -f test_version
printf '%s\n' "$@" | xargs -P 3 -I{} bash -c 'test_version {}'
