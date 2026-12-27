#!/usr/bin/env bash
# Runs the API's image like klabs does, with a read-only filesystem and an unprivileged user: migrates
# the database of compose.yaml, starts the API, and checks it with the compiled CLI.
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
)
export SOFA_API_URL=http://localhost:8081
XDG_CACHE_HOME=$(mktemp -d)
export XDG_CACHE_HOME
trap 'rm -rf "$XDG_CACHE_HOME"' EXIT

docker run --rm "${options[@]}" "$image" prisma db migrate --no-advance-ref

docker run --detach --name "$container" "${options[@]}" "$image" >/dev/null
trap 'docker logs "$container"; docker rm --force "$container" >/dev/null; rm -rf "$XDG_CACHE_HOME"' EXIT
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
    access: branches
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

# Without a cluster, the workspace cannot start, but is stored and removed
"$sofa" new "$project" Say hi --name "$project-hi" | grep --quiet "sofa/$project-hi (app)$"
"$sofa" ls | grep "^$project-hi "
"$sofa" ls --tsv | grep --quiet "^$project-hi	$project	task	"

# The desk, which is created once
"$sofa" desk "$project" --no-attach | grep --quiet "^Branch:   main (app)$"
desk=$("$sofa" desk "$project" --no-attach | awk '/^Desk /{print $2}')
[[ $desk == "$project-desk" ]]
"$sofa" ls --live --tsv | grep --quiet "^$desk	$project	desk	"
[[ $("$sofa" urls "$desk") == "Workspace $desk has no previews." ]]
"$sofa" rm "$desk"

# A schedule, and a job of it
"$sofa" schedules new "$project" morning --cron "0 9 * * 1-5" --tz Europe/Paris --prompt "Look"
"$sofa" schedules pause "$project/morning"
"$sofa" schedules --project "$project" | grep "^$project  morning  0 9 \* \* 1-5  Europe/Paris  0  *yes "
job=$("$sofa" schedules run "$project/morning" | awk '/^Created workspace /{print $3}')
[[ $job =~ ^morning-[0-9a-f]{8}$ ]]
"$sofa" ls --live --tsv | grep --quiet "^$job	$project	job	"
"$sofa" rm "$job"
"$sofa" schedules resume "$project/morning"
"$sofa" schedules rm "$project/morning"
[[ $("$sofa" schedules --project "$project") == "No schedules." ]]

# An event rule, and the events of a script
rule=$("$sofa" rules new "$project" --source custom --event backup.failed --label nas --prompt "Look" |
  awk '/^Created rule /{print $3}')
"$sofa" rules --project "$project" | grep "^$rule  $project  custom  backup.failed  nas  *0  *no$"
event=("$sofa" event custom backup.failed --title "The backup failed" --project "$project")
triage=$("${event[@]}" --label NAS --id "$project" --link "$project" | awk '/^Queued triage /{print $3}')
[[ $triage =~ ^triage-nas-[0-9a-f]{8}$ ]]
[[ $("${event[@]}" --label NAS --id "$project") == "Ignored (deduped)" ]]
"$sofa" ls --live --tsv | grep --quiet "^$triage	$project	triage	"
"$sofa" rm "$triage"
[[ $("$sofa" proposals --project "$project") == "No proposals." ]]
if "$sofa" approve "$project-hi" || "$sofa" dismiss "$project-hi"; then
  echo "Only a proposed workspace can be approved or dismissed" >&2
  exit 1
fi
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
