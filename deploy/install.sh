#!/usr/bin/env bash
# Install or update sloppyhugs as a systemd service. Safe to run again.
#   sudo deploy/install.sh https://hugs.example.com
# Works from any folder. A checkout in /opt/sloppyhugs is run in place, any other is copied there.
set -euo pipefail

die() { echo "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run this with sudo."
source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
app_dir=/opt/sloppyhugs
env_file=/etc/sloppyhugs.env
url=${1:-}
[[ -f $source_dir/src/main.js ]] || die "$source_dir/src is missing. In a git checkout, restore it with: git checkout -- src"
if [[ -z $url && ! -f $env_file ]]; then
  die "Usage: sudo deploy/install.sh https://hugs.example.com"
fi
if [[ -n $url && ! $url =~ ^https?://[A-Za-z0-9.:-]+/?$ ]]; then
  die "The address must look like https://hugs.example.com, with no path."
fi

# The service cannot see /home or /root, where nvm installs node.
node=$(command -v node || true)
[[ -n $node ]] && node=$(readlink -f "$node")
if [[ -z $node || $node == /home/* || $node == /root/* ]]; then
  die "No system-wide node found. If yours comes from nvm, run this as your own user, then try again:
  sudo install -m 755 \"\$(command -v node)\" /usr/local/bin/node"
fi
major=$("$node" -p 'process.versions.node.split(".")[0]')
(( major >= 24 )) || die "Node 24 or newer is needed, but $node is version $major."

id hugs &>/dev/null || useradd --system --user-group --home-dir /var/lib/sloppyhugs --shell /usr/sbin/nologin hugs

install -d -m 755 "$app_dir"
if [[ $source_dir != "$(readlink -f "$app_dir")" ]]; then
  # Copy first and swap after, so a failed copy leaves the old version in place.
  rm -rf "$app_dir/src.new"
  cp -r "$source_dir/src" "$app_dir/src.new"
  cp "$source_dir/package.json" "$app_dir/package.json"
  chown -R root:root "$app_dir/src.new" "$app_dir/package.json"
  rm -rf "$app_dir/src"
  mv "$app_dir/src.new" "$app_dir/src"
fi
chmod -R u=rwX,go=rX "$app_dir/src" "$app_dir/package.json"

if [[ ! -f $env_file ]]; then
  cat > "$env_file" <<ENV
HUGS_PUBLIC_URL=$url
HUGS_DB=/var/lib/sloppyhugs/hugs.db
HUGS_HOST=127.0.0.1
HUGS_PORT=8787
HUGS_TRUST_PROXY=1
HUGS_LIVE_IDLE=180
ENV
elif [[ -n $url ]]; then
  sed -i "s|^HUGS_PUBLIC_URL=.*|HUGS_PUBLIC_URL=$url|" "$env_file"
fi
chmod 644 "$env_file"

cat > /usr/local/bin/hugs-set-password <<WRAPPER
#!/bin/sh
# Set the sloppyhugs admin password.
set -a
. $env_file
exec runuser -u hugs -- "$node" --disable-warning=ExperimentalWarning $app_dir/src/main.js set-password
WRAPPER
chmod 755 /usr/local/bin/hugs-set-password

sed "s|@NODE@|$node|" "$source_dir/deploy/sloppyhugs.service" > /etc/systemd/system/sloppyhugs.service
systemctl daemon-reload
systemctl enable --quiet sloppyhugs
systemctl restart sloppyhugs

port=$(sed -n 's/^HUGS_PORT=//p' "$env_file")
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if "$node" -e "fetch('http://127.0.0.1:$port/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; then
    echo "sloppyhugs is running on 127.0.0.1:$port."
    echo "Next: sudo hugs-set-password, then point your web server at it (see README.md)."
    exit 0
  fi
  sleep 0.5
done
die "The service did not start. See: journalctl -u sloppyhugs -n 50"
