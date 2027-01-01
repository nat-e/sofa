#!/usr/bin/env bash
# Runs the API's image like klabs does, with a read-only filesystem and an unprivileged user: migrates
# the database of compose.yaml, starts the API, and checks it with the compiled CLI, through a proxy that
# says who the user is, like Tailscale Serve.
# Usage: scripts/smoke-test.sh <image>
set -euo pipefail

image=$1
sofa="$(dirname "$0")/../apps/cli/dist/sofa"
container="sofa-smoke-test-$$"
webhook_secret=smoke-test-secret
options=(
  --network host --read-only --tmpfs /tmp --user 1000:1000
  --env PGHOST=localhost --env PGPORT=5454 --env PGDATABASE=sofa
  --env PGUSER=postgres --env PGPASSWORD=postgres --env SOFA_PREVIEW_DOMAIN=preview.example
  --env SOFA_WEBHOOK_HOST=sofa.preview.example --env SOFA_METORIAL_WEBHOOK_SECRET="$webhook_secret"
  --env SOFA_TOKEN_ENCRYPTION_KEY="$(printf 'ab%.0s' {1..32})"
  --env SOFA_PRIVATE_URL=http://localhost:8083
)
api_url=http://localhost:8081
export SOFA_API_URL=http://localhost:8083
XDG_CACHE_HOME=$(mktemp -d)
export XDG_CACHE_HOME
trap 'rm -rf "$XDG_CACHE_HOME"' EXIT

