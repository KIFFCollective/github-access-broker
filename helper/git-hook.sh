#!/bin/sh
# GitHub Access Broker's global git hook. `setup-hooks` installs a copy under every hook name.
# It adds the Agent trailer on commit-msg, then runs the hook git would have run without it.
helper='@HELPER@'
hook=$(basename "$0")

if [ "$hook" = commit-msg ]; then
  node "$helper" trailer "$1" || echo "github-access-broker: could not add the Agent trailer" >&2
fi

# The repository's own hooks directory, in git's order: its core.hooksPath (husky sets one), then
# the global one that setup-hooks replaced, then .git/hooks.
own=$(git config --worktree --includes --path --get core.hooksPath 2>/dev/null) ||
  own=$(git config --local --includes --path --get core.hooksPath 2>/dev/null) ||
  own=$(git config --global --includes --path --get github-access-broker.previousHooksPath) ||
  own=$(git rev-parse --git-common-dir)/hooks

target=$own/$hook
[ -f "$target" ] && [ -x "$target" ] || exit 0
# Never run ourselves again.
[ "$target" -ef "$0" ] && exit 0
exec "$target" "$@"
