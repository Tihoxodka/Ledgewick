#!/bin/sh
# Updates a server of the last release to this version, as the button of the app does, then lets updates fail in every place:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/update.sh [commit of the old version]
# In a temporary folder, on another port. The real server is not touched: update_part.sh sees its own /etc/systemd/system and /var/backups, its
# systemctl and sudo are small stand-ins, and the kernel refuses it the real sudo. Needs sudo without a password for that. About three minutes. The models of speech are copied from the
# real server, LEDGEWICK_MODELS, if they are there.
# Not covered: the real systemd, a Mac.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?a Linux computer with systemd and Ollama}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
models=${LEDGEWICK_MODELS:-$(dirname "$(dirname "$(dirname "$python")")")/models}
old=${1:-$(git log -1 --format=%h -G'^  "version"' -- apps/desktop/package.json)}
echo "From $old to the files of now"
folder=$(ssh "$host" 'mktemp -d /tmp/companion-update.XXXXXX')
trap 'ssh "$host" "[ ! -f $folder/pid ] || kill \$(cat $folder/pid) 2>/dev/null; sleep 1; rm -rf \"$folder\""' EXIT
git archive "$old" server shared packs catalog README.md | ssh "$host" "mkdir -p $folder/ledgewick-server $folder/new && tar xf - -C $folder/ledgewick-server"
git ls-files -co --exclude-standard server shared packs catalog README.md LICENSE | grep -v '^server/tests/' | while read -r f; do [ ! -f "$f" ] || echo "$f"; done \
  | COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - -T - 2>/dev/null | ssh "$host" "tar xf - -C $folder/new"
ssh "$host" "cat > $folder/part.sh" < tools/checks/update_part.sh
ssh "$host" "mkdir $folder/units $folder/backups $folder/libexec
for model in silero sherpa-onnx-nemo-ctc-punct-giga-am-v3-russian-2025-12-16 sherpa-onnx-nemo-transducer-punct-giga-am-v4-ru-en-2026-11-28; do [ ! -d $models/\$model ] || { mkdir -p $folder/ledgewick-server/server/models; cp -r $models/\$model $folder/ledgewick-server/server/models/; }; done
sudo unshare -m sh -c '
  mount --bind $folder/units /etc/systemd/system; mount --bind $folder/backups /var/backups
  [ ! -d /usr/local/libexec ] || mount --bind $folder/libexec /usr/local/libexec
  exec setpriv --reuid '\$(id -u)' --regid '\$(id -g)' --init-groups --no-new-privs env HOME='\$HOME' USER='\$(id -un)' LOGNAME='\$(id -un)' PATH=$folder/bin:/usr/bin:/bin:/usr/sbin sh $folder/part.sh $folder'"
