#!/usr/bin/env bash
# Runs the gateway's image like klabs does, with a read-only filesystem and an unprivileged user, next
# to a fake control plane and a fake pod. Checks that SSH and mosh reach the pod, that its host key is
# pinned, and that the gateway does nothing else.
# Usage: scripts/gateway-smoke-test.sh <image>
set -euo pipefail

image=$1
name="sofa-gateway-smoke-test-$$"
config="$(dirname "$0")/../images/gateway/sshd_config"
node_image=node:26.15.1-trixie-slim

cleanup() {
  status=$?
  if [[ $status != 0 ]]; then
    for container in "$name" "$name-api" "$name-pod"; do
      echo "--- $container" >&2
      docker logs "$container" >&2 || true
    done
  fi
  docker rm --force "$name" "$name-api" "$name-pod" >/dev/null 2>&1 || true
  docker volume rm "$name-config" "$name-secrets" "$name-client" "$name-pod" >/dev/null || true
  docker network rm "$name" >/dev/null || true
  rm -f "/tmp/$name.log"
}
trap cleanup EXIT

fail() {
  echo "$*" >&2
  exit 1
}
# Fails unless the command succeeds within 30 seconds
eventually() {
  for _ in {1..60}; do
    if "$@" >/dev/null 2>&1; then
      return
    fi
    sleep 0.5
  done
  fail "Never succeeded: $*"
}

docker network create "$name" >/dev/null
for volume in config secrets client pod; do
  docker volume create "$name-$volume" >/dev/null
done

# Owned by root, like the ConfigMap and the Secret in klabs
docker run --rm --interactive --user 0:0 --entrypoint sh \
  --volume "$name-config:/config" --volume "$name-secrets:/secrets" \
  --volume "$name-client:/client" --volume "$name-pod:/pod" "$image" -euc '
    for key in secrets/ssh-host-ed25519-key secrets/gateway-client-ed25519-key client/key client/other \
      pod/host_key; do
      ssh-keygen -q -t ed25519 -N "" -C "" -f "/$key"
    done
    cat >/config/sshd_config
    cp /client/key.pub /config/authorized_keys
    chmod 0444 /config/*
    chgrp 1000 /secrets/*
    chmod 0440 /secrets/*
    echo "[127.0.0.1]:2222 $(cat /secrets/ssh-host-ed25519-key.pub)" >/client/known_hosts
    chown 1000:1000 /client/*

    mv /secrets/gateway-client-ed25519-key.pub /pod/authorized_keys
    cat >/pod/sshd_config <<EOF
Port 2222
HostKey /pod/host_key
PidFile none
UsePAM no
StrictModes no
AuthorizedKeysFile /pod/authorized_keys
ForceCommand /bin/echo "Hello from the pod"; [ -t 0 ] && /bin/echo "It has a terminal"; sleep 3
EOF
    chown 1000:1000 /pod/*' <"$config"

docker run --detach --name "$name-pod" --network "$name" --user 1000:1000 \
  --volume "$name-pod:/pod:ro" --entrypoint /usr/sbin/sshd "$image" -D -e -f /pod/sshd_config \
  >/dev/null
pod_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$name-pod")
read_key() {
  docker run --rm --volume "$name-$1:/keys:ro" --entrypoint cut "$image" --delimiter=' ' \
    --fields=1,2 "/keys/$2"
}
pod_key=$(read_key pod host_key.pub)
other_key=$(read_key client other.pub)

docker run --detach --name "$name-api" --network "$name" "$node_image" --eval '
  const {createServer} = require("node:http");
  const [podIp, podKey, otherKey] = process.argv.slice(1);
  const connection = (name, sshHostPublicKey) => [200, {
    workspaceId: "0197f3a0-0000-7000-8000-000000000000",
    name, state: "running", podIp, sshPort: 2222, sshHostPublicKey,
  }];
  const refusal = (status, code, message) => [status, {error: {code, message}}];
  const answers = {
    "/v1/workspaces/taxes/connect": connection("taxes", podKey),
    "/v1/workspaces/impostor/connect": connection("impostor", otherKey),
    "/v1/workspaces/starting/connect":
      refusal(409, "WORKSPACE_NOT_RUNNING", "Workspace starting is starting"),
    "/v1/workspaces/crashed/connect":
      refusal(503, "WORKSPACE_UNREACHABLE", "Workspace crashed does not accept connections now"),
  };
  createServer((request, response) => {
    console.log(request.method, request.url, request.headers["x-sofa-cli-version"]);
    const [status, body] = answers[request.url] ?? refusal(404, "NOT_FOUND", "Not found");
    response.writeHead(status).end(JSON.stringify(body));
  }).listen(8081);' "$pod_ip" "$pod_key" "$other_key" >/dev/null

docker run --detach --name "$name" --network "$name" \
  --read-only --tmpfs /run/ssh:mode=2777 --tmpfs /tmp --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges \
  --volume "$name-config:/etc/sofa-ssh/config:ro" \
  --volume "$name-secrets:/etc/sofa-ssh/secrets:ro" \
  --env "SOFA_API_PRIVATE_URL=http://$name-api:8081" "$image" >/dev/null

# Runs a command next to the gateway, as Tailscale does, with the Mac's key
client() {
  docker run --rm --network "container:$name" --user 1000:1000 --volume "$name-client:/client:ro" \
    --env TERM=xterm-256color --entrypoint timeout ${client_options[@]+"${client_options[@]}"} \
    "$image" --foreground 30 "$@"
}
client_options=()
ssh_options=(
  -F /dev/null -p 2222 -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=/client/known_hosts -o LogLevel=ERROR
)
gateway_ssh() {
  client ssh -i /client/key "${ssh_options[@]}" "$@" 2>&1
}
# Checks that a command fails, and says the text
refused() {
  local expected=$1 output
  shift
  if output=$("$@"); then
    fail "Must fail: $*"
  fi
  grep --fixed-strings --quiet -- "$expected" <<<"$output" || fail "Not '$expected': $output"
}
in_gateway() {
  docker exec "$name" sh -c "$1"
}
no_mosh_server() {
  in_gateway '! grep --quiet mosh-server /proc/[0-9]*/comm'
}
no_known_hosts() {
  [[ -z $(in_gateway 'ls /tmp') ]]
}