node --eval '
  const {createServer, request} = require("node:http");
  const user = {"tailscale-user-login": "ada@example.com", "tailscale-user-name": "Ada"};
  createServer((incoming, outgoing) => {
    const {method, url, headers} = incoming;
    const options = {method, headers: {...headers, ...user}};
    const forwarded = request(process.argv[1] + url, options, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    forwarded.on("error", () => outgoing.destroy());
    incoming.pipe(forwarded);
  }).listen(8083, "localhost");' "$api_url" &
proxy=$!
trap 'kill "$proxy"; rm -rf "$XDG_CACHE_HOME"' EXIT

docker run --rm "${options[@]}" "$image" prisma db migrate --no-advance-ref

docker run --detach --name "$container" "${options[@]}" "$image" >/dev/null
trap 'docker logs "$container"; docker rm --force "$container" >/dev/null; kill "$proxy"; rm -rf "$XDG_CACHE_HOME"' EXIT
curl --fail --silent --show-error --retry 20 --retry-delay 1 --retry-all-errors "$SOFA_API_URL/readyz"
echo

"$sofa" status
"$sofa" status --live --json | grep --quiet '"database": "ok"'
"$sofa" status | grep "^Cached: "

"$sofa" providers | grep '^google  *not_configured '
if "$sofa" logout google; then
  echo "The CLI must fail to delete a login that does not exist" >&2
  exit 1
fi

# The pages where users sign in, which need a user, and a GitHub App that is not there
[[ $(curl --silent "$SOFA_API_URL/login/github") == *"Sofa has no GitHub App"* ]]
[[ $(curl --silent "$SOFA_API_URL/login/metorial/none") == *"There is no such project with Metorial"* ]]
[[ $(curl --silent "$api_url/login/github") == *"Tailscale did not say who you are"* ]]
SOFA_API_URL=$api_url "$sofa" providers | grep --quiet '^google '

project="smoke-test-$$"
yaml="name: $project
resources:
  requests:
    cpu: 250m
    memory: 3Gi
  limits:
    memory: 8Gi
  storage: 25Gi
repos:
  - name: app
    url: https://github.com/nat-e/app.git
    defaultBranch: main
    access: write
previews:
  - name: web
    port: 5173"
"$sofa" project new --file - <<<"$yaml"
"$sofa" projects | grep "^$project "
diff <(echo "$yaml") <("$sofa" project export "$project")
"$sofa" project export "$project" | sed 's/8Gi/4Gi/' | "$sofa" project edit "$project" --file -
"$sofa" project export "$project" | grep --quiet '^    memory: 4Gi$'
if "$sofa" project new --file - <<<"$yaml"; then
  echo "The CLI must fail when the project already exists" >&2
  exit 1
fi

# The secrets of the project, whose values nothing shows
printf 'made-up\nvalue\n' | "$sofa" secrets set "$project" API_KEY
"$sofa" secrets set "$project" OTHER <<<made-up
"$sofa" secrets ls "$project" | grep "^API_KEY  "
"$sofa" secrets rm "$project" OTHER
[[ $("$sofa" secrets ls "$project" --json) != *OTHER* ]]
if output=$("$sofa" secrets rm "$project" OTHER 2>&1) || [[ $output != *"has no secret OTHER" ]]; then
  echo "A missing secret must not be deleted: $output" >&2
  exit 1
fi
if output=$("$sofa" secrets set "$project" API_KEY made-up 2>&1) || [[ $output == *made-up* ]]; then
  echo "A value must not be an argument: $output" >&2
  exit 1
fi

# Without a cluster, the workspace cannot start, but is stored and removed
"$sofa" new "$project" Say hi --name "$project-hi" | grep --quiet "sofa/$project-hi (app)$"
"$sofa" ls | grep "^$project-hi "
[[ $("$sofa" ls --live --tsv | cut -f 1-2,6) == "$project-hi	$project	sofa/$project-hi" ]]

# Without the headers of Tailscale, nobody can own a workspace, a schedule or an event rule
as_nobody() {
  if output=$(SOFA_API_URL=$api_url "$sofa" "$@" 2>&1) ||
    [[ $output != *"Tailscale did not say who you are"* ]]; then
    echo "Nobody must not own anything: $output" >&2
    exit 1
  fi
}
as_nobody new "$project"
as_nobody schedules new "$project" nightly --cron "0 3 * * *" --prompt "Look"
as_nobody rules new "$project" --source custom --event a --prompt "Look"
SOFA_API_URL=$api_url "$sofa" ls --live | grep --quiet "^$project-hi "

# A schedule, and a workspace that it starts
"$sofa" schedules new "$project" morning --cron "0 9 * * 1-5" --tz Europe/Paris --prompt "Look"
"$sofa" schedules pause "$project/morning"
"$sofa" schedules --project "$project" | grep "^$project  morning  0 9 \* \* 1-5  Europe/Paris  yes "
started=$("$sofa" schedules run "$project/morning" | awk '/^Created workspace /{print $3}')
[[ $started =~ ^morning-[0-9a-f]{8}$ ]]
"$sofa" ls --live --tsv | grep --quiet "^$started	$project	"
"$sofa" rm "$started"
"$sofa" schedules resume "$project/morning"
"$sofa" schedules rm "$project/morning"
[[ $("$sofa" schedules --project "$project") == "No schedules." ]]

# An event rule, and the events of a script, which needs no user
rule=$("$sofa" rules new "$project" --source custom --event backup.failed --label nas --prompt "Look" |
  awk '/^Created rule /{print $3}')
"$sofa" rules --project "$project" | grep "^$rule  $project  custom  backup.failed  nas  *no$"
event=("$sofa" event custom backup.failed --title "The backup failed" --project "$project")
started=$(SOFA_API_URL=$api_url "${event[@]}" --label NAS --id "$project" --link "$project" |
  awk '/^Started workspace /{print $3}')
[[ $started =~ ^nas-[0-9a-f]{8}$ ]]
[[ $("${event[@]}" --label NAS --id "$project") == "Ignored (deduped)" ]]
[[ $("${event[@]}" --label NAS --link "$project") == "Messaged workspace $started" ]]
"$sofa" ls --live --tsv | grep --quiet "^$started	$project	"
"$sofa" rm "$started"
"$sofa" rules pause "$rule"
[[ $("${event[@]}" --label NAS) == "No open workspace or rule matches" ]]
"$sofa" rules rm "$rule"
"$sofa" new "$project" --name "$project-pr" --link "https://github.com/nat-e/app/pull/$$" |
  grep "^Link:     nat-e/app#$$ (github)$"
[[ $("$sofa" event github pull_request.comment --title Hi --link "nat-e/app#$$") == \
  "Messaged workspace $project-pr" ]]
"$sofa" rm "$project-pr"

# The pause of a project
"$sofa" pause "$project"
"$sofa" projects | grep --quiet "^$project .* yes "
if "$sofa" new "$project"; then
  echo "No workspace must be created while its project is paused" >&2
  exit 1
fi
"$sofa" resume "$project"

# The public listener knows the preview's address, but its workspace does not run
url=$("$sofa" urls "$project-hi" | awk '/^web /{print $3}')
[[ $url =~ ^https://web-[0-9a-f]{32}\.preview\.example$ ]]
status() {
  curl --silent --output /dev/null --write-out '%{http_code}' --header "Host: $1" http://localhost:8080
}
[[ $(status "${url#https://}") == 503 ]]
[[ $(status preview.example) == 404 ]]

# Webhooks have a host of their own under the domain of previews, and need a signature
webhook() {
  curl --silent --output /dev/null --write-out '%{http_code}' --header "Host: $1" "${@:2}" \
    --data '{"type":"ping"}' http://localhost:8080/webhooks/metorial
}
time=$(date +%s)
signature=$(printf '%s.{"type":"ping"}' "$time" | openssl dgst -sha256 -hmac "$webhook_secret" -r | cut -d ' ' -f 1)
[[ $(webhook sofa.preview.example --header "metorial-signature: t=$time,v1=$signature") == 200 ]]
[[ $(webhook sofa.preview.example) == 401 ]]
[[ $(webhook preview.example --header "metorial-signature: t=$time,v1=$signature") == 404 ]]

# A project, which is only deleted once its workspaces are removed
if output=$("$sofa" project rm "$project" 2>&1) || [[ $output != *"Remove them first: $project-hi" ]]; then
  echo "A project with workspaces must not be deleted: $output" >&2
  exit 1
fi
"$sofa" rm "$project-hi"
[[ -z $("$sofa" ls --tsv) ]]
[[ -z $("$sofa" ls --tsv --live) ]]
"$sofa" ls --all | grep --quiet "^$project-hi .* archived "
"$sofa" project rm "$project"
projects=$("$sofa" projects)
[[ $projects != *"$project"* ]]
workspaces=$("$sofa" ls --all)
[[ $workspaces != *"$project-hi"* ]]

if [[ $(docker logs "$container" 2>&1) == *made-up* ]]; then
  echo "The API logged the value of a secret" >&2
  exit 1
fi

docker stop "$container" >/dev/null
if [[ $(docker inspect --format '{{.State.ExitCode}}' "$container") != 0 ]]; then
  echo "The API did not shut down cleanly" >&2
  exit 1
fi
if "$sofa" status --live; then
  echo "The CLI must fail when the API is unreachable" >&2
  exit 1
fi
"$sofa" status | grep "^Cached: "
