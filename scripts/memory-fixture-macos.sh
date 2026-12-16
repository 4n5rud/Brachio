#!/bin/sh
# Builds a throwaway HOME for the macOS memory runs: one git project with TASKS open tasks and a
# stand-in for the agent CLI, so the app reaches the task states without its window being used.
# docs/memory-benchmark.md describes the procedure.
#
# Usage: scripts/memory-fixture-macos.sh FIXTURE_DIR TASKS IDENTIFIER
#
# FIXTURE_DIR is deleted and recreated. IDENTIFIER is the bundle identifier of the measured build;
# the app keeps its database under "$FIXTURE_DIR/home/Library/Application Support/IDENTIFIER".
# Start the app with HOME="$FIXTURE_DIR/home".
set -eu

if [ $# -ne 3 ]; then
  echo "usage: $0 FIXTURE_DIR TASKS IDENTIFIER" >&2
  exit 2
fi
fixture=$1
tasks=$2
identifier=$3
migrations="$(cd "$(dirname "$0")/.." && pwd)/crates/brachio-store/migrations"

rm -rf "$fixture"
mkdir -p "$fixture"
fixture=$(cd "$fixture" && pwd -P)
home="$fixture/home"
project="$fixture/project"
data="$home/Library/Application Support/$identifier"
mkdir -p "$home/.local/bin" "$project" "$fixture/worktrees" "$data"

# The app finds `claude` in ~/.local/bin of this HOME. The stand-in answers --version, prints one
# line and then waits on its terminal, consuming whatever is typed, until it is stopped.
# shellcheck disable=SC2016
printf '%s\n' '#!/bin/sh' \
  'if [ "${1:-}" = "--version" ]; then echo "0.0.0 (memory benchmark stand-in)"; exit 0; fi' \
  'echo "memory benchmark stand-in for an agent"' \
  'exec cat >/dev/null' >"$home/.local/bin/claude"
chmod +x "$home/.local/bin/claude"

git -C "$project" init -q -b main
printf 'fixture\n' >"$project/README.md"
git -C "$project" add README.md
git -C "$project" -c user.name=fixture -c user.email=fixture@example.invalid commit -q -m init

# The same migrations the app runs, so the app opens the database without changing it.
db="$data/brachio.db"
count=0
for file in "$migrations"/*.sql; do
  sqlite3 "$db" <"$file"
  count=$((count + 1))
done
sqlite3 "$db" "PRAGMA user_version = $count;"

now=$(($(date +%s) * 1000))
repo_id=$(uuidgen | tr '[:upper:]' '[:lower:]')
sqlite3 "$db" "INSERT INTO repos (id, name, path, default_branch, added_at_ms, is_git)
  VALUES ('$repo_id', 'project', '$project', 'main', $now, 1);"

i=1
while [ "$i" -le "$tasks" ]; do
  branch="task-$i"
  worktree="$fixture/worktrees/$branch"
  git -C "$project" worktree add -q -b "$branch" "$worktree" main
  sqlite3 "$db" "INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, agent_kind,
      state, created_at_ms)
    VALUES ('$(uuidgen | tr '[:upper:]' '[:lower:]')', '$repo_id', 'Task $i', '', '$branch', '$worktree',
      'claude_code', 'active', $((now + i)));"
  i=$((i + 1))
done
echo "$tasks tasks in $db"
