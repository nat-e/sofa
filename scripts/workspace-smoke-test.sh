#!/usr/bin/env bash
# Runs the workspace's image like its pod does, as an unprivileged user with a volume, next to a fake
# control plane, which is also Pi's model. Checks that it becomes ready, with a repo, Pi and the
# project's commands in tmux, that Git and gh get their credentials, and that a restart keeps its
# files.
# Usage: scripts/workspace-smoke-test.sh <image>
set -euo pipefail

image=$1
name="sofa-workspace-smoke-test-$$"

cleanup() {
  status=$?
  if [[ $status != 0 ]]; then
    docker logs "$name" || true
    docker exec "$name" tmux capture-pane -p -t main:pi || true
    docker logs "$name-api" || true
  fi
  docker rm --force "$name" "$name-api" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null || true
  docker network rm "$name" >/dev/null || true
}
trap cleanup EXIT

# Fails unless the command succeeds within 60 seconds
eventually() {
  for _ in {1..120}; do
    if "$@" >/dev/null 2>&1; then
      return
    fi
    sleep 0.5
  done
  echo "Never succeeded: $*" >&2
  return 1
}
in_workspace() {
  docker exec "$name" "$@"
}
# Whether the control plane got a report that contains the text. Not with a pipe, here and below: grep
# stops at the first match, and pipefail would then fail for the command before it
reported() {
  grep --fixed-strings --quiet -- "$1" <<<"$(docker logs "$name-api")"
}
pane_contains() {
  grep --fixed-strings --quiet -- "$2" <<<"$(in_workspace tmux capture-pane -p -t "main:$1")"
}

docker network create "$name" >/dev/null
docker volume create "$name" >/dev/null

docker run --detach --name "$name-api" --network "$name" --entrypoint node "$image" --eval '
  const {createServer} = require("node:http");
  createServer(async (request, response) => {
    const body = await Array.fromAsync(request);
    console.log(request.method, request.url, request.headers.authorization, body.join(""));
    if (request.url === "/internal/git-credential") {
      const expiresAt = "2100-01-01T00:00:00Z";
      response.end(JSON.stringify({username: "x-access-token", password: "ghs_fake", expiresAt}));
      return;
    }
    if (!request.url.endsWith("/chat/completions")) {
      response.end("{}");
      return;
    }
    const chunk = (delta, finish_reason) =>
      `data: ${JSON.stringify({id: "1", object: "chat.completion.chunk", created: 1, model: "fake",
        choices: [{index: 0, delta, finish_reason}]})}\n\n`;
    response.writeHead(200, {"content-type": "text/event-stream"});
    response.write(chunk({role: "assistant", content: "Hello from the model"}, null));
    response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
  }).listen(8082);' >/dev/null

models='{"providers": {"fake": {
  "baseUrl": "http://'"$name"'-api:8082/v1", "api": "openai-completions", "apiKey": "none",
  "models": [{"id": "fake"}]
}}}'
docker run --rm --volume "$name:/workspace" --entrypoint bash "$image" -c '
  mkdir -p /workspace/home/.pi/agent && cd /workspace/home/.pi/agent
  echo "$1" >models.json
  echo "{\"defaultProvider\": \"fake\", \"defaultModel\": \"fake\"}" >settings.json' \
  bash "$models"

boot_config='{
  "repos": [{
    "name": "hello",
    "url": "https://github.com/octocat/Hello-World.git",
    "defaultBranch": "master",
    "branch": "sofa/smoke-test"
  }],
  "setupCommand": "echo set up > /tmp/setup; echo \"token: [$SOFA_WORKSPACE_TOKEN]\"",
  "devCommand": "echo \"dev server\"; sleep infinity;",
  "instructions": "Be brief.",
  "prompt": "Say \"hi\"; $(touch /tmp/pwned)"
}'
docker run --detach --name "$name" --network "$name" \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
  --volume "$name:/workspace" --env HOME=/workspace/home --env SOFA_WORKSPACE=1 --env GIT_TERMINAL_PROMPT=0 \
  --env "SOFA_API_INTERNAL_URL=http://$name-api:8082" --env SOFA_WORKSPACE_TOKEN=secret-token \
  --env "SOFA_BOOT_CONFIG=$boot_config" "$image" >/dev/null

eventually reported 'POST /internal/report Bearer secret-token {"ready":true,"agentState":"idle"'
[[ $(in_workspace git -C /workspace/repos/hello branch --show-current) == sofa/smoke-test ]]
[[ $(in_workspace tmux list-windows -t main -F '#{window_name}' | xargs) == "pi dev" ]]

eventually pane_contains dev "dev server"
pane_contains dev "token: []"
[[ $(in_workspace cat /tmp/setup) == "set up" ]]

# Pi gets the exact prompt and the instructions, and its extension reports through sofa-agent
eventually pane_contains pi "Hello from the model"
reported 'Say \"hi\"; $(touch /tmp/pwned)'
reported 'Be brief.'
eventually reported '"agentState":"done"'
if in_workspace test -e /tmp/pwned; then
  echo "A shell ran the prompt" >&2
  exit 1
fi

for command in chezmoi curl fd gh git mise node npm pi psql python3 rg ssh; do
  in_workspace bash -lc "command -v $command" >/dev/null
done

# Git and gh get a credential for the repo from the control plane, through sofa-agent. A project's own
# Node, first in the PATH, does not matter
credential=$(in_workspace bash -c '
  mkdir /tmp/bin && printf "#!/bin/sh\nexit 1\n" >/tmp/bin/node && chmod +x /tmp/bin/node
  printf "url=https://github.com/octocat/private.git\n\n" | PATH=/tmp/bin:$PATH git credential fill')
grep --quiet '^password=ghs_fake$' <<<"$credential"
grep --quiet '^password_expiry_utc=4102444800$' <<<"$credential"
reported 'git-credential Bearer secret-token {"host":"github.com","path":"octocat/private.git"}'
[[ $(in_workspace sh -c 'cd /workspace/repos/hello && gh auth token') == ghs_fake ]]
reported 'git-credential Bearer secret-token {"host":"github.com","path":"octocat/Hello-World.git"}'
[[ $(in_workspace bash -lc 'command -v gh') == /usr/local/bin/gh ]]
[[ $(in_workspace gh --version) == 'gh version '* ]]

for url in git@github.com:octocat/private.git ssh://git@github.com/octocat/private.git; do
  [[ $(in_workspace git ls-remote --get-url "$url") == https://github.com/octocat/private.git ]]
done
[[ $(in_workspace git config --system user.email) == sofa@k-labs.io ]]
in_workspace test -x /workspace/repos/hello/.git/hooks/pre-push

if in_workspace grep --recursive --quiet --no-messages ghs_fake /workspace /tmp; then
  echo "A token is on the disk" >&2
  exit 1
fi

in_workspace touch /workspace/repos/hello/uncommitted
docker restart "$name" >/dev/null
ready_count() {
  [[ $(docker logs "$name" 2>&1 | grep --count '^Workspace ready$') == 2 ]]
}
eventually ready_count
in_workspace test -e /workspace/repos/hello/uncommitted

# A workspace without sofa-agent could not be seen: Kubernetes must restart it
in_workspace pkill --full sofa-agent.js
[[ $(docker wait "$name") == 1 ]]
