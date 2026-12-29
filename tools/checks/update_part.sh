# The part of update.sh that runs on the server, in the folder given to it
set -eu
umask 077
folder=$1 top=$1/ledgewick-server port=12396
server=$top/server work=$top/.update
failed=0
good() { echo "ok      $1"; }
bad() { echo "FAILED  $1"; failed=1; }
same() { [ "$2" = "$3" ] && good "$1" || { bad "$1"; echo "        $2"; echo "        $3"; }; }

# --- The stand-ins ---

mkdir -p "$folder/bin"
cat > "$folder/bin/sudo" <<'S'
#!/bin/sh
while :; do case ${1:-} in -n | -A) shift ;; *) break ;; esac; done
exec "$@"
S
# One service, started as its file says. systemd starts it again when it ends, this one does not
cat > "$folder/bin/systemctl" <<S
#!/bin/sh
unit=/etc/systemd/system/ledgewick.service pid=$folder/pid
echo "\$*" >> $folder/calls
stop() { [ -f \$pid ] || return 0; kill \$(cat \$pid) 2>/dev/null; while kill -0 \$(cat \$pid) 2>/dev/null; do sleep 0.2; done; rm -f \$pid; }
start() {
  [ ! -f \$pid ] || return 0
  cd "\$(sed -n 's/^WorkingDirectory=//p' \$unit)" || exit 1
  nohup env PYTHONUTF8=1 \$(sed -n 's/^ExecStart=//p' \$unit) >> $folder/server.log 2>&1 < /dev/null &
  echo \$! > \$pid
}
case "\$*" in *ledgewick.service*) ;; *) exit 0 ;; esac
case \$1 in
  show) sed -n 's/^WorkingDirectory=//p' \$unit 2>/dev/null ;;
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
esac
S
chmod 700 "$folder"/bin/*
sudo -n true; [ "$(command -v sudo)" = "$folder/bin/sudo" ] && [ "$(command -v systemctl)" = "$folder/bin/systemctl" ] || exit 1
[ -z "$(ls /etc/systemd/system)$(ls /var/backups)" ] || { echo 'This is the real computer, stop'; exit 1; }

# --- The old version, with things of the person ---

mkdir -p "$top/tools"
curl -fLs https://astral.sh/uv/0.14.0/install.sh | UV_UNMANAGED_INSTALL="$top/tools" sh > /dev/null 2>&1
(cd "$server" && PATH="$top/tools:$PATH" UV_PYTHON_INSTALL_DIR="$top/tools/python" UV_PYTHON_PREFERENCE=only-managed UV_CACHE_DIR="$HOME/.cache/uv" sh libraries.sh .venv)
cd "$server"
printf '# my own words\nsystem_config:\n  port: %s\nllm_config:\n  unload_at_exit: false\n  temperature: 0.7\n' $port > conf.yaml
.venv/bin/python manage.py setup --yes --service --address 127.0.0.1 > "$folder/setup.log" 2>&1 || { cat "$folder/setup.log"; exit 1; }
mkdir -p private/character "$top/packs/characters/mine" "$top/packs/languages/xx"
echo 'She likes tea.' | tee private/character/mine.md > "$top/packs/characters/mine/usual.md"
echo mine > "$top/packs/languages/xx/app.json"
remember() { .venv/bin/python -c "import sqlite3,sys; db=sqlite3.connect('memory/mine.db'); db.execute('CREATE TABLE IF NOT EXISTS messages (text)'); db.execute('INSERT INTO messages VALUES (?)', (sys.argv[1],)); db.commit()" "$1"; }
remember 'the first talk'
echo 'an old module' > companion/gone.py

ask() { curl -s -m 5 "http://127.0.0.1:$port/setup" | "$server/.venv/bin/python" -c 'import json,sys; print(json.load(sys.stdin).get("version", "no number"))' 2> /dev/null || echo silent; }
person() { cd "$top"; sha256sum server/conf.yaml $(find server/private packs/characters/mine packs/languages/xx server/memory/mine.db -type f | sort) | sha256sum; cd - > /dev/null; }
code_of() { cd "$top"; find server/companion server/manage.py server/run_server.py server/pyproject.toml shared catalog packs/languages/en /etc/systemd/system -type f ! -name '*.pyc' | sort | xargs sha256sum | sha256sum; cd - > /dev/null; }
wait_for_answer() { n=0; until [ "$(ask)" != silent ]; do n=$((n + 1)); [ $n -lt 60 ] || return 1; sleep 1; done; }
# As the app does it. Its argument changes the new version before it goes
send() {
  rm -rf "$work"; mkdir -p "$work/new"; cp -a "$folder/new/." "$work/new/"
  sed -i 's/^START_SECONDS=.*/START_SECONDS=15/' "$work/new/server/update.sh"
  (cd "$work/new" && eval "${1:-:}")
}
update() { send "${1:-}"; code=0; sh "$work/new/server/update.sh" > "$folder/said" 2>&1 || code=$?; }
problem() { sed -n 's/^@problem //p' "$folder/said" | tr '\n' ' '; }
steps() { sed -n 's/^@step //p' "$folder/said" | tr '\n' ' '; }
newer=$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$folder/new/server/pyproject.toml")

