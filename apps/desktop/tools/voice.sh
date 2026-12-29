#!/bin/sh
# The voice on this Mac: makes its Python environment and takes a sample of the voice to speak with. The window of the first start
# does both, it runs this script for the environment.
#   npm run voice                                        only the environment
#   npm run voice -- ru sample.m4a "The words in it."    and the usual voice, en: in English; sv: the lesson; ru-dark: incognito
# For a companion that speaks of itself in the masculine: ru-male, en-male, sv-male, ru-male-dark.
# The sample: 5 to 15 seconds of one person without noise and music. Take only a voice you have the right to use.
# The models (about 3 GB for the usual voice, 5 GB for the lesson) are downloaded when the voice speaks for the first time.
set -eu
UV=0.14.0
PATH=$PATH:/opt/homebrew/bin:/usr/local/bin # an app gets a short one
here=$(cd "$(dirname "$0")" && pwd)
needs=$here/requirements.txt # beside it in the app
[ -f "$needs" ] || needs=$here/../native/requirements.txt
to=${LEDGEWICK_TTS_DIR:-$HOME/Library/Application Support/Ledgewick/tts}
[ "$(uname -sm)" = "Darwin arm64" ] || { echo "It needs a Mac with Apple Silicon."; exit 1; }
mkdir -p "$to"
if ! "$to/venv/bin/python" -c 'import mlx_audio, soundfile, scipy' 2>/dev/null; then
  echo "Making the environment in $to/venv, about 700 MB"
  if python=$(command -v python3.12); then
    "$python" -m venv "$to/venv"
    "$to/venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$needs"
  else
    # No Python 3.12 here: uv brings one of its own, as for the server
    export UV_PYTHON_INSTALL_DIR="$to/tools/python" UV_CACHE_DIR="$to/tools/cache" UV_PYTHON_PREFERENCE=only-managed
    mkdir -p "$to/tools"
    curl -fL --retry 3 --connect-timeout 20 --no-progress-meter -o "$to/tools/uv-install.sh" "https://astral.sh/uv/$UV/install.sh"
    UV_UNMANAGED_INSTALL=$to/tools sh "$to/tools/uv-install.sh"
    rm -f "$to/tools/uv-install.sh"
    "$to/tools/uv" venv --quiet --clear --python 3.12 "$to/venv"
    "$to/tools/uv" pip install --quiet --python "$to/venv/bin/python" -r "$needs"
    rm -rf "$to/tools/cache"
  fi
fi
if [ $# -ge 3 ]; then
  case $1 in
    sv | sv-male | ru | ru-male | ru-dark | ru-male-dark | en | en-male | en-dark | en-male-dark) name=ref_$(echo "$1" | tr - _) ;;
    *) echo "ru, en or sv, for a man ru-male, for incognito ru-dark or ru-male-dark, not $1"; exit 1 ;;
  esac
  afconvert -f WAVE -d LEI16@24000 -c 1 "$2" "$to/$name.new.wav"
  # The earlier voice is kept where the window finds it, see src/main/voice-samples.ts
  if [ -f "$to/$name.wav" ]; then
    mkdir -p "$to/before"
    while before="$to/before/$name $(date -u +%Y%m%dT%H%M%S000Z)"; [ -e "$before.wav" ]; do sleep 1; done
    for end in wav txt; do [ ! -f "$to/$name.$end" ] || mv "$to/$name.$end" "$before.$end"; done
  fi
  mv "$to/$name.new.wav" "$to/$name.wav"
  printf '%s\n' "$3" > "$to/$name.txt"
  echo "The sample is $to/$name.wav, $(afinfo "$to/$name.wav" | sed -n 's/.*estimated duration: \([0-9.]*\).*/\1/p') s"
  echo "It is taken whole: 5 to 15 seconds are best. The window of the first start cuts a longer one by itself."
elif [ $# -gt 0 ]; then
  echo 'npm run voice -- ru sample.m4a "The words in it."'; exit 1
fi
ls "$to" | grep -qE '^ref_(ru|en).*\.wav$' || echo "There is no sample of a voice yet, so the server speaks: npm run voice -- ru sample.m4a \"The words in it.\""
echo "Done. Start the app again and choose the voice of this Mac in the menu."
