#!/bin/sh
# Puts the server with all it needs on this computer: a Mac with Apple Silicon or Linux with systemd. Can be run again at any time,
# it keeps what is there. The app runs it by itself, here or on another computer through SSH. By hand:
#   sh server/install.sh                 the app is on this computer too
#   sh server/install.sh --everywhere    the app is on another one: the connection is encrypted, the app needs the code from the end
# --language <id>: of the talk, a folder in ../packs/languages. --talk <id>, --add video, --add lesson, --add pictures: which models, see ../catalog. --client <address>: let this computer through the firewall.
# --password: the first line of the input is the password for sudo.
# All of it lies in the folder above this one, except Ollama with its models and the files of the service.
# Lines that begin with @ are for the app.
set -eu
exec 2>&1
UV=0.14.0
OLLAMA_TEAM=3MU9H2V9Y9 # who signs Ollama for macOS
PORT=12393
server=$(cd "$(dirname "$0")" && pwd) top=$(cd "$(dirname "$0")/.." && pwd)
tools=$top/tools address=127.0.0.1 client='' password='' models='' work=''
while [ $# -gt 0 ]; do
  case $1 in
    --everywhere) address=0.0.0.0 ;;
    --password) password=yes ;;
    --client) client=$2; shift ;;
    --talk | --add | --language) models="$models $1 $2"; shift ;;
    *) echo "What is $1?"; exit 2 ;;
  esac
  shift
done

step() { echo "@step $1"; }
fail() { echo "@problem $1"; echo "$2"; exit 1; }
get() { curl -fL --retry 3 --connect-timeout 20 --no-progress-meter -o "$2" "$1" || fail no-internet "Could not download $1"; }
answers() { curl -sk -m 5 -o /dev/null "$1"; }
wait_for() { # address, seconds
  n=0
  until answers "$1"; do n=$((n + 1)); [ $n -lt "$2" ] || return 1; sleep 1; done
}

# --- What this computer is ---

step system
[ -z "$password" ] || { IFS= read -r LEDGEWICK_SUDO_PASSWORD || true; export LEDGEWICK_SUDO_PASSWORD; }
[ "$(id -u)" != 0 ] || fail root "Run it as an ordinary user who may use sudo: the server must not have the rights of root."
case $(uname -sm) in
  'Darwin arm64') mac=yes ;;
  'Linux x86_64' | 'Linux aarch64') mac='' ;;
  *) fail unsupported "$(uname -sm): only a Mac with Apple Silicon and Linux on a 64-bit processor can do it." ;;
esac
if [ ! -d "$server/models" ]; then
  free=$(df -Pk "$top" | awk 'NR == 2 { print int($4 / 1048576) }')
  need=13; [ -z "$mac" ] || need=11 # with the smallest talking model
  case $models in *'--add pictures'*) need=$((need + 25)) ;; esac
  [ "$free" -ge $need ] || fail no-space "$free GB are free, $need are needed."
fi
if [ -z "$mac" ]; then
  [ -d /run/systemd/system ] || fail unsupported "There is no systemd here."
  sudo=$(command -v sudo) || fail no-sudo "There is no sudo here."
  if ! sudo -n true 2>/dev/null; then
    if [ -n "${LEDGEWICK_SUDO_PASSWORD:-}" ]; then
      # Everything below, the installer of Ollama too, calls this sudo. It asks a script, and the script knows the password only
      # from the environment
      work=$(mktemp -d)
      trap 'rm -rf "$work"' EXIT
      printf '#!/bin/sh\nprintf "%%s\\n" "$LEDGEWICK_SUDO_PASSWORD"\n' > "$work/ask"
      printf '#!/bin/sh\nexec %s -A "$@"\n' "$sudo" > "$work/sudo"
      chmod 700 "$work/ask" "$work/sudo"
      SUDO_ASKPASS=$work/ask PATH=$work:$PATH
      export SUDO_ASKPASS PATH
      sudo true 2>/dev/null || fail wrong-password "sudo does not take this password, or this user may not use it."
    elif [ -t 0 ]; then
      sudo true || fail no-sudo "This user may not use sudo."
    else
      fail needs-password "sudo asks for a password."
    fi
  fi
  missing=''
  for tool in curl openssl zstd; do command -v $tool > /dev/null || missing="$missing $tool"; done
  if [ -n "$missing" ]; then
    echo "Installing$missing"
    if command -v apt-get > /dev/null; then sudo apt-get update -qq && sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing
    elif command -v dnf > /dev/null; then sudo dnf install -y -q $missing
    elif command -v pacman > /dev/null; then sudo pacman -Sy --noconfirm $missing
    elif command -v zypper > /dev/null; then sudo zypper -n install $missing
    fi || fail no-tools "Could not install$missing."
    for tool in $missing; do command -v $tool > /dev/null || fail no-tools "Install by hand:$missing"; done
  fi
