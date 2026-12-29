#!/bin/sh
# Does anything in the server still ask for Russian? The talk of same_requests.py once more, in a made-up language: the
# Russian pack in other letters (other_letters.py) and no rules of its own.
#   LEDGEWICK_SSH_HOST=<server> tools/checks/second-language.sh
# Every Russian letter in a request to the model or in an answer is a text that was forgotten in the code. Works like
# same-requests.sh, in a temporary folder and next to the real server. Takes about half a minute.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
work=$(mktemp -d) && trap 'rm -rf "${work:?}"' EXIT

rewrite() { python3 tools/checks/other_letters.py "$1" "$work/$2"; }
mkdir -p "$work/after" "$work/before/server/tests"
git ls-files -co --exclude-standard server shared packs catalog | while read -r f; do [ ! -f "$f" ] || echo "$f"; done \
  | rsync -a --files-from=- ./ "$work/after/"
rewrite packs/languages/ru after/packs/languages/zz
rewrite packs/characters/default after/packs/characters/default
echo 'LESSON = True' > "$work/after/server/companion/languages/zz.py" # so that its texts are asked for too
sed 's/^language: .*/language: zz/' server/profile.default.yaml > "$work/after/server/profile.default.yaml"
rewrite tools/checks/same_requests.py same_requests.py
rewrite tools/checks/same_functions.py same_functions.py
rewrite server/tests/test_companion.py before/server/tests/test_companion.py # its phrases go to the functions

folder=$(ssh "$host" 'mktemp -d /tmp/companion-second.XXXXXX')
trap 'rm -rf "${work:?}"; ssh "$host" "rm -rf \"${folder:?}\""' EXIT
rsync -a "$work/" "$host:$folder/"
ssh "$host" "cd $folder/after/server && export PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1
timeout 100 $python ../../same_requests.py default ../../result.txt || { echo FAILED; tail -20 server.log; exit 1; }
cat ../../result.txt" > "$work/result.txt" || { tail -25 "$work/result.txt"; exit 1; }
# Silero is a Russian voice: its numbers are Russian in any language of the talk
# Without UTF-8 grep compares bytes and takes the other letters for Russian ones
if grep -v '^for_silero' "$work/result.txt" | LC_ALL=en_US.UTF-8 grep -n '[А-Яа-яЁё]' > "$work/russian"; then
  echo "Russian in $(wc -l < "$work/russian") lines:"; head -"${LINES_SHOWN:-30}" "$work/russian" | cut -c1-200; exit 1
fi
echo "The second language: no Russian in $(grep -c '^/' "$work/result.txt") requests and $(wc -l < "$work/result.txt") lines"
