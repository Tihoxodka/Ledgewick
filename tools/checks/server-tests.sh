#!/bin/sh
# All tests of the server, in three processes at once, in a temporary folder on the computer with the libraries:
#   LEDGEWICK_SSH_HOST=<server> tools/checks/server-tests.sh
# The real server is not touched. Takes about ten seconds.
set -eu
cd "$(dirname "$0")/../.."
host=${LEDGEWICK_SSH_HOST:?the server where the libraries are installed}
python=${LEDGEWICK_PYTHON:-/srv/companion/server/.venv/bin/python}
folder=$(ssh "$host" 'mktemp -d /tmp/companion-tests.XXXXXX')
trap 'ssh "$host" "rm -rf \"$folder\""' EXIT
rsync -a --exclude .venv --exclude __pycache__ --exclude /server/memory --exclude /server/models --exclude /server/logs \
  --exclude /server/conf.yaml --exclude /server/private server shared packs catalog tools/checks/run_part.py "$host:$folder/"
# A test compares the names of the programs with the helper for Linux
rsync -aR apps/desktop/native/linux/programs.py "$host:$folder/"
ssh "$host" "cd $folder/server && export PYTHONUTF8=1 PYTHONDONTWRITEBYTECODE=1
for p in 0 1 2; do timeout 60 $python ../run_part.py \$p 3 > part\$p.log 2>&1 || echo \"part \$p FAILED\" >> part\$p.log & done; wait
failed=0; for p in 0 1 2; do if grep -q FAILED part\$p.log; then failed=1; tail -${LINES_SHOWN:-25} part\$p.log; else tail -1 part\$p.log; fi; done
exit \$failed"
