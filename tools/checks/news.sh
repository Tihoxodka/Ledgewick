#!/bin/sh
# Made-up messages and letters in Russian and English, judged by the real talking model, and made-up answers to its question:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/news.sh [how many times, by default 1]
# Runs in a temporary folder on the server, next to the real one. Every time the messages come on another day.
# Shows what is wrong; the last line counts. One time takes about a minute.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
folder=$(ssh "$host" 'mktemp -d /tmp/companion-news.XXXXXX')
trap 'ssh "$host" "rm -rf \"$folder\""' EXIT
rsync -a --exclude .venv --exclude __pycache__ --exclude /server/memory --exclude /server/models --exclude /server/logs \
  --exclude /server/conf.yaml --exclude /server/private server shared packs catalog tools/checks/news_talk.py "$host:$folder/"
ssh "$host" "cd $folder/server && PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1 timeout 500 $python ../news_talk.py ${1:-1}"
