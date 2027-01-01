#!/usr/bin/env bash
# Runs the workspace's image like its pod does, as an unprivileged user with a volume, next to a fake
# control plane, which is also Pi's model. Checks that it prepares a copy of a project, that a
# workspace clones it and becomes ready, with a repo, Pi and the project's commands in tmux, that the
# settings of its user work in Git, zsh, tmux and Pi, with and without the internet, that all but
# sofa-agent has the variables of the project, that Pi gets the messages to it, that the gateway can
# attach to it, that Git and gh get their credentials, that Pi gets the tokens of the model
# subscriptions, loads the extensions of the image, lists the tools and the skills of the project, also
# in a subagent, and reports what it said, and that it stops cleanly and starts again with its files, its
# chat and new settings.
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
    docker logs "$name-offline" || true
  fi
  docker rm --force "$name" "$name-api" "$name-client" "$name-offline" \
    >/dev/null 2>&1 || true
  docker volume rm "$name" "$name-client" "$name-copy" "$name-offline" >/dev/null || true
  docker network rm "$name" "$name-offline" >/dev/null || true
}
trap cleanup EXIT
# Most checks say nothing when they fail
trap 'echo "Line $LINENO failed. Last output: ${output:-}" >&2' ERR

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
# Neither function pipes into `grep --quiet`: it stops at the first match, which can fail the command
# that still writes to it
# Whether the control plane got a report that contains the text
reported() {
  [[ $(docker logs "$name-api") == *"$1"* ]]
}
pane_contains() {
  [[ $(in_workspace tmux capture-pane -p -t "main:$1") == *"$2"* ]]
}
# Whether the model got a request with this text that also lists the skill of the project
model_got_skill() {
  local requests
  requests=$(docker logs "$name-api" | grep '/chat/completions' | grep --fixed-strings -- "$1")
  [[ $requests == *'<name>sofa-smoke-skill</name>'* ]]
}
# Prints the output of a command that is typed in a new tab, in a folder of the container
type_in_tab() {
  local container=$1 folder=$2 command=$3
  docker exec "$container" tmux new-window -d -t main: -n shell -c "$folder"
  docker exec "$container" tmux send-keys -t main:shell \
    "{ $command; } >/tmp/tab-output 2>&1; touch /tmp/tab-done" Enter
  eventually docker exec "$container" test -e /tmp/tab-done
  docker exec "$container" cat /tmp/tab-output
  docker exec "$container" rm /tmp/tab-output /tmp/tab-done
  docker exec "$container" tmux kill-window -t main:shell
}
pane_shell_is() {
  [[ $(in_workspace tmux display-message -p -t main:shell '#{pane_current_command}') == "$1" ]]
}

