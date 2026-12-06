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

target=
if [ -n "$own" ] && [ -f "$own/$hook" ] && [ -x "$own/$hook" ] && ! [ "$own/$hook" -ef "$0" ]; then
  target=$own/$hook # Never run ourselves again.
fi

# git-lfs puts its hooks in core.hooksPath, which is this folder, so they are never installed and
# a push would leave the LFS objects behind. Run them here when the repository uses LFS.
uses_lfs() {
  case $hook in pre-push | post-checkout | post-commit | post-merge) ;; *) return 1 ;; esac
  # A hook written by `git lfs install` before ours already calls it.
  [ -n "$target" ] && grep -qs 'git[ -]lfs' "$target" && return 1
  common=$(git rev-parse --git-common-dir 2>/dev/null) || return 1
  [ -d "$common/lfs" ] && return 0
  top=$(git rev-parse --show-toplevel 2>/dev/null) && grep -qs 'filter=lfs' "$top/.gitattributes"
}

uses_lfs || {
  [ -z "$target" ] || exec "$target" "$@"
  exit 0
}

# pre-push reads the refs being pushed on stdin, and both hooks need them.
input=
[ "$hook" != pre-push ] || input=$(cat)
feed() {
  [ -z "$input" ] || printf '%s\n' "$input"
}

if [ -n "$target" ]; then
  feed | "$target" "$@" || exit $?
fi
if command -v git-lfs >/dev/null 2>&1; then
  feed | git lfs "$hook" "$@" || exit $?
elif [ "$hook" = pre-push ]; then
  echo "github-access-broker: this repository uses Git LFS but git-lfs is not on PATH, so the push would leave its LFS objects behind" >&2
  exit 2
else
  echo "github-access-broker: this repository uses Git LFS but git-lfs is not on PATH" >&2
fi
exit 0
