#!/bin/sh
# A real talk: the app's own code (without its window) with this version of the server and the real models:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/talk.sh [character, by default default] [language, by default ru]
# The server starts next to the real one in a temporary folder, on another port, with an empty memory. The tools of the Mac
# answer with made-up data, the recipes come from real pages. Read the answers yourself: the check only shows them. Takes about a minute.
# The models of the language must be in LEDGEWICK_MODELS, by default the folder of the real server.
# The lesson needs about 1 GB of free video memory, otherwise its recognition works on the processor.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
models=${LEDGEWICK_MODELS:-$(dirname "$(dirname "$(dirname "$python")")")/models}
character=${1:-default} language=${2:-ru}
# One of its own for every language: two talks may go at the same time, and install.sh has 12397
port=12399; [ "$language" = ru ] || port=12396
work=$(mktemp -d) && folder=$(ssh "$host" 'mktemp -d /tmp/companion-talk.XXXXXX')
trap 'ssh "$host" "[ ! -f $folder/pid ] || kill \$(cat $folder/pid) 2>/dev/null; sleep 2; rm -rf \"$folder\""; rm -rf "$work"' EXIT
case $language in
  ru) say -v Milena -o "$work/speech.wav" --data-format=LEI16@16000 'Привет! Который сейчас час?' ;;
  *) say -v Daniel -o "$work/speech.wav" --data-format=LEI16@16000 'Hello! What time is it now?' ;;
esac
rsync -a --exclude .venv --exclude __pycache__ --exclude /server/memory --exclude /server/models --exclude /server/logs \
  --exclude /server/conf.yaml --exclude /server/private --exclude '/packs/characters/*' server shared packs catalog "$host:$folder/"
# Only this character. A private one talks with the person of server/private/profile.yaml, the others with nobody in particular
rsync -aR "./packs/characters/$character" "$host:$folder/"
if git check-ignore -q "packs/characters/$character"; then rsync -aR ./server/private/profile.yaml "$host:$folder/"
else ssh "$host" "mkdir -p $folder/server/private && printf 'time_zone: Europe/Berlin\nlanguage: $language\n' > $folder/server/private/profile.yaml"; fi
ssh -L $port:127.0.0.1:$port -o ExitOnForwardFailure=yes "$host" "cd $folder/server && ln -s $models models
printf 'system_config:\n  port: $port\nllm_config:\n  unload_at_exit: false\n' > conf.yaml
N=\$($python -c 'import sysconfig; print(sysconfig.get_paths()[\"purelib\"])')/nvidia
export PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1 LD_LIBRARY_PATH=\$N/cublas/lib:\$N/cudnn/lib LEDGEWICK_APP_HEADER=1
echo \$\$ > ../pid; exec timeout 150 $python run_server.py --character $character" > "$work/server.log" 2>&1 &
for _ in $(seq 120); do curl -s -o /dev/null "http://127.0.0.1:$port/memory" && break; sleep 0.5; done
(cd apps/desktop && node ../../tools/checks/app_talk.mjs "ws://127.0.0.1:$port/client-ws" "$work/speech.wav" "$language" 2>&1 | grep -v 'ExperimentalWarning\|Reparsing\|To eliminate\|trace-warnings')
echo '--- warnings of the server'; grep -E 'WARN|ERROR|CRITICAL|Traceback' "$work/server.log" | cut -c1-250 || true
