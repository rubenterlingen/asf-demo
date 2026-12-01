#!/usr/bin/env bash
# Sets up the agent's own OS users on a runner (lib/agent-user.ts, Q200): users without sudo, which
# can't read the runner's environment, its home or RUNNER_TEMP, and so none of the runner's tokens;
# one for the run's tasks, one for a plan beside a working task (Q272), neither of which can read
# the other's folder, its MCP config and bearer among it.
#
#   agent-user.sh <user> <agent folder> <factory view> <plan user> <plan folder>
#
# - <user>, <plan user>: made when they aren't there yet, without a home or a login shell.
# - <agent folder>, <plan folder>: made empty, the runner's (0700), for what each works in
#   (lib/env.ts stepFiles), outside the runner's home and RUNNER_TEMP; each user may enter and list
#   its own alone, and gets what's in it as the runner shares it.
# - <factory view>: GITHUB_WORKSPACE, the factory's checkout, read-only, where the agents can reach
#   it: their CLI, their tool server and the factory's docs.
# Then the runner's home and RUNNER_TEMP become the runner's alone (0700). Run it again and it does
# the same. factory.yml runs it; ci.yml runs it and probes what each user can reach.
set -euo pipefail

user=$1
agent=$2
view=$3
plan_user=$4
plan=$5

for name in "$user" "$plan_user"; do
  id -u "$name" > /dev/null 2>&1 || sudo useradd --no-create-home --shell /usr/sbin/nologin "$name"
done
command -v setfacl > /dev/null || sudo apt-get install -y -qq acl

if mountpoint -q "$view"; then sudo umount "$view"; fi
sudo rm -rf "$agent" "$plan"
sudo mkdir -p "$agent" "$plan" "$view"
for folder in "$agent" "$plan"; do
  sudo chown "$(id -un):$(id -gn)" "$folder"
  chmod 0700 "$folder"
done
setfacl -m "u:$user:rx" "$agent"
setfacl -m "u:$plan_user:rx" "$plan"

sudo mount --bind "$GITHUB_WORKSPACE" "$view"
sudo mount -o remount,bind,ro "$view"

chmod 0700 "$HOME" "$RUNNER_TEMP"
