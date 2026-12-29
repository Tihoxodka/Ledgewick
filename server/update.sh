#!/bin/sh
# Puts a newer version of the server over the one the app has installed. The app sends the new version into <folder>/.update/new and
# runs this file there, here or on another computer through SSH.
# --password: the first line of the input is the password for sudo.
#
# While the old server works: the libraries and the models the new version needs are downloaded. Then the service stops, the memory and
# the settings are copied, the files change places, the new version starts. If it does not answer, everything goes back as it was, the
# memory too: the new version may have changed its database. From the stop on it does not listen to anybody: a lost connection or a closed app
# must not leave half of a server.
# What belongs to the person is never moved: conf.yaml, private, memory, models, logs, cache, their characters and languages.
# Lines that begin with @ are for the app.
set -eu
exec 2>&1
START_SECONDS=240

# The parts of the new version that change places. Those of the person are not among them, even if somebody packs them by mistake
parts() {
  (
    cd "$new"
    for part in * server/* packs/* packs/languages/* packs/characters/default; do
      case $part in
        server | packs | packs/languages | packs/characters) continue ;;
        server/conf.yaml* | server/private | server/memory | server/models | server/logs | server/cache | server/.venv) continue ;;
      esac
      [ ! -e "$part" ] || echo "$part"
    done
  )
}

libraries_of() { cat "$1/libraries.sh" 2> /dev/null || true; sed '/^name = "companion-server"$/{n;d;}' "$1/uv.lock"; } # without the version of the server itself

service_folder() {
  if [ -n "$mac" ]; then plutil -extract WorkingDirectory raw "$HOME/Library/LaunchAgents/local.ledgewick.server.plist" 2> /dev/null || true
  else systemctl show ledgewick.service -p WorkingDirectory --value 2> /dev/null || true; fi
}

service_files() {
  if [ -n "$mac" ]; then ls "$HOME"/Library/LaunchAgents/local.ledgewick.*.plist
  else ls /etc/systemd/system/ledgewick*.service /etc/systemd/system/ledgewick*.timer /usr/local/libexec/ledgewick-gpu-clocks.py 2> /dev/null || true; fi
}

stop_server() {
  if [ -z "$mac" ]; then sudo systemctl stop ledgewick-backup.timer ledgewick.service; return; fi
  for agent in local.ledgewick.backup local.ledgewick.server; do
    launchctl bootout "gui/$(id -u)/$agent" 2> /dev/null || true
    n=0
    while launchctl print "gui/$(id -u)/$agent" > /dev/null 2>&1; do n=$((n + 1)); [ $n -lt 60 ] || return 1; sleep 1; done
  done
}

start_old_server() {
  if [ -n "$mac" ]; then
    for file in "$work"/service/*.plist; do
      cp -p "$file" "$HOME/Library/LaunchAgents/"
      n=0
      until launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$(basename "$file")" 2> /dev/null; do n=$((n + 1)); [ $n -lt 30 ] || return 1; sleep 1; done
    done
    return
  fi
  for file in "$work"/service/*; do
    case $file in
      *.py) sudo cp -p "$file" /usr/local/libexec/ ;;
      *) sudo cp -p "$file" /etc/systemd/system/ ;;
    esac
  done
  sudo systemctl daemon-reload
  sudo systemctl start ledgewick-backup.timer ledgewick.service
}

change() {
  step switch
  service_files | while read -r file; do cp -p "$file" "$work/service/"; done
  touch "$work/stopping"
  stop_server
  for part in $OWN; do [ ! -e "$now/$part" ] || cp -Rp "$now/$part" "$work/data/"; done
  touch "$work/copied"
  parts > "$work/parts"
  [ -L "$new/server/.venv" ] || echo server/.venv >> "$work/parts"
  while read -r part; do
    mkdir -p "$(dirname "$work/old/$part")" "$(dirname "$top/$part")"
    [ ! -e "$top/$part" ] || mv "$top/$part" "$work/old/$part"
    mv "$new/$part" "$top/$part"
  done < "$work/parts"
  cd "$now"
  LEDGEWICK_PROGRESS=1 .venv/bin/python manage.py finish-update "$work/old"
  step start
  .venv/bin/python manage.py answers $START_SECONDS
}

# Also after a change that stopped in the middle: a part that is still in the folder of the new version has not come to its place
go_back() {
  [ -e "$work/stopping" ] || return 0
  stop_server
  if [ -e "$work/parts" ]; then
    while read -r part; do
      if [ ! -e "$new/$part" ]; then mv "$top/$part" "$new/$part"; fi
      if [ -e "$work/old/$part" ]; then mv "$work/old/$part" "$top/$part"; fi
    done < "$work/parts"
  fi
  if [ -e "$work/copied" ]; then
    for part in $OWN; do
      rm -rf "${now:?}/$part"
      [ ! -e "$work/data/$part" ] || cp -Rp "$work/data/$part" "$now/$part"
    done
  fi
  start_old_server
  cd "$new/server"
  .venv/bin/python manage.py answers $START_SECONDS --any-version
}

# In the background and deaf to every signal. Its output is a file, which the script in front reads aloud
switch_version() {
  trap '' HUP INT TERM PIPE
  set +e
  (set -e; change)
  code=$?
  if [ $code -ne 0 ]; then
    echo "The new version did not start. What it says, without a word of any talk:"
    if [ -n "$mac" ]; then tail -n 15 "$now/logs/service.log"; else sudo journalctl -u ledgewick -n 15 --no-pager -o cat; fi 2> /dev/null
    echo "The one before comes back."
    (set -e; go_back)
    if [ $? -ne 0 ]; then
      forget_password
      echo "@problem not-rolled-back"
      echo "The version before does not answer either. A copy of the memory and the settings is in $work/data"
      exit 1
    fi
    echo "@problem rolled-back"
  fi
  forget_password
  cd "$top" # the present folder is one of those that go
  # The log is still being read. The copy of the memory must not outlive "forget it"
  for left in "$work"/* ; do case $left in */log | */pid) ;; *) rm -rf "$left" ;; esac; done
  [ $code -ne 0 ] || step done
  exit $code
}

