#!/bin/sh
# Keeps the panel running: restarts it if it stops and when a new version is pushed to GitHub.
cd "$(dirname "$0")" || exit 1
LOG=/root/panel.log
command -v unzip >/dev/null || { apt-get update && apt-get install -y unzip; }

# start again by itself when a terminal opens after a server restart
grep -q '# panel-autostart' /root/.bashrc 2>/dev/null ||
  echo "tmux has-session -t panel 2>/dev/null || tmux new -d -s panel 'sh $PWD/run.sh' # panel-autostart" >> /root/.bashrc

tunnel() {
  CF=$(command -v cloudflared || echo /root/cloudflared)
  if ! tmux has-session -t tunnel 2>/dev/null; then
    [ -x "$CF" ] || { curl -fL -o "$CF" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x "$CF"; } || return
    : > /root/tunnel.log
    tmux new -d -s tunnel "$CF tunnel --url http://localhost:3000 2>&1 | tee /root/tunnel.log"
  fi
  # wait for the link, also when the tunnel was already running, and always save it for the bot
  URL=
  for i in $(seq 30); do
    URL=$(grep -o 'https://[a-z0-9]*-[a-z0-9-]*\.trycloudflare\.com' /root/tunnel.log 2>/dev/null | head -1)
    [ -n "$URL" ] && break
    sleep 2
  done
  [ -n "$URL" ] || { echo 'tunnel link not found, see /root/tunnel.log' >> $LOG; tmux kill-session -t tunnel; return 1; }
  sed -i '/^PANEL_URL=/d' .env && printf '\nPANEL_URL=%s\n' "$URL" >> .env
}

# uv and the default Python; other Node/Python versions are fetched when a panel picks them; kept outside the /root volume and installed again after a redeploy
pythons() {
  command -v uv >/dev/null || { curl -fsSL https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz | tar -xzf - -C /tmp && cp /tmp/uv-x86_64-unknown-linux-gnu/uv /usr/local/bin/uv; } || return
  UV_PYTHON_INSTALL_DIR=/opt/pythons UV_CACHE_DIR=/tmp/uv-cache uv python install 3.12 && chmod -R a+rX /opt/pythons && echo "python ready"
}
pythons > /root/python.log 2>&1 &

pid=
trap '[ -n "$pid" ] && kill $pid 2>/dev/null; exit 0' INT TERM HUP

while true; do
  tunnel
  [ "$(wc -c < $LOG 2>/dev/null || echo 0)" -gt 1000000 ] && : > $LOG
  node --dns-result-order=ipv4first --no-network-family-autoselection panel.js >> $LOG 2>&1 &
  pid=$!
  while kill -0 $pid 2>/dev/null; do
    sleep 60 & wait $!
    tmux has-session -t tunnel 2>/dev/null || { kill $pid; break; }
    timeout 60 git fetch -q 2>>$LOG || continue
    [ "$(git rev-list --count HEAD..@{u} 2>/dev/null || echo 0)" -gt 0 ] || continue
    timeout 60 git pull -q --ff-only 2>>$LOG && node --check panel.js 2>>$LOG && { echo 'new version, restarting' >> $LOG; kill $pid; wait $pid; exec sh "$PWD/run.sh"; }
  done
  wait $pid 2>/dev/null
  sleep 5
done
