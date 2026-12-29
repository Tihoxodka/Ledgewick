#!/bin/sh
# The Docker image of the server, on this computer: an installation from nothing, the code for the app, a copy of the memory, and that
# a new container finds everything of the old one. Without a video card and a talking model; the ears and the voice are real.
#   tools/checks/docker.sh [image] [language]     without an image it builds one. In English (1 GB) unless another language is named
set -eu
cd "$(dirname "$0")/../.."
image=${1:-} language=${2:-en}
[ -n "$image" ] || { image=ledgewick-server:check; docker build -f server/docker/Dockerfile -t $image .; }
name=ledgewick-check-$$
clean() { docker rm -f $name-ollama $name > /dev/null 2>&1 || true; docker volume rm $name > /dev/null 2>&1 || true; }
trap clean EXIT
fail() { echo "FAILED: $1"; docker logs --tail 60 $name; exit 1; }
inside() { docker exec $name "$@"; }

run() {
  docker run -d --name $name --network container:$name-ollama -v $name:/data -e LEDGEWICK_ADDRESS=192.0.2.1 -e LEDGEWICK_LANGUAGE="$language" "$image" > /dev/null
  n=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' $name)" = healthy ]; do
    n=$((n + 1))
    [ "$(docker inspect -f '{{.State.Running}}' $name)" = true ] && [ $n -lt 300 ] || fail 'it does not start'
    sleep 2
  done
}

docker run -d --name $name-ollama -v "$PWD/tools/checks/ollama_stand_in.py:/ollama.py:ro" --entrypoint python "$image" /ollama.py > /dev/null
run
code=$(inside start-ledgewick code)
case $code in 192.0.2.1:12393#*) ;; *) fail "what the app needs is not said" ;; esac
[ "$(inside curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:12393/setup)" = 403 ] || fail 'it answers without the key'
inside python manage.py doctor || fail 'the doctor has found something'
! inside sh -c 'find / -xdev \( -name "libcublas*" -o -name "libcudnn*" -o -name "libcudart*" \) 2> /dev/null | grep .' || fail 'the image brings libraries of NVIDIA'
[ "$(inside id -u)" != 0 ] || fail 'it runs as root'
inside sh -c 'ls /data/copies/ledgewick-*.tar.gz' || fail 'there is no copy of the memory'
inside sh -c 'echo "# mine" >> conf.yaml'
docker stop -t 20 $name > /dev/null && docker rm $name > /dev/null
run
[ "$(inside start-ledgewick code)" = "$code" ] || fail 'a new container has forgotten the code'
inside grep -q '^# mine' conf.yaml || fail 'a new container has forgotten the settings'
docker logs $name 2>&1 | grep -qF "${code#*#}" && fail 'the code is in the log'
echo OK
