#!/bin/sh
# Does the model still get the same words, and does the person hear the same? Compares the working tree with a commit:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/same-requests.sh [commit, by default HEAD] [character ..., by default default]
# A character is a name: packs/characters/<name>. A private one is not in git, so it is copied from the
# working tree. All versions talk at once in temporary folders on the server, on free ports, with an imitated model: the real server, Ollama and the video card are not touched. Takes about half a minute.
# KEEP=<folder> keeps the written talks.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
ref=${1:-HEAD}
[ $# -eq 0 ] || shift
[ $# -gt 0 ] || set -- default
work=$(mktemp -d) && trap 'rm -rf "${work:?}"' EXIT

# The private files of a character, and the person
private() { # <name> <folder of the version>
  rsync -aR "./packs/characters/$1" "$2/"
  mkdir -p "$2/server/private" && cp server/private/profile.yaml "$2/server/private/"
  for own in public_names.txt search_hints.txt; do [ ! -f "server/private/$own" ] || cp "server/private/$own" "$2/server/private/"; done
}
for name; do
  mkdir -p "$work/$name/before" "$work/$name/after"
  git archive "$ref" $(git ls-tree --name-only "$ref" server shared packs catalog) | tar -x -C "$work/$name/before"
  git ls-files -co --exclude-standard server shared packs catalog | while read -r f; do [ ! -f "$f" ] || echo "$f"; done \
    | rsync -a --files-from=- ./ "$work/$name/after/"
  [ "$name" = default ] || { private "$name" "$work/$name/before"; private "$name" "$work/$name/after"; }
done
cp tools/checks/same_requests.py tools/checks/same_functions.py "$work/"
folder=$(ssh "$host" 'mktemp -d /tmp/companion-same.XXXXXX')
trap 'rm -rf "${work:?}"; ssh "$host" "rm -rf \"${folder:?}\""' EXIT
rsync -a "$work/" "$host:$folder/"
ssh "$host" "cd $folder && export PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1
for d in */before */after; do (cd \$d/server && timeout 100 $python ../../../same_requests.py \$(dirname \$d) ../../\$(basename \$d).txt \
  || { echo \"\$d FAILED\"; tail -20 server.log; }) & done; wait"
rsync -a --include '*/' --include '/*/*.txt' --exclude '*' "$host:$folder/" "$work/"
failed=0
for name; do
  if [ ! -s "$work/$name/before.txt" ] || [ ! -s "$work/$name/after.txt" ]; then echo "$name: NOT COMPARED"; failed=1
  elif diff -u "$work/$name/before.txt" "$work/$name/after.txt" > "$work/$name/diff"; then echo "$name: the same, word for word"
  else echo "$name: DIFFERENT, $(grep -c '^[-+][^-+]' "$work/$name/diff") lines"; head -"${LINES_SHOWN:-60}" "$work/$name/diff" | cut -c1-220; failed=1; fi
  [ -z "${KEEP:-}" ] || { mkdir -p "$KEEP/$name"; cp "$work/$name/"*.txt "$KEEP/$name/" 2>/dev/null || true; }
done
exit $failed
