#!/bin/sh
# Real pictures in a real talk: this version of the server with the real models, on a computer with the addition for pictures.
#   LEDGEWICK_SSH_HOST=<server> tools/checks/pictures.sh [folder for the pictures]
# The server starts next to the real one in a temporary folder, with an empty memory and a made-up companion. Look at the pictures
# yourself. The talking model leaves the video card several times: do not run it while somebody talks. Takes about two minutes.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
models=${LEDGEWICK_MODELS:-$(dirname "$(dirname "$(dirname "$python")")")/models}
port=12395 out=${1:-}
folder=$(ssh "$host" 'mktemp -d /tmp/companion-pictures.XXXXXX')
trap 'ssh "$host" "[ ! -f $folder/pid ] || kill \$(cat $folder/pid) 2>/dev/null; sleep 2; rm -rf \"$folder\""' EXIT
rsync -a --exclude .venv --exclude __pycache__ --exclude /server/memory --exclude /server/models --exclude /server/logs \
  --exclude /server/conf.yaml --exclude /server/private --exclude '/packs/characters/*' server shared packs catalog tools/checks/pictures_talk.py "$host:$folder/"
rsync -aR ./packs/characters/default "$host:$folder/"
ssh "$host" "cd $folder/server && ln -s $models models && mkdir -m 700 private tmp
printf 'time_zone: Europe/Berlin\nlanguage: ru\n' > private/profile.yaml
printf 'system_config:\n  port: $port\nllm_config:\n  unload_at_exit: false\n' > conf.yaml
export PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1 TMPDIR=$folder/server/tmp
timeout 400 $python run_server.py --character default > server.log 2>&1 & echo \$! > $folder/pid
cd $folder && timeout 380 $python pictures_talk.py $port server out || touch failed
grep -E 'WARNING|ERROR|CRITICAL|Traceback' server/server.log | cut -c1-250 || true"
[ -z "$out" ] || rsync -a "$host:$folder/out/" "$out/"
ssh "$host" "[ ! -e $folder/failed ]"
