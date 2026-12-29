#!/bin/sh
# What the container does at every start: the code of this image goes into the volume, beside what belongs to the person, then the
# models that are missing are downloaded and the server starts. So /data/companion looks like any other installation.
set -eu
umask 077
top=/data/companion server=/data/companion/server copies=/data/copies
OLLAMA=http://127.0.0.1:11434/api/version

if [ "${1:-}" = code ]; then
  code=$(cd "$server" && python manage.py code)
  echo "${LEDGEWICK_ADDRESS:-<address of this computer>}:${code#*:}"
  exit
fi

mkdir -p "$server" "$copies"
# --delete takes away the files of an older version; what is excluded is never touched
rsync -r --links --perms --chmod=u+rwX --delete \
  --exclude '/server/conf.yaml*' --exclude /server/private --exclude /server/memory --exclude /server/models --exclude /server/logs \
  --exclude /server/cache --include /packs/characters/default --exclude '/packs/characters/*' /app/ "$top/"
cd "$server"

n=0
until curl -s -m 5 -o /dev/null "$OLLAMA"; do
  n=$((n + 1))
  [ $n -lt 60 ] || { echo "Ollama does not answer on 127.0.0.1:11434. The container has to share the network with it, see compose.yaml."; exit 1; }
  sleep 2
done

set -- --yes --no-service
[ -f private/profile.yaml ] || set -- "$@" --language "${LEDGEWICK_LANGUAGE:-en}"
# The first time on every address, with encryption. Later the person's own choice stays
grep -q '^ *host:' conf.yaml 2> /dev/null || set -- "$@" --address 0.0.0.0
[ -z "${LEDGEWICK_TALK:-}" ] || set -- "$@" --talk "$LEDGEWICK_TALK"
for addition in ${LEDGEWICK_ADD:-}; do set -- "$@" --add "$addition"; done
# Its last lines name the address inside the container, which helps nobody
python manage.py setup "$@" > /tmp/setup.log 2>&1 && done=yes || done=''
grep -v -e '^Done. The address' -e '^Only this computer' /tmp/setup.log || true
[ -n "$done" ] || exit 1
echo "For the address to paste into the app: docker compose exec server start-ledgewick code"

# There is no systemd here to copy the memory every night
while :; do
  [ -e "$copies/ledgewick-$(date +%F).tar.gz" ] || python service/backup.py "$server" "$copies" || true
  sleep 3600
done &

exec python run_server.py
