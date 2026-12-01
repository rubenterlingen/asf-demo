#!/usr/bin/env bash
# Sets up the agent's own OS user on a runner (lib/agent-user.ts, Q200): a user without sudo, which
# can't read the runner's environment, its home or RUNNER_TEMP, and so none of the runner's tokens.
#
#   agent-user.sh <user> <agent folder> <factory view>
#
# - <user>: made when it isn't there yet, without a home or a login shell.
# - <agent folder>: made empty, the runner's, for what the agent works in (lib/env.ts stepFiles):
#   outside the runner's home and RUNNER_TEMP.
# - <factory view>: GITHUB_WORKSPACE, the factory's checkout, read-only, where the agent can reach
#   it: its CLI, its tool server and the factory's docs.
# Then the runner's home and RUNNER_TEMP become the runner's alone (0700). Run it again and it does
# the same. factory.yml runs it; ci.yml runs it and probes what the agent's user can reach.
set -euo pipefail

user=$1
agent=$2
view=$3

id -u "$user" > /dev/null 2>&1 || sudo useradd --no-create-home --shell /usr/sbin/nologin "$user"
command -v setfacl > /dev/null || sudo apt-get install -y -qq acl

if mountpoint -q "$view"; then sudo umount "$view"; fi
sudo rm -rf "$agent"
sudo mkdir -p "$agent" "$view"
sudo chown "$(id -un):$(id -gn)" "$agent"
chmod 0755 "$agent"

sudo mount --bind "$GITHUB_WORKSPACE" "$view"
sudo mount -o remount,bind,ro "$view"

chmod 0700 "$HOME" "$RUNNER_TEMP"
