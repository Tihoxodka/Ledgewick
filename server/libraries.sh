#!/bin/sh
# The libraries of the server into an environment on Linux, for install.sh, the Docker image and the tests on GitHub:
#   sh server/libraries.sh <folder>
# The versions are those of uv.lock, except that PyTorch comes in its build for the processor: the server uses it only there, and the
# usual build brings 5 GB for a video card. The libraries of the card are left out
# too: companion/nvidia_libraries.py brings them to those who need them. Can be run again at any time.
# Needs uv and Python 3.12.
set -eu
folder=$(mkdir -p "$1" && cd "$1" && pwd)
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
uv export -q --frozen --no-dev --no-emit-project --no-hashes -o "$work/versions.txt" > /dev/null
uv export -q --frozen --no-dev --no-emit-project --prune torch --prune nvidia-cublas-cu12 --prune nvidia-cudnn-cu12 -o "$work/needed.txt" > /dev/null
torch=$(sed -n 's/^\(torch==[0-9.]*\).*/\1/p' "$work/versions.txt")
uv venv -q --allow-existing --python 3.12 "$folder"
uv pip install -q --python "$folder/bin/python" --torch-backend cpu -r "$work/needed.txt" -c "$work/versions.txt" "${torch:?PyTorch is not in uv.lock}"
