#!/usr/bin/env bash
# Shared by the service deployer and npm deploy/rollback. No service operations.
set -euo pipefail

carry_checkout() { # carry_checkout <dir> <to sha>: check out <to>; git never touches runtime data whose tracking changes
  # GAU-211: data/bedrock/telemetry.jsonl was tracked and is now ignored, and the running backend
  # appends to it by path (fs.appendFile). Across that commit a plain checkout refuses (changed
  # file) or deletes it (unchanged), and going back silently replaces live's copy with the committed
  # one (git overwrites ignored files). Moving it aside loses what is appended meanwhile, so the
  # file never moves: for each data/ or ml/models/ path that only one side tracks, the index is set
  # to what <to> has (git then keeps the working file as it is, same inode), and a path leaving the
  # tree is excluded for this one command (else git refuses over an "untracked" file).
  # Safety net: a hard link beside the file. If git removes the file all the same, the link goes
  # back in its place. Nothing here deletes data: in doubt both copies stay and a person decides.
  local dir=$1 to=$2 p f mode blob excl rc=0 _
  dir=$(cd "$dir" && pwd -P) || return 1
  to=$(git -C "$dir" rev-parse --verify "$to^{commit}") || return 1
  git -C "$dir" diff --cached --quiet || { echo "Staged changes: refusing protected checkout" >&2; return 1; }
  local -a paths=()
  while IFS= read -r p; do
    f="$dir/$p"
    if [ -e "$f.gauss-keep" ] && [ ! -e "$f" ]; then mv "$f.gauss-keep" "$f" || return 1; fi # an earlier run stopped before putting it back
    local parent="$f"
    while [ "$parent" != "$dir" ]; do
      [ ! -L "$parent" ] || { echo "Unsafe runtime symlink: $parent" >&2; return 1; }
      parent=$(dirname "$parent")
    done
    # A directory/symlink replacement could discard a live subtree or redirect writes.
    mode=$(git -C "$dir" ls-tree "$to" -- "$p" | cut -d' ' -f1)
    case "$mode" in ""|100644|100755) ;; *) echo "Unsafe runtime transition: $p ($mode)" >&2; return 1 ;; esac
    [ ! -d "$f" ] || { echo "Unsafe runtime directory transition: $p" >&2; return 1; }
    [ -f "$f" ] || continue
    if [ ! -e "$f.gauss-keep" ]; then ln "$f" "$f.gauss-keep" || return 1
    elif ! [ "$f" -ef "$f.gauss-keep" ]; then
      echo "$f.gauss-keep is live data left by an earlier checkout and differs from $p: keep the right one by hand (move it to $p), then retry." >&2; return 1
    fi
    paths+=("$p")
  done < <(git -C "$dir" diff --name-only --no-renames --diff-filter=ADT HEAD "$to" -- data ml/models)
  excl=$(mktemp "${TMPDIR:-/tmp}/gauss-carry.XXXXXX") || return 1
  for p in ${paths[@]+"${paths[@]}"}; do
    if read -r mode _ blob _ < <(git -C "$dir" ls-tree "$to" -- "$p") && [ -n "$blob" ]; then
      git -C "$dir" update-index --add --cacheinfo "$mode,$blob,$p" || rc=1
    else
      git -C "$dir" update-index --force-remove -- "$p" || rc=1; printf '/%s\n' "$p" >>"$excl"
    fi
  done
  [ $rc != 0 ] || git -C "$dir" -c core.excludesFile="$excl" checkout -q --detach "$to" || rc=1
  rm -f "$excl"
  for p in ${paths[@]+"${paths[@]}"}; do
    f="$dir/$p"
    [ $rc = 0 ] || git -C "$dir" reset -q -- "$p" >/dev/null 2>&1 || true # refused: the index describes HEAD again
    if [ "$f" -ef "$f.gauss-keep" ]; then rm -f "$f.gauss-keep" # untouched: drop the second name, the data stays
    elif [ ! -e "$f" ] || [ "$(git -C "$dir" hash-object -- "$f")" = "$(git -C "$dir" rev-parse -q --verify "$to:$p")" ]; then
      mv -f "$f.gauss-keep" "$f" || return 1 # git removed it, or wrote the committed copy (still in git) over it
      echo "git touched $p during the checkout: live's copy is back in place." >&2
    else
      echo "warning: $p was replaced during the checkout (not by git); the earlier data is kept as $f.gauss-keep. Compare the two before the next deploy." >&2
    fi
  done
  return $rc
}

carry_checkout "$@"