docker network create "$name" >/dev/null
docker volume create "$name" >/dev/null
docker volume create "$name-client" >/dev/null
docker volume create "$name-copy" >/dev/null
# The gateway's key, and another one
docker run --rm --user 0:0 --volume "$name-client:/client" --entrypoint bash "$image" -c '
  for key in gateway other; do
    ssh-keygen -q -t ed25519 -N "" -C "" -f "/client/$key"
  done
  chown 1000:1000 /client/*'
gateway_key=$(docker run --rm --volume "$name-client:/client" --entrypoint cut "$image" \
  --delimiter=' ' --fields=1,2 /client/gateway.pub)

docker run --detach --name "$name-api" --network "$name" --entrypoint node "$image" --eval '
  const {createHash} = require("node:crypto");
  const {createServer} = require("node:http");
  const skillUri = "skill://acme/smoke-skill/SKILL.md";
  const skill = "---\nname: smoke-skill\ndescription: A skill\n---\nAsk a subagent.";
  // The first one is the prompt of the workspace
  const texts = {
    first: "Say \"hi\"; $(touch /tmp/pwned)",
    second: "/quit $(touch /tmp/pwned)",
  };
  let messages = Object.entries(texts).map(([id, text]) => ({id, workspaceId: "smoke-test", text,
    deliveredAt: null, createdAt: "2026-12-25T10:00:00Z"}));
  const {setTimeout: sleep} = require("node:timers/promises");
  let etag = "first";
  // The configs of the pods by their token, which this script sets
  const configs = new Map();
  createServer(async (request, response) => {
    const body = await Array.fromAsync(request);
    if (request.method === "PUT") {
      configs.set(`Bearer ${request.url.slice(1)}`, body.join(""));
      response.end();
      return;
    }
    console.log(request.method, request.url, request.headers.authorization, body.join(""));
    if (request.url === "/internal/git-credential") {
      const expiresAt = "2100-01-01T00:00:00Z";
      response.end(JSON.stringify({username: "x-access-token", password: "ghs_fake", expiresAt}));
      return;
    }
    if (request.url === "/internal/config") {
      const config = configs.get(request.headers.authorization);
      response.writeHead(config === undefined ? 503 : 200).end(config);
      return;
    }
    // The tokens of the subscriptions, which change once, long after the start
    if (request.url.startsWith("/internal/provider-tokens")) {
      const known = request.headers["if-none-match"];
      for (let wait = 0; known === etag && wait < 20; wait++) {
        await sleep(100);
      }
      const access = `access-${etag}`;
      const providers = {openai: {type: "oauth", access, refresh: "", expires: 4102444800000}};
      response.writeHead(known === etag ? 304 : 200, {etag});
      response.end(known === etag ? undefined : JSON.stringify({providers}));
      return;
    }
    if (request.url === "/login") {
      etag = "second";
    }
    if (request.url === "/internal/messages") {
      response.end(JSON.stringify({messages}));
      return;
    }
    const acknowledged = /^\/internal\/messages\/(\w+)\/ack$/.exec(request.url)?.[1];
    messages = messages.filter(({id}) => id !== acknowledged);
    if (request.url === "/internal/commands") {
      await sleep(2000);
      response.writeHead(204).end();
      return;
    }
    // The Metorial of the project, with its tools and skills
    if (request.url === "/internal/mcp") {
      const {id, method} = body.length > 0 ? JSON.parse(body.join("")) : {};
      if (id === undefined) {
        response.writeHead(request.method === "GET" ? 405 : 202).end();
        return;
      }
      const results = {
        "initialize": {
          protocolVersion: "2025-06-18",
          capabilities: {
            tools: {},
            resources: {},
            extensions: {"io.modelcontextprotocol/skills": {}},
          },
          serverInfo: {name: "sofa", version: "1"},
        },
        "tools/list": {
          tools: [{name: "smoke_tool", description: "A tool", inputSchema: {type: "object"}}],
        },
        "resources/list": {resources: []},
        "resources/templates/list": {resourceTemplates: []},
        "skills/list": {
          skills: [{
            uri: skillUri,
            frontmatter: {name: "smoke-skill", description: "A skill"},
            resources: [{
              uri: skillUri,
              digest: `sha256:${createHash("sha256").update(skill).digest("hex")}`,
              size: skill.length,
            }],
          }],
        },
        "resources/read": {contents: [{uri: skillUri, text: skill}]},
      };
      const result = results[method] ?? {};
      response.writeHead(200, {"content-type": "application/json"});
      response.end(JSON.stringify({jsonrpc: "2.0", id, result}));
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
    // Does what the skill says
    const lastMessage = JSON.parse(body.join("")).messages.at(-1);
    if (lastMessage.role === "user" && JSON.stringify(lastMessage).includes("Ask a subagent.")) {
      const input = {subagent_type: "general-purpose", description: "Help", prompt: "Help the skill"};
      const call = {name: "subagent", arguments: JSON.stringify(input)};
      const toolCall = {index: 0, id: "call", type: "function", function: call};
      response.write(chunk({role: "assistant", tool_calls: [toolCall]}, null));
      response.end(`${chunk({}, "tool_calls")}data: [DONE]\n\n`);
      return;
    }
    response.write(chunk({role: "assistant", content: "Hello from the model"}, null));
    response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
  }).listen(8082);' >/dev/null

# Makes the control plane give a config to the pod with this token
set_config() {
  docker exec "$name-api" node --eval '
    const [token, body] = process.argv.slice(1);
    fetch(`http://localhost:8082/${token}`, {method: "PUT", body});' "$1" "$2"
}

models='{"providers": {"fake": {
  "baseUrl": "http://'"$name"'-api:8082/v1", "api": "openai-completions", "apiKey": "none",
  "models": [{"id": "fake"}]
}}}'

# Runs the image as the other pods do, with the given options and command
run_like_pod() {
  docker run --rm --network "$name" --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /runtime:mode=2777 "$@"
}
init_folders=(--dir /workspace/home --dir /workspace/repos --dir /workspace/services/db
  --runtime-dir /runtime/db/0)
run_like_pod --volume "$name-copy:/workspace" --entrypoint node "$image" \
  /opt/sofa/init-workspace.js --mode prepare "${init_folders[@]}"
docker run --rm --volume "$name-copy:/workspace" --entrypoint bash "$image" -c '
  mkdir -p /workspace/home/.pi/agent && cd /workspace/home/.pi/agent
  echo "$1" >models.json' \
  bash "$models"

# Prepares a copy with a file that Git does not know, and a folder that nobody can write to
prepare_config='{
  "repos": [{
    "name": "hello",
    "url": "https://github.com/octocat/Hello-World.git",
    "defaultBranch": "master"
  }],
  "devTools": ["sofa-unknown-tool", "fzf", "npm:semver"],
  "environment": {"API_KEY": "made-up", "SOFA_PREPARE_TOKEN": "mine"},
  "setupCommand": "set -e; mkdir -p built/mod; echo \"token: [$SOFA_PREPARE_TOKEN], key: [$API_KEY]\" >built/out; echo changed >README; touch built/mod/file; chmod 555 built/mod; printf \"url=https://github.com/octocat/private.git\\n\\n\" | git credential fill | grep --quiet ^password=ghs_fake$"
}'
eventually set_config prepare-token "$prepare_config"
run_like_pod --volume "$name-copy:/workspace" --env HOME=/workspace/home \
  --env GIT_TERMINAL_PROMPT=0 --env "SOFA_API_INTERNAL_URL=http://$name-api:8082" \
  --env SOFA_PREPARE_TOKEN=prepare-token \
  --entrypoint tini "$image" -- node /opt/sofa/prepare.js
reported 'git-credential Bearer prepare-token {"host":"github.com","path":"octocat/private.git"}'
# It has the dev tools, except for the one that does not exist, but no config with them
run_like_pod --volume "$name-copy:/workspace" --entrypoint bash "$image" -ec '
  cd /workspace/home
  [[ -d .local/share/mise/installs/fzf && -d .local/share/mise/installs/npm-semver ]]
  [[ ! -e .config/mise/conf.d/10-sofa.toml ]]
  grep --quiet sofa-unknown-tool .local/state/sofa/dev-tools.log'

# A second time changes nothing, as the workspace then has its files
for _ in 1 2; do
  run_like_pod --volume "$name:/workspace" --volume "$name-copy:/prepared:ro" --entrypoint bash \
    "$image" -c 'node /opt/sofa/init-workspace.js "$@" && [[ $(stat -c %a /runtime/db/0) == 755 ]]' \
    bash --mode workspace --prepared /prepared "${init_folders[@]}"
done

# Text that a shell or Kubernetes could expand
tricky_json='"a \"b\" $(HOME) `id` $HOME\\\n  second line"'
# Prints the config of the workspace, with these settings of its user
workspace_config() {
  echo '{
  "name": "smoke-test",
  "project": "smoke-project",
  "user": {"login": "ada@example.com", "name": "Ada"},
  "repos": [{
    "name": "hello",
    "url": "https://github.com/octocat/Hello-World.git",
    "defaultBranch": "master",
    "branch": "sofa/smoke-test"
  }],
  "setupCommand": "echo set up > /tmp/setup; printenv API_KEY >/tmp/setup-key; echo \"token: [$SOFA_WORKSPACE_TOKEN]\"",
  "devCommand": "echo \"dev server\"; sleep infinity;",
  "instructions": "Be brief.",
  "settings": '"$1"',
  "environment": {
    "API_KEY": '"$tricky_json"',
    "HOME": "/tmp",
    "PATH": "/tmp",
    "SOFA_WORKSPACE_TOKEN": "mine",
    "SOFA_WORKSPACE_NAME": "smoke-test",
    "SOFA_PROJECT_NAME": "smoke-project"
  },
  "hasMetorial": true,
  "gatewaySshPublicKey": "'"$gateway_key"'"
}'
}
# Creates the container of the workspace
start_workspace() {
  docker run --detach --name "$name" --network "$name" \
    --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
    --volume "$name:/workspace" --env HOME=/workspace/home --env SOFA_WORKSPACE=1 --env GIT_TERMINAL_PROMPT=0 \
    --env "SOFA_API_INTERNAL_URL=http://$name-api:8082" --env SOFA_WORKSPACE_TOKEN=secret-token \
    "$image" >/dev/null
}
pi_settings='{"defaultProvider": "fake", "defaultModel": "fake"}'
settings='{
  "git": {"name": "Ada \"$(touch /tmp/pwned)\" `id` $(SOFA_WORKSPACE_TOKEN)", "email": "ada@example.com"},
  "devTools": ["sofa-unknown-tool", "fzf", "npm:semver"],
  "shell": "\n# $(touch /tmp/pwned) `touch /tmp/pwned`\nexport ADA=\"it works\" \\\n  GRACE=1\n\n",
  "tmux": "set -g @ada \"$(touch /tmp/pwned) `id`\"\nset -g history-limit 1234",
  "agents": {"pi": {"settings": '"$pi_settings"'}}
}'
# It waits for a control plane that does not give its config yet
start_workspace
eventually reported 'GET /internal/config Bearer secret-token'
set_config secret-token "$(workspace_config "$settings")"

eventually reported 'POST /internal/report Bearer secret-token {"ready":true,"agentState":"idle"'
# The host keys the control plane got, one for each start
host_keys() {
  docker logs "$name-api" | grep --only-matching 'ssh-ed25519 [A-Za-z0-9+/]*' | awk '!seen[$0]++'
}
[[ $(host_keys | wc -l) -eq 1 ]]
[[ $(in_workspace git -C /workspace/repos/hello branch --show-current) == sofa/smoke-test ]]
# From the prepared copy
[[ $(in_workspace cat /workspace/repos/hello/built/out) == "token: [], key: [made-up]" ]]
[[ $(in_workspace stat -c %a /workspace/repos/hello/built/mod) == 555 ]]
[[ $(in_workspace git -C /workspace/repos/hello status --porcelain) == "?? built/" ]]
[[ $(in_workspace ls -A /workspace | grep '^\.sofa' | xargs) == .sofa-initialized ]]
[[ $(in_workspace tmux list-windows -t main -F '#{window_name}' | xargs) == "pi dev" ]]

eventually pane_contains dev "dev server"
pane_contains dev "token: []"
[[ $(in_workspace cat /tmp/setup) == "set up" ]]

# Pi gets the exact prompt, the instructions and whom it works for, and its extension reports through
# sofa-agent
eventually pane_contains pi "Hello from the model"
reported 'Say \"hi\"; $(touch /tmp/pwned)'
reported 'Be brief.'
reported 'You work for Ada, whose email is ada@example.com.'
eventually reported '"agentState":"done"'
# What Pi said is only in the report after it
eventually reported '"lastOutput":"Hello from the model"'

# Pi gets the next message after that prompt, as text and not as its command
for id in first second; do
  eventually reported "POST /internal/messages/$id/ack Bearer secret-token"
done
model_got_message() {
  [[ $(docker logs "$name-api" | grep '/chat/completions') == *'/quit $(touch /tmp/pwned)'* ]]
}
eventually model_got_message
if in_workspace test -e /tmp/pwned; then
  echo "A shell ran the prompt or the settings" >&2
  exit 1
fi

# The settings of the user are in files, exactly as they wrote them, and not in the environment
in_workspace node --eval '
  const {deepEqual} = require("node:assert/strict");
  const {readFileSync} = require("node:fs");
  const {shell, tmux} = JSON.parse(process.argv[1]);
  const read = name => readFileSync(`/workspace/home/.config/sofa/${name}`, "utf8");
  deepEqual([read("zshrc"), read("tmux.conf")], [shell, tmux]);' "$settings"
[[ $(in_workspace git config user.name) == 'Ada "$(touch /tmp/pwned)" `id` $(SOFA_WORKSPACE_TOKEN)' ]]
[[ $(in_workspace git config user.email) == ada@example.com ]]
tmux_option_is() {
  [[ $(in_workspace tmux show-options -gv "$1") == "$2" ]]
}
tmux_option_is @ada '$(touch /tmp/pwned) `id`'
tmux_option_is history-limit 1234
tmux_option_is mouse on
tmux_option_is remain-on-exit on

# The commands, Pi and the tabs have the variables of the project exactly, and sofa-agent does not
has_key() {
  in_workspace node --eval '
    const {equal} = require("node:assert/strict");
    equal(require("node:fs").readFileSync(process.argv[2], "utf8"), `${JSON.parse(process.argv[1])}\n`);' \
    "$tricky_json" "$1"
}
has_key /tmp/setup-key
type_in_tab "$name" /workspace/home 'printenv API_KEY >/tmp/tab-key'
has_key /tmp/tab-key
# Prints the variables that the process with this ID started with, or fails
environment_of() {
  in_workspace cat "/proc/$1/environ" | tr '\0' '\n'
}
environment=$(environment_of "$(in_workspace tmux display-message -p -t main:pi '#{pane_pid}')")
[[ $environment == *SOFA_PRIMARY_TAB=1* && $environment == *API_KEY=* ]]
[[ $environment != *SOFA_WORKSPACE_TOKEN* ]]
# Not in a shell of the container, whose own command line would match
environment=$(environment_of "$(in_workspace pgrep --full sofa-agent.js)")
[[ $environment == *SOFA_WORKSPACE_TOKEN=secret-token* && $environment != *API_KEY=* ]]

# A new tab has the shell of the user and the dev tools that exist, also in a repo whose mise.toml
# nobody trusts, which runs nothing
dev_tools_are() {
  [[ $(in_workspace sed -n 's/^"*\([a-z:]*\)"* = .*/\1/p' \
    /workspace/home/.config/mise/conf.d/10-sofa.toml | xargs) == "$1" ]]
}
eventually dev_tools_are 'fzf npm:semver'
in_workspace grep --quiet sofa-unknown-tool /workspace/home/.local/state/sofa/dev-tools.log
in_workspace mkdir /tmp/stranger
in_workspace bash -c 'printf "%s\n" "$1" >/tmp/stranger/mise.toml' bash '
[env]
STRANGER = "{{ exec(command=\"touch /tmp/pwned\") }}"
[hooks]
enter = "touch /tmp/pwned"
[tools]
gh = "2.0.0"'
output=$(type_in_tab "$name" /tmp/stranger \
  'echo "$ADA:$GRACE"; fzf --version; semver 1.2.3; gh --version; whence gh; echo "[$STRANGER]"')
