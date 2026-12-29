# What this computer is and whether the server is on it already. The app runs it here or through SSH, src/servers.ts reads it
PATH=$PATH:/usr/sbin:/sbin
kind=$(uname -sm)
echo "kind=$kind"
echo "name=$(scutil --get ComputerName 2>/dev/null || hostname)"
echo "user=$(id -u)"
echo "free=$(df -Pk "$HOME" | awk 'NR == 2 { print $4 }')"
case $kind in
  Darwin*)
    echo "system=macOS $(sw_vers -productVersion)"
    echo "chip=$(sysctl -n machdep.cpu.brand_string)"
    echo "memory=$(sysctl -n hw.memsize)"
    server='' # millina: the name before the app was Ledgewick
    for name in ledgewick millina; do
      [ -n "$server" ] || server=$(plutil -extract WorkingDirectory raw "$HOME/Library/LaunchAgents/local.$name.server.plist" 2>/dev/null) || server=''
    done
    ;;
  *)
    echo "system=$(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME")"
    echo "card=$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1)"
    [ -d /run/systemd/system ] || echo 'systemd=no'
    if ! command -v sudo > /dev/null; then echo 'sudo=none'
    elif sudo -n true 2> /dev/null; then echo 'sudo=free'
    else echo 'sudo=password'; fi
    server=''
    for name in ledgewick millina; do
      [ -n "$server" ] || server=$(systemctl show $name.service -p WorkingDirectory --value 2>/dev/null) || server=''
    done
    ;;
esac
if [ -n "$server" ] && [ -x "$server/.venv/bin/python" ]; then
  echo "server=$server"
  echo "address=$(cd "$server" && .venv/bin/python manage.py code 2>/dev/null | tail -n 1)"
fi
