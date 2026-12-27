#!/usr/bin/env bash
# Runs the image of Simlock's gateway like klabs does, with a read-only filesystem and an unprivileged
# user. Checks that it makes keys that survive a restart, and that it has no phone without a Mac.
# Usage: scripts/simlock-smoke-test.sh <image>
set -euo pipefail

image=$1
name="sofa-simlock-smoke-test-$$"
versions="$(dirname "$0")/../images/simlock/versions.json"

cleanup() {
  status=$?
  if [[ $status != 0 ]]; then
    docker logs "$name" >&2 || true
  fi
  docker rm --force "$name" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "$name" >/dev/null
docker run --detach --name "$name" --read-only --tmpfs /tmp --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges \
  --volume "$name:/data" --publish 127.0.0.1::4700 "$image" >/dev/null

url() {
  echo "http://$(docker port "$name" 4700/tcp)"
}
wait_until_ready() {
  curl --fail --silent --show-error --retry 20 --retry-delay 1 --retry-all-errors "$(url)/v1/healthz"
  echo
}
simlock() {
  docker exec "$name" simlock "$@"
}
request() {
  curl --silent --header "authorization: Bearer $key" "$@"
}
wait_until_ready

[[ $(simlock --version) == *"$(sed -n 's/.*"simlock": "\(.*\)".*/\1/p' "$versions")"* ]]
key=$(simlock --gateway token create --role agent --label sofa | sed 's/.*"secret":"\([^"]*\)".*/\1/')
request "$(url)/v1/status" | grep --quiet '"workers":\[\]'
request --request POST --header 'content-type: application/json' --data '{"platform":"ios"}' \
  "$(url)/v1/lease-requests" | grep --quiet '"code":"NO_CAPACITY"'

echo "Without a key, nothing answers"
[[ $(curl --silent --output /dev/null --write-out '%{http_code}' "$(url)/v1/status") == 401 ]]

echo "Its keys survive a restart, which is clean"
docker stop --timeout 20 "$name" >/dev/null
[[ $(docker inspect --format '{{.State.ExitCode}}' "$name") == 0 ]]
docker start "$name" >/dev/null
wait_until_ready
request "$(url)/v1/leases" | grep --quiet '"leases":\[\]'

echo "Its log is in that of the container"
logs=$(docker logs "$name" 2>&1)
grep --quiet '"Daemon started"' <<<"$logs"
if grep --quiet "$key" <<<"$logs"; then
  echo "The log must not have a key" >&2
  exit 1
fi