read_aloud() { # the process that writes the log
  told=0
  while :; do
    alive=''
    kill -0 "$1" 2> /dev/null && alive=yes
    lines=$(wc -l < "$work/log")
    if [ "$lines" -gt "$told" ]; then sed -n "$((told + 1)),$((lines))p" "$work/log"; told=$lines; fi
    [ -n "$alive" ] || break
    sleep 1
  done
}

main() {
  new=$(cd "$(dirname "$0")/.." && pwd) work=$(cd "$(dirname "$0")/../.." && pwd) top=$(cd "$(dirname "$0")/../../.." && pwd)
  now=$top/server password='' handed=''
  OWN='memory private conf.yaml'
  [ "${1:-}" != --password ] || password=yes
  . "$new/server/common.sh"
  umask 077
  [ "$(basename "$work")" = .update ] || fail other "The app runs this file, in the folder .update of an installed server."
  # Whatever goes wrong before the stop, the old server has not noticed it
  trap '[ -n "$handed" ] || { forget_password; rm -rf "$work"; }' EXIT
  trap 'exit 1' HUP INT TERM
  echo $$ > "$work/pid"

  step system
  known_computer
  # A server put there by hand has files we do not know, and this is not the way it is updated
  [ -f "$now/manage.py" ] && [ ! -e "$top/.git" ] && [ "$(service_folder)" = "$now" ] || fail by-hand "The app has not installed the server in $now."
  [ -n "$mac" ] || may_use_sudo
  need=1 same=yes
  if [ "$(libraries_of "$new/server")" != "$(libraries_of "$now")" ]; then
    same='' need=$(($(du -sk "$now/.venv" | cut -f1) / 1048576 + 3))
  fi
  free=$(df -Pk "$top" | awk 'NR == 2 { print int($4 / 1048576) }')
  [ "$free" -ge $need ] || fail no-space "$free GB are free, $need are needed."

  step libraries
  rm -rf "$work/old" "$work/data" "$work/service" "$work/parts" "$work/stopping" "$work/copied" "$new/server/.venv"
  mkdir -p "$work/old" "$work/data" "$work/service"
  # The new version looks at the settings and the models of the person from its own folder
  for part in $OWN models cache; do [ ! -e "$now/$part" ] || ln -sfn "$now/$part" "$new/server/$part"; done
  cd "$new/server"
  if [ -n "$same" ]; then
    ln -s "$now/.venv" .venv
  else
    if [ -n "$mac" ]; then cp -Rpc "$now/.venv" .venv; else cp -a "$now/.venv" .venv; fi # only what has changed is downloaded
    bring_libraries
  fi
  LEDGEWICK_PROGRESS=1 .venv/bin/python manage.py prepare-update "$top" || fail not-set-up "The new version was not prepared."

  cd "$top"
  : > "$work/log"
  handed=yes
  switch_version >> "$work/log" 2>&1 < /dev/null &
  echo $! > "$work/pid"
  read_aloud $!
  code=0
  wait $! || code=$?
  rm -f "$work/log" "$work/pid"
  rmdir "$work" 2> /dev/null || true
  exit $code
}

main "$@"
