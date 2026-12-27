#!/bin/sh
# Keeps the panel running: restarts it if it stops and when a new version is pushed to GitHub.
cd "$(dirname "$0")" || exit 1
LOG=/root/panel.log
command -v unzip >/dev/null || { apt-get update && apt-get install -y unzip; }

# start again by itself when a terminal opens after a server restart
grep -q '# panel-autostart' /root/.bashrc 2>/dev/null ||
  echo "tmux has-session -t panel 2>/dev/null || tmux new -d -s panel 'sh $PWD/run.sh' # panel-autostart" >> /root/.bashrc

tunnel() {
  tmux has-session -t tunnel 2>/dev/null && return
  CF=$(command -v cloudflared || echo /root/cloudflared)
  [ -x "$CF" ] || { curl -fL -o "$CF" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x "$CF"; } || return
  : > /root/tunnel.log
  tmux new -d -s tunnel "$CF tunnel --url http://localhost:3000 2>&1 | tee /root/tunnel.log"
  sleep 15
  URL=$(grep -o 'https://[a-z0-9]*-[a-z0-9-]*\.trycloudflare\.com' /root/tunnel.log | head -1)
  [ -n "$URL" ] || return
  sed -i '/^PANEL_URL=/d' .env && printf '\nPANEL_URL=%s\n' "$URL" >> .env
}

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
    timeout 60 git pull -q --ff-only 2>>$LOG && node --check panel.js 2>>$LOG && { echo 'new version, restarting' >> $LOG; kill $pid; break; }
  done
  wait $pid 2>/dev/null
  sleep 5
done
