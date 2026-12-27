#!/usr/bin/env bash
# Sets up the Mac that lends phones and builds apps: installs mise, CocoaPods, Simlock, agent-device and
# sofa-mac, and starts the last two at login. Run it on that Mac, from a checkout of this repo, as the user
# who logs in automatically. Run it again to update: this ends the phones and the build that are in use.
#
# Usage: scripts/mac/install.sh <URL of sofa-api> <URL of Simlock's gateway>
# Such as: scripts/mac/install.sh http://sofa-gateway:8081 ws://sofa-gateway:8443
#
# The first time, it asks for a join token of the gateway, unless SIMLOCK_JOIN_TOKEN has it:
#   simlock --gateway token create --role worker --label mac
set -euo pipefail

MISE_VERSION=v2026.12.18
LABEL=dev.nat-e.sofa-mac

if [[ $# != 2 || $1 != http*://* || $2 != ws*://* ]]; then
  sed -n '6,7p' "$0" | cut -c3- >&2
  exit 2
fi
api_url=$1
gateway_url=$2
repo=$(cd "$(dirname "$0")/../.." && pwd)
bin="$HOME/.local/bin"
folder="$HOME/.local/share/sofa-mac"
plist="$HOME/Library/LaunchAgents/$LABEL.plist"
log="$HOME/Library/Logs/sofa-mac.log"

fail() {
  echo "$1" >&2
  exit 1
}
[[ $(uname) == Darwin ]] || fail 'This only works on macOS'
[[ $EUID != 0 ]] || fail 'Run this as the user who logs in, not as root'
xcodebuild -version >/dev/null || fail 'Install Xcode and accept its license first'
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
[[ -x $ANDROID_HOME/platform-tools/adb ]] || fail "There is no Android SDK in $ANDROID_HOME"
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
[[ -x $JAVA_HOME/bin/java ]] || fail "There is no JDK in $JAVA_HOME"

echo '--- mise and CocoaPods'
mkdir -p "$bin" "$folder" "$(dirname "$plist")" "$(dirname "$log")"
if [[ ! -x $bin/mise ]] || [[ $("$bin/mise" version) != "${MISE_VERSION#v}"* ]]; then
  curl --fail --silent --show-error --location https://mise.run |
    MISE_VERSION=$MISE_VERSION MISE_INSTALL_PATH="$bin/mise" sh
fi
if ! command -v pod >/dev/null; then
  command -v brew >/dev/null || fail 'Install Homebrew first, which CocoaPods needs: https://brew.sh'
  brew install cocoapods
fi
pod_bin=$(dirname "$(command -v pod)")

echo '--- Node and Bun'
cd "$repo"
# There is no pnpm for Intel Macs outside of npm
export MISE_DISABLE_TOOLS=pnpm
"$bin/mise" trust --quiet
"$bin/mise" install --locked node bun
node_bin=$(dirname "$("$bin/mise" which node)")
bun_bin=$(dirname "$("$bin/mise" which bun)")
export PATH="$node_bin:$bun_bin:$bin:$pod_bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:/usr/bin:/bin:/usr/sbin:/sbin"

echo '--- Simlock and agent-device'
version_of() {
  node -p 'require(process.argv[1])[process.argv[2]]' "$repo/images/simlock/versions.json" "$1"
}
npm install --global --ignore-scripts \
  "simlock@$(version_of simlock)" "agent-device@$(version_of agent-device)"
simlock --local config set update.check false
simlock --local config set capabilities '{"agent-device":{"enabled":true},"tunnel":{"enabled":true}}'
# Only `simlock device add` registers a phone, or the apps of any phone that charges here could be deleted
simlock --local config set devices.autoEnroll false
simlock --local config set android.networkDevices false
# Simlock forgets a phone after this many failed cleanups. These take about 8 hours, but the default only
# 3.5 minutes, which is too short for the alert of Sofa
simlock --local config set warmPool.quarantine.maxRetries 100
# Real phones do not count
simlock --local config set capacity \
  '{"strategy":"fixed","config":{"maxRunning":2,"ios":{"maxRunning":1},"android":{"maxRunning":1}}}'
has_token() {
  node -e 'process.exit(require(process.argv[1]).gateway?.token ? 0 : 1)' "$HOME/.simlock/config.json"
}
if [[ -z ${SIMLOCK_JOIN_TOKEN:-} ]] && has_token; then
  simlock --local config set gateway.url "$gateway_url"
else
  if [[ -z ${SIMLOCK_JOIN_TOKEN:-} ]]; then
    read -rsp 'Join token of the gateway: ' SIMLOCK_JOIN_TOKEN
    echo
  fi
  simlock --local config set gateway "$(
    node -p 'JSON.stringify({url: process.argv[1], token: process.argv[2], label: "mac"})' \
      "$gateway_url" "$SIMLOCK_JOIN_TOKEN"
  )" >/dev/null
fi
# Its LaunchAgent keeps the PATH and the variables of the SDKs from here
simlock daemon install

echo '--- sofa-mac'
npx --yes "$(node -p 'require("./package.json").packageManager')" \
  install --frozen-lockfile --filter '@sofa/mac...'
(cd apps/mac && node --run build)
# In one step, as the old one may run
cp apps/mac/dist/sofa-mac "$bin/sofa-mac.new"
mv "$bin/sofa-mac.new" "$bin/sofa-mac"

# Projects bring the versions of their tools, so these must not depend on this repo's
build_path="$HOME/.local/share/mise/shims:$bin:$pod_bin:$ANDROID_HOME/platform-tools:/usr/bin:/bin:/usr/sbin:/sbin"
plutil -create xml1 "$plist.new"
insert() {
  plutil -insert "$1" "-$2" "$3" "$plist.new"
}
insert Label string "$LABEL"
insert ProgramArguments json "$(node -p 'JSON.stringify([process.argv[1]])' "$bin/sofa-mac")"
insert RunAtLoad bool true
insert KeepAlive bool true
# macOS slows other ones down. sofa-mac itself runs its builds at a low priority
insert ProcessType string Interactive
insert StandardOutPath string "$log"
insert StandardErrorPath string "$log"
insert EnvironmentVariables json '{}'
insert EnvironmentVariables.SOFA_API_URL string "$api_url"
insert EnvironmentVariables.SOFA_MAC_FOLDER string "$folder"
insert EnvironmentVariables.PATH string "$build_path"
insert EnvironmentVariables.ANDROID_HOME string "$ANDROID_HOME"
insert EnvironmentVariables.JAVA_HOME string "$JAVA_HOME"
# CocoaPods needs UTF-8
insert EnvironmentVariables.LANG string en_US.UTF-8
# Lets builds install the tools of their project without a question
insert EnvironmentVariables.MISE_YES string 1
insert EnvironmentVariables.MISE_TRUSTED_CONFIG_PATHS string "$folder"
mv "$plist.new" "$plist"

domain="gui/$UID"
launchctl bootout "$domain/$LABEL" 2>/dev/null || true
# The old one can need a few seconds to end its build
for ((attempt = 1; ; attempt++)); do
  if launchctl bootstrap "$domain" "$plist" 2>/dev/null; then
    break
  fi
  [[ $attempt -lt 30 ]] || fail "Could not start $LABEL"
  sleep 1
done

echo '--- Done'
simlock doctor || true
echo "The log of sofa-mac is $log, and that of Simlock is in: simlock daemon logs"
if ! defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser >/dev/null 2>&1; then
  echo 'Turn on automatic login, or neither starts after a restart: System Settings > Users & Groups'
fi
if [[ $(pmset -g custom | awk '$1 == "sleep" {print $2}' | tail -1) != 0 ]]; then
  echo 'Keep this Mac awake: sudo pmset -c sleep 0'
fi
