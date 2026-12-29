#!/bin/sh
# Installs this version of the server from nothing, as a new person would, starts it and asks the doctor:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/install.sh
# In a temporary folder, on another port, without the service. The real server is not touched. Downloads the libraries and the
# models of speech: a minute to seven, by the internet. The models in Ollama are shared with the real server.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?a computer with uv and Ollama} port=12397
folder=$(ssh "$host" 'mktemp -d /tmp/companion-install.XXXXXX')
trap 'ssh "$host" "[ ! -f $folder/pid ] || kill \$(cat $folder/pid) 2>/dev/null; sleep 1; rm -rf \"$folder\""' EXIT
git ls-files -co --exclude-standard server shared packs catalog | while read -r f; do [ ! -f "$f" ] || echo "$f"; done \
  | COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - -T - 2>/dev/null | ssh "$host" "tar xf - -C $folder"
ssh "$host" "export PATH=\$HOME/.local/bin:\$PATH; cd $folder/server
sh libraries.sh .venv
[ ! -e .venv/lib/python3.12/site-packages/nvidia ] || echo 'FAILED: libraries of NVIDIA came'; du -sh .venv
printf 'system_config:\n  port: $port\nllm_config:\n  unload_at_exit: false\n' > conf.yaml
.venv/bin/python manage.py setup --yes --no-service --address 127.0.0.1
timeout 100 .venv/bin/python run_server.py > server.log 2>&1 & echo \$! > ../pid
for i in \$(seq 60); do curl -s -o /dev/null http://127.0.0.1:$port/setup && break; sleep 0.5; done
.venv/bin/python manage.py doctor; code=\$?
echo '--- conf.yaml'; cat conf.yaml
echo '--- warnings of the server'; grep -E 'WARN|ERROR|CRITICAL|Traceback' server.log | cut -c1-250
exit \$code"