fi

# --- Python and the libraries ---

step libraries
mkdir -p "$tools"
if [ "$("$tools/uv" --version 2>/dev/null | cut -d' ' -f2)" != $UV ]; then
  get https://astral.sh/uv/$UV/install.sh "$tools/uv-install.sh"
  UV_UNMANAGED_INSTALL=$tools sh "$tools/uv-install.sh" || fail no-tools "uv was not installed."
  rm -f "$tools/uv-install.sh"
fi
cd "$server"
export UV_PYTHON_INSTALL_DIR="$tools/python" UV_CACHE_DIR="$tools/cache" UV_PYTHON_PREFERENCE=only-managed
if [ -n "$mac" ] || [ -d .venv/lib/python3.12/site-packages/nvidia ]; then "$tools/uv" sync --frozen --no-dev
else PATH="$tools:$PATH" sh libraries.sh .venv # without the libraries of NVIDIA. An older installation, the line above, keeps them
fi || fail no-libraries "The libraries were not installed."
rm -rf "$tools/cache"

# --- Ollama ---

step ollama
OLLAMA=http://127.0.0.1:11434/api/version
if answers $OLLAMA; then
  echo "Ollama is here already"
elif [ -n "$mac" ]; then
  app=''
  for place in /Applications "$HOME/Applications"; do [ -n "$app" ] || [ ! -d "$place/Ollama.app" ] || app=$place/Ollama.app; done
  if [ -z "$app" ]; then
    get https://ollama.com/download/Ollama-darwin.zip "$tools/ollama.zip"
    rm -rf "$tools/ollama" && ditto -xk "$tools/ollama.zip" "$tools/ollama"
    codesign --verify --deep --strict "$tools/ollama/Ollama.app" \
      && codesign -dv "$tools/ollama/Ollama.app" 2>&1 | grep -q "^TeamIdentifier=$OLLAMA_TEAM\$" || fail no-ollama "The signature of Ollama is wrong."
    place=/Applications; [ -w $place ] || place=$HOME/Applications
    mkdir -p "$place" && mv "$tools/ollama/Ollama.app" "$place/" && app=$place/Ollama.app
    rm -rf "$tools/ollama" "$tools/ollama.zip"
  fi
  open -gj "$app"
else
  if ! command -v ollama > /dev/null; then
    get https://ollama.com/install.sh "$tools/ollama-install.sh"
    sh "$tools/ollama-install.sh" || fail no-ollama "Ollama was not installed."
    rm -f "$tools/ollama-install.sh"
    # The recommended model was measured like this: with the whole talk it takes 10 GB of a card with 12
    sudo mkdir -p /etc/systemd/system/ollama.service.d
    printf '[Service]\nEnvironment="%s"\nEnvironment="%s"\nEnvironment="%s"\n' OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_CONTEXT_LENGTH=32768 \
      | sudo tee /etc/systemd/system/ollama.service.d/ledgewick.conf > /dev/null
    sudo systemctl daemon-reload
    sudo systemctl restart ollama
  fi
  answers $OLLAMA || sudo systemctl start ollama || true
fi
wait_for $OLLAMA 90 || fail no-ollama "Ollama does not answer."

# --- The models, the address, the service ---

LEDGEWICK_PROGRESS=1 .venv/bin/python manage.py setup --yes --service --address "$address" $models || fail not-set-up "The server was not set up."
if [ -z "$mac" ] && [ -n "$client" ] && sudo ufw status 2>/dev/null | grep -q '^Status: active'; then
  sudo ufw allow from "$client" to any port $PORT proto tcp comment 'Ledgewick, the app' || true
fi
step start
scheme=http; [ $address = 127.0.0.1 ] || scheme=https
wait_for $scheme://127.0.0.1:$PORT/setup 240 || fail not-started "The server does not answer. What it says: $([ -n "$mac" ] && echo "$server/logs/service.log" || echo 'journalctl -u ledgewick -n 50')"
echo "@code $(.venv/bin/python manage.py code)"
step done
