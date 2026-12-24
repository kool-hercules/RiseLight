# Runs inside the browser containers (Dockerfile).
set -euo pipefail
ca=/lab/caddy/pki/authorities/local/root.crt
until [ -s "$ca" ]; do sleep 0.5; done

# Chromium reads trusted authorities from here, for TURN over TLS as well.
mkdir -p "$HOME/.pki/nssdb"
certutil -N -d "sql:$HOME/.pki/nssdb" --empty-password 2>/dev/null || true
certutil -A -d "sql:$HOME/.pki/nssdb" -t C,, -n lab -i "$ca"

if [ "$ROLE" = hotel ]; then
  iptables -A OUTPUT -o lo -j ACCEPT
  iptables -A OUTPUT -p udp --dport 53 -d 127.0.0.11 -j ACCEPT
  iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -A OUTPUT -p tcp -m multiport --dports 443,4310 -j ACCEPT
  iptables -A OUTPUT -j DROP
else
  node /lab/api.mjs &
fi
exec node /browser.cjs