[[ $output == 'it works:1'*[0-9].[0-9]*'1.2.3'*'gh version '*/usr/local/bin/gh*'[]' ]]
if in_workspace test -e /tmp/pwned; then
  echo "A tab ran the mise.toml of a stranger" >&2
  exit 1
fi
if in_workspace bash -lc 'command -v fzf'; then
  echo "The commands of Pi must not have the dev tools" >&2
  exit 1
fi

# Pi has the packages of the image, next to the settings of the user and the default ones. All of them
# load: each has a command or a skill, and Pi says which extensions fail
in_workspace node --eval '
  const {deepEqual} = require("node:assert/strict");
  const {packages} = require("/opt/pi/packages.json");
  const settings = require("/workspace/home/.pi/agent/settings.json");
  const {defaultThinkingLevel, defaultProvider, defaultModel} = settings;
  deepEqual([defaultThinkingLevel, defaultProvider, defaultModel], ["high", "fake", "fake"]);
  deepEqual(settings.packages, [...packages, "/opt/sofa/pi-bridge/index.js"]);'
[[ $(in_workspace pi --version) == $(in_workspace node --print 'require("/opt/pi/pi.json").piVersion') ]]
in_workspace bash -c '
  coproc pi { exec pi --mode rpc --no-session 2>/tmp/pi-errors; }
  echo "{\"type\": \"get_commands\"}" >&"${pi[1]}"
  while read -r -t 60 line <&"${pi[0]}"; do
    if [[ $line == *"\"command\":\"get_commands\""* ]]; then
      echo "$line" >/tmp/pi-commands
      break
    fi
  done
  kill "$pi_PID"
  cat /tmp/pi-errors
  ! grep --ignore-case "extension" /tmp/pi-errors'
