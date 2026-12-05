#!/bin/sh
# GitHub Access Broker's git hook. `setup-hooks` installs a copy under every hook name.
# It adds the Agent trailer on commit-msg, then runs the hook git would have run without it.
helper='@HELPER@'
scope='@SCOPE@' # global, or local for `setup-hooks --local`
hook=$(basename "$0")

if [ "$hook" = commit-msg ]; then
  node "$helper" trailer "$1" || echo "github-access-broker: could not add the Agent trailer" >&2
fi

global_config() {
  git config --global --includes --path --get "$1" 2>/dev/null
}

# Nothing when there is no repository yet: `git init` already runs reference-transaction.
default_hooks() {
  common=$(git rev-parse --git-common-dir 2>/dev/null) && echo "$common/hooks"
}

if [ "$scope" = local ]; then
  # What git would have run without the local install: the repository's earlier core.hooksPath,
  # else the global one, else .git/hooks.
  own=$(git config --local --includes --path --get github-access-broker.localPreviousHooksPath) || {
    own=$(global_config core.hooksPath) || own=$(default_hooks)
    # The broker's global hooks would send us back here, so go to what they would run.
    if grep -q "GitHub Access Broker's" "$own/commit-msg" 2>/dev/null; then
      own=$(global_config github-access-broker.previousHooksPath) || own=$(default_hooks)
    fi
  }
else
  # The repository's own hooks directory, in git's order: its core.hooksPath (husky sets one), then
  # the global one that setup-hooks replaced, then .git/hooks.
  own=$(git config --worktree --includes --path --get core.hooksPath 2>/dev/null) ||
    own=$(git config --local --includes --path --get core.hooksPath 2>/dev/null) ||
    own=$(global_config github-access-broker.previousHooksPath) ||
    own=$(default_hooks)
fi

[ -n "$own" ] || exit 0
target=$own/$hook
[ -f "$target" ] && [ -x "$target" ] || exit 0
# Never run ourselves again.
[ "$target" -ef "$0" ] && exit 0
exec "$target" "$@"
