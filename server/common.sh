# What install.sh and update.sh both need. Lines that begin with @ are for the app, src/servers.ts there knows every word after them.
# They set: top, the folder above the one of the server; password, not empty if it is the first line of the input.
UV=0.14.0
tools=$top/tools mac='' ask=''

step() { echo "@step $1"; }
fail() { echo "@problem $1"; echo "$2"; exit 1; }
get() { curl -fL --retry 3 --connect-timeout 20 --no-progress-meter -o "$2" "$1" || fail no-internet "Could not download $1"; }

known_computer() {
  [ -z "$password" ] || { IFS= read -r LEDGEWICK_SUDO_PASSWORD || true; export LEDGEWICK_SUDO_PASSWORD; }
  [ "$(id -u)" != 0 ] || fail root "Run it as an ordinary user who may use sudo: the server must not have the rights of root."
  case $(uname -sm) in
    'Darwin arm64') mac=yes ;;
    'Linux x86_64' | 'Linux aarch64') ;;
    *) fail unsupported "$(uname -sm): only a Mac with Apple Silicon and Linux on a 64-bit processor can do it." ;;
  esac
}

# Only Linux needs it. Whoever calls it calls forget_password at the end
may_use_sudo() {
  [ -d /run/systemd/system ] || fail unsupported "There is no systemd here."
  sudo=$(command -v sudo) || fail no-sudo "There is no sudo here."
  if ! sudo -n true 2>/dev/null; then
    if [ -n "${LEDGEWICK_SUDO_PASSWORD:-}" ]; then
      # Everything below, the installer of Ollama too, calls this sudo. It asks a script, and the script knows the password only
      # from the environment
      ask=$(mktemp -d)
      printf '#!/bin/sh\nprintf "%%s\\n" "$LEDGEWICK_SUDO_PASSWORD"\n' > "$ask/ask"
      printf '#!/bin/sh\nexec %s -A "$@"\n' "$sudo" > "$ask/sudo"
      chmod 700 "$ask/ask" "$ask/sudo"
      SUDO_ASKPASS=$ask/ask PATH=$ask:$PATH
      export SUDO_ASKPASS PATH
      sudo true 2>/dev/null || fail wrong-password "sudo does not take this password, or this user may not use it."
    elif [ -t 0 ]; then
      sudo true || fail no-sudo "This user may not use sudo."
    else
      fail needs-password "sudo asks for a password."
    fi
  fi
}
forget_password() { [ -z "$ask" ] || rm -rf "$ask"; }

# Python and the libraries of uv.lock into .venv of the present folder, what is there already stays
bring_libraries() {
  mkdir -p "$tools"
  if [ "$("$tools/uv" --version 2>/dev/null | cut -d' ' -f2)" != $UV ]; then
    get https://astral.sh/uv/$UV/install.sh "$tools/uv-install.sh"
    UV_UNMANAGED_INSTALL=$tools sh "$tools/uv-install.sh" || fail no-tools "uv was not installed."
    rm -f "$tools/uv-install.sh"
  fi
  export UV_PYTHON_INSTALL_DIR="$tools/python" UV_CACHE_DIR="$tools/cache" UV_PYTHON_PREFERENCE=only-managed
  if [ -n "$mac" ] || [ -d .venv/lib/python3.12/site-packages/nvidia ]; then "$tools/uv" sync --frozen --no-dev
  else PATH="$tools:$PATH" sh libraries.sh .venv # without the libraries of NVIDIA. An older installation, the line above, keeps them
  fi || fail no-libraries "The libraries were not installed."
  rm -rf "$tools/cache"
}