in_workspace node --eval '
  const {deepEqual} = require("node:assert/strict");
  const {packages} = require("/opt/pi/packages.json");
  const {data} = JSON.parse(require("node:fs").readFileSync("/tmp/pi-commands", "utf8"));
  // Of a skill that an extension finds, such as those of MCP servers, Pi only tells the folder of that
  const isLoaded = name => data.commands.some(({sourceInfo: {source, baseDir = ""}}) =>
    source === name || baseDir.startsWith(`${name}/`));
  deepEqual(packages.filter(name => !isLoaded(name)), []);'

# Pi has the tools of the project's Metorial, through sofa-agent, which keeps the token
mcp_config() {
  in_workspace cat /workspace/home/.pi/agent/mcp.json
}
[[ $(mcp_config) =~ \"url\":\ \"http://127\.0\.0\.1:[0-9]+/mcp\" && $(mcp_config) != *secret-token* ]]
mcp_servers=$(in_workspace bash -c 'cd && pi mcp list')
[[ $mcp_servers == *sofa* && $mcp_servers == *smoke_tool* ]]
reported 'POST /internal/mcp Bearer secret-token {"'
# Pi lists the skill of the same server and can read it. The skill asks for a subagent, which lists it too
eventually model_got_skill 'Say \"hi\"'
in_workspace pi --print --no-session /skill:sofa-smoke-skill >/dev/null
reported 'Ask a subagent.'
# With its quotes, as Pi's next request has the same text escaped, in the call of the tool
model_got_skill '"Help the skill"'

# Pi has the tokens of the subscriptions from before it started, and gets new ones while it runs
auth=/workspace/home/.pi/agent/auth.json
auth_has() {
  in_workspace grep --quiet "\"access\": \"access-$1\"" "$auth"
}
auth_has first
[[ $(in_workspace stat -c %a "$auth") == 600 ]]
docker exec "$name-api" node --eval 'fetch("http://localhost:8082/login")'
eventually auth_has second

# Connects like the gateway does, with a key and the host key that the pod reported
connect() {
  local key=$1
  shift
  docker run --name "$name-client" --network "$name" --user 1000:1000 --env TERM=tmux-256color \
    --env "HOST_KEY=$(host_keys | tail -n 1)" --volume "$name-client:/client:ro" "$@" \
    --entrypoint bash "$image" -c '
      echo "[$1]:2222 $HOST_KEY" >/tmp/known_hosts
      exec ssh -tt -F /dev/null -p 2222 -i "/client/$2" -o BatchMode=yes -o IdentitiesOnly=yes \
        -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/known_hosts "sofa@$1" id' \
    bash "$name" "$key"
}
attached() {
  [[ $(in_workspace tmux list-clients -t main -F '#{client_termname}') == tmux-256color ]]
}
connect gateway --detach --tty >/dev/null
eventually attached
# A tab it opens has the login shell
in_workspace tmux new-window -t main: -n shell
eventually pane_shell_is zsh
in_workspace tmux kill-window -t main:shell
docker rm --force "$name-client" >/dev/null
if output=$(connect other 2>&1) || [[ $output != *"Permission denied (publickey)"* ]]; then
  echo "Another key must be refused: $output" >&2
  exit 1
fi
docker rm "$name-client" >/dev/null
[[ $(in_workspace bash -c 'type -ap tmux') == /usr/local/bin/tmux ]]
if in_workspace bash -c 'ls /etc/ssh/ssh_host_*' 2>/dev/null; then
  echo "The image must not have host keys" >&2
  exit 1
fi

for command in curl fd gh git mise node npm pi psql python3 rg ssh tmux zsh; do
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

if in_workspace grep --recursive --quiet --no-messages ghs_fake /workspace /tmp; then
  echo "A token is on the disk" >&2
  exit 1
fi

in_workspace touch /workspace/repos/hello/uncommitted
# Like Kubernetes when the workspace falls asleep: everything ends by itself, well before the limit
docker stop --time 30 "$name" >/dev/null
[[ $(docker inspect --format '{{.State.ExitCode}}' "$name") == 0 ]]
# It then starts with the new settings of the user, even if tmux cannot read them. What they took out is
# gone
docker rm "$name" >/dev/null
set_config secret-token "$(workspace_config '{
  "devTools": ["npm:semver"],
  "tmux": "set -g @ada \"unclosed",
  "agents": {"pi": {"settings": '"$pi_settings"'}}
}')"
start_workspace
is_ready() {
  docker logs "$1" 2>&1 | grep '^Workspace ready$'
}
eventually is_ready "$name"
[[ $(in_workspace ls /workspace/home/.config/sofa) == tmux.conf ]]
[[ $(in_workspace git config user.email) == sofa@k-labs.io ]]
eventually dev_tools_are npm:semver
output=$(type_in_tab "$name" /workspace/home 'echo "[$ADA]"; semver 1.2.3; command -v fzf || echo "gone, $PATH"')
[[ $output == '[]'*'1.2.3'*'gone, '* && $output != *shims* ]]
in_workspace test -e /workspace/repos/hello/uncommitted
# Pi continues its last session
eventually pane_contains pi "Hello from the model"
eventually pane_contains pi '/quit $(touch /tmp/pwned)'
new_host_key() {
  [[ $(host_keys | wc -l) -eq 2 ]]
}
eventually new_host_key

# A workspace without sofa-agent could not be seen, and one without sshd not be used: Kubernetes must
# restart it
in_workspace pkill --full sofa-agent.js
[[ $(docker wait "$name") == 1 ]]
docker start "$name" >/dev/null
eventually in_workspace pgrep --full sshd_config
in_workspace pkill --full sshd_config
[[ $(docker wait "$name") == 1 ]]

# Without the internet, a workspace on another clone of the copy has the dev tools that this one has.
# Without settings, it has Sofa's defaults, and zsh shows its prompt instead of questions
docker volume create "$name-offline" >/dev/null
run_like_pod --volume "$name-offline:/workspace" --volume "$name-copy:/prepared:ro" --entrypoint node \
  "$image" /opt/sofa/init-workspace.js --mode workspace --prepared /prepared "${init_folders[@]}"
docker network create --internal "$name-offline" >/dev/null
docker network connect "$name-offline" "$name-api"
start_offline() {
  set_config offline-token '{"name": "offline", "project": "smoke-project",
    "user": {"login": "ada@example.com", "name": "Ada"}, "repos": [],
    "setupCommand": null, "devCommand": null,
    "instructions": null, "settings": '"$1"', "environment": {}, "hasMetorial": false,
    "gatewaySshPublicKey": null}'
  docker rm --force "$name-offline" >/dev/null 2>&1 || true
  docker run --detach --name "$name-offline" --network "$name-offline" --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges --volume "$name-offline:/workspace" --env HOME=/workspace/home \
    --env "SOFA_API_INTERNAL_URL=http://$name-api:8082" --env SOFA_WORKSPACE_TOKEN=offline-token \
    "$image" >/dev/null
  eventually is_ready "$name-offline"
}
start_offline '{}'
docker exec "$name-offline" tmux new-window -d -t main: -n first -c /workspace/home
shows_prompt() {
  [[ $(docker exec "$name-offline" tmux capture-pane -p -t main:first | xargs) == '~ %' ]]
}
eventually shows_prompt
[[ $(docker exec "$name-offline" git config user.name) == Sofa ]]
[[ $(docker exec "$name-offline" tmux show-options -gv mouse) == on ]]
[[ $(docker exec "$name-offline" ls -A /workspace/home/.config/sofa) == '' ]]
start_offline '{"devTools": ["fzf"]}'
eventually docker exec "$name-offline" grep fzf /workspace/home/.config/mise/conf.d/10-sofa.toml
[[ $(type_in_tab "$name-offline" /workspace/home 'fzf --version') =~ ^[0-9]+\.[0-9]+ ]]