wait_for_answer || { bad 'the old version does not start'; tail -20 "$folder/server.log"; exit 1; }
echo "The old version answers: $(ask)"
before=$(person) code_before=$(code_of) was=$(cat "$folder/pid")
unchanged() {
  same "$1: the version before is there" "$(code_of)" "$code_before"
  same "$1: the memory and the settings are as they were" "$(person)" "$before"
  [ "$(ask)" != silent ] && good "$1: the server answers" || bad "$1: the server is silent"
  [ -x "$server/.venv/bin/python" ] && [ ! -L "$server/.venv" ] && good "$1: the libraries are there" || bad "$1: the libraries are lost"
  [ ! -e "$work" ] && good "$1: nothing is left" || { bad "$1: left"; find "$work" -maxdepth 2; }
}

# --- Updates that fail ---

echo; echo '--- A model cannot be downloaded: the old server does not notice anything'
update "sed -i 's#gemma4:12b#nobody/has-this:1b#' catalog/models.yaml server/conf.default.yaml"
same 'the reason' "$code $(problem)" '1 not-set-up '
unchanged 'no model'; same 'it was not stopped' "$(cat "$folder/pid")" "$was"

echo; echo '--- A mistake in the new version is found before the stop'
update "echo 'import nothing_like_this' >> server/companion/server.py"
same 'the reason' "$code $(problem)" '1 not-set-up '
unchanged 'a mistake'; same 'it was not stopped' "$(cat "$folder/pid")" "$was"

broken="printf '%s\n' 'import sqlite3, pathlib, sys' 'db = sqlite3.connect(\"memory/mine.db\"); db.execute(\"DELETE FROM messages\"); db.commit()' 'pathlib.Path(\"conf.yaml\").write_text(\"spoiled\")' 'pathlib.Path(\"private/character/mine.md\").unlink()' 'sys.exit(1)' > server/run_server.py"
echo; echo '--- The new version spoils the memory and the settings and does not start'
update "$broken"
same 'the reason' "$code $(problem)" '1 rolled-back '
unchanged 'no start'

echo; echo '--- The same with other libraries'
update "$broken; echo '# another' >> server/libraries.sh"
same 'the reason' "$code $(problem)" '1 rolled-back '
unchanged 'no start, other libraries'

echo; echo '--- It stops in the middle of the files'
update "sed -i 's#^    mv \"\$new/\$part\" \"\$top/\$part\"#    [ \"\$part\" != server/manage.py ] || false; &#' server/update.sh; grep -q 'manage.py ] || false' server/update.sh"
same 'the reason' "$code $(problem)" '1 rolled-back '
unchanged 'the middle'

echo; echo '--- Somebody else has installed it'
mkdir "$top/.git"; update; rmdir "$top/.git"
same 'a copy of the repository' "$code $(problem)" '1 by-hand '
sed -i "s#^WorkingDirectory=.*#WorkingDirectory=/srv/another/server#" /etc/systemd/system/ledgewick.service; update
same 'the service runs from another folder' "$code $(problem)" '1 by-hand '
sed -i "s#^WorkingDirectory=.*#WorkingDirectory=$server#" /etc/systemd/system/ledgewick.service
unchanged 'not ours'

# --- One that works, and the connection is lost in the middle ---

echo; echo '--- The update, with other libraries. The app goes away right after the stop'
send "echo '# another' >> server/libraries.sh"
sh "$work/new/server/update.sh" > "$folder/said" 2>&1 &
front=$!
until grep -q '^@step switch' "$folder/said" || ! kill -0 $front 2> /dev/null; do sleep 0.1; done
kill -HUP $front; kill -TERM $front 2> /dev/null || true; wait $front 2> /dev/null || true
n=0; while [ "$(ask)" != "$newer" ] && [ $n -lt 60 ]; do n=$((n + 1)); sleep 1; done
sleep 3
same 'the new version answers' "$(ask)" "$newer"
same 'the memory and the settings are as they were' "$(person)" "$before"
[ ! -e "$server/companion/gone.py" ] && good 'the old files are gone' || bad 'an old file is left'
[ -L "$server/.venv" ] && bad 'the libraries are a link' || good 'the libraries are its own'
same 'only the log is left' "$(ls "$work" | tr '\n' ' ')" 'log pid '
[ -n "$(ls /var/backups/ledgewick/before-update-* 2> /dev/null)" ] && good 'a copy of the memory' || bad 'no copy of the memory'

echo; echo '--- Once more, to the end'
remember 'the second talk'; before=$(person)
update
same 'it says how far it is' "$code $(problem)$(steps)" '0 system libraries models switch service start done '
same 'the new version answers' "$(ask)" "$newer"
unchanged_code=$(code_of) code_before=$unchanged_code
unchanged 'twice'
[ $failed = 0 ] || { echo '--- the last update'; cat "$folder/said"; echo '--- the server'; tail -30 "$folder/server.log"; }
exit $failed