# Whether the gateway logged a line with both texts
logged() {
  grep --quiet "$1.*${2-}" <<<"$(docker logs "$name" 2>&1)"
}
eventually logged "Server listening on 127.0.0.1 port 2222"
# Writable, so that the container can write them again after a restart
[[ $(in_gateway 'stat --format="%a %u" /run/ssh/*' | xargs) == "600 1000 600 1000" ]]

echo "SSH reaches the pod, with its host key pinned"
gateway_ssh -tt sofa@127.0.0.1 attach taxes >"/tmp/$name.log" &
attached=$!
pinned() {
  [[ $(in_gateway 'cat /tmp/sofa-kh.*') == "[$pod_ip]:2222 $pod_key" ]]
}
eventually pinned
[[ $(in_gateway 'stat --format=%a /tmp/sofa-kh.*') == 600 ]]
wait "$attached"
grep --quiet "Hello from the pod" "/tmp/$name.log"
grep --quiet "It has a terminal" "/tmp/$name.log"
eventually no_known_hosts
refused "Host key verification failed" gateway_ssh -tt sofa@127.0.0.1 attach impostor

echo "mosh reaches the pod"
client_options=(--tty)
mosh_output=$(client sh -c 'stty rows 24 cols 80 && exec "$@"' sh \
  mosh -4 --port=60000:61000 --ssh="ssh -i /client/key ${ssh_options[*]}" \
  -- sofa@127.0.0.1 attach taxes) || true
client_options=()
grep --quiet "Hello from the pod" <<<"$mosh_output" || fail "No answer over mosh: $mosh_output"
eventually no_mosh_server
eventually no_known_hosts

echo "Workspaces that cannot be reached fail before mosh-server starts"
mosh_server="mosh-server 'new' '-c' '256' '-s' '-l' 'LANG=en_US.UTF-8' '-l' 'LC_ALL=C.UTF-8' '--'"
refused "Workspace starting is starting" \
  gateway_ssh sofa@127.0.0.1 "$mosh_server 'attach' 'starting'"
refused "Workspace crashed does not" gateway_ssh sofa@127.0.0.1 "$mosh_server 'attach' 'crashed'"
refused "Not found" gateway_ssh sofa@127.0.0.1 attach missing
no_mosh_server
no_known_hosts

echo "Nothing else is allowed"
refused "Sofa has no shell" gateway_ssh -tt sofa@127.0.0.1
refused "Only sofa attach" gateway_ssh sofa@127.0.0.1 id
refused "Only sofa attach" gateway_ssh sofa@127.0.0.1 "attach taxes; id"
refused "Only sofa attach" gateway_ssh sofa@127.0.0.1 "mosh-server new -- sh"
refused "subsystem request failed" gateway_ssh -s sofa@127.0.0.1 sftp
refused "stdio forwarding failed" gateway_ssh -W "$name-api:8081" sofa@127.0.0.1
# ssh opens a tunnel without asking the server, which then refuses each connection through it
client bash -c '
  ssh -i /client/key "$@" -L 9999:127.0.0.1:2222 -tt sofa@127.0.0.1 attach taxes >/dev/null 2>&1 &
  sleep 2
  exec 3<>/dev/tcp/127.0.0.1/9999
  wait' bash "${ssh_options[@]}"
logged "refused local port forward: originator 127.0.0.1 port" "target 127.0.0.1 port 2222"
refused "remote port forwarding failed" \
  gateway_ssh -o ExitOnForwardFailure=yes -R 9998:127.0.0.1:2222 sofa@127.0.0.1 attach taxes
refused "Permission denied (publickey)" \
  client bash -c 'ssh -i /client/other "$@" sofa@127.0.0.1 attach taxes 2>&1' bash "${ssh_options[@]}"
refused "Permission denied (publickey)" gateway_ssh root@127.0.0.1 attach taxes

# Last, as this server only ends a minute later, without a client
echo "mosh-server ends once its client has been gone for a week"
gateway_ssh sofa@127.0.0.1 "$mosh_server 'attach' 'taxes'" >/dev/null
in_gateway 'grep --quiet --text MOSH_SERVER_NETWORK_TMOUT=604800 /proc/[0-9]*/environ 2>/dev/null'
