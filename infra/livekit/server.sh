#!/usr/bin/env bash
# Creates and reaches RiseLight's media server from the owner's Mac.
#
#   ./server.sh login                  sign in through the browser, with only the access needed
#   ./server.sh create                 one $6 server in San Francisco, set up and firewalled
#   ./server.sh allow-me               let this network's address in for SSH (it changes)
#   ./server.sh check                  is it healthy, is the certificate real, how full is it
#   ./server.sh names LIVE TURN        use a real domain instead of the temporary names
#   ./server.sh app-keys FILE          save the three settings the app needs, without showing them
#   ./server.sh ssh [COMMAND]
#
# Needs doctl (brew install doctl).
set -euo pipefail
cd "$(dirname "$0")"

NAME=riselight-livekit
REGION=sfo3
SIZE=s-1vcpu-1gb
IMAGE=ubuntu-24-04-x64
MAX_MONTHLY=6
FOLDER=/opt/riselight-livekit
KEY="${RISELIGHT_SSH_KEY:-$HOME/.ssh/riselight_livekit}"
KNOWN_HOSTS="$KEY.known_hosts"

# Always this sign-in, never another DigitalOcean account's.
doctl() { command doctl --context "$NAME" "$@"; }
fail() { echo "$*" >&2; exit 1; }
droplet() { doctl compute droplet list --format ID,Name,PublicIPv4 --no-header | awk -v name="$NAME" -v field="$1" '$2 == name { print $field }'; }
address() {
  local ip
  ip="$(droplet 3)"
  [ -n "$ip" ] || fail "There is no server named $NAME."
  echo "$ip"
}
remote() { ssh -i "$KEY" -o IdentitiesOnly=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$KNOWN_HOSTS" "root@$(address)" "$@"; }
my_address() { curl -4 -fsS --max-time 10 https://checkip.amazonaws.com | tr -d '\n'; }

firewall() {
  local inbound outbound id any='address:0.0.0.0/0,address:::/0'
  inbound="protocol:tcp,ports:22,address:$(my_address)/32"
  inbound+=" protocol:tcp,ports:80,$any protocol:tcp,ports:443,$any protocol:udp,ports:443,$any"
  inbound+=" protocol:tcp,ports:7881,$any protocol:udp,ports:50000-60000,$any protocol:icmp,$any"
  outbound="protocol:tcp,ports:all,$any protocol:udp,ports:all,$any protocol:icmp,$any"
  id="$(doctl compute firewall list --format ID,Name --no-header | awk -v name="$NAME" '$2 == name { print $1 }')"
  if [ -n "$id" ]; then
    doctl compute firewall update "$id" --name "$NAME" --tag-names "$NAME" --inbound-rules "$inbound" --outbound-rules "$outbound" >/dev/null
  else
    doctl compute firewall create --name "$NAME" --tag-names "$NAME" --inbound-rules "$inbound" --outbound-rules "$outbound" >/dev/null
  fi
}

# This folder, unpacked and run on first boot. It holds no secrets, because
# anything on the server can read it.
first_boot() {
  echo '#!/bin/bash'
  echo "mkdir -p $FOLDER && base64 -d <<'FILES' | tar -xz --no-same-owner -C $FOLDER"
  COPYFILE_DISABLE=1 tar --no-xattrs -cz compose.yaml bootstrap.sh update.sh watchdog.sh | base64
  echo 'FILES'
  echo "$FOLDER/bootstrap.sh > /var/log/riselight-bootstrap.log 2>&1"
}

create() {
  [ -z "$(droplet 1)" ] || fail "A server named $NAME already exists."
  local price key user_data
  price="$(doctl compute size list --format Slug,PriceMonthly --no-header | awk -v size="$SIZE" '$1 == size { print $2 }')"
  [ -n "$price" ] || fail "DigitalOcean doesn't list $SIZE."
  awk -v price="$price" -v max="$MAX_MONTHLY" 'BEGIN { exit !(price + 0 <= max) }' || fail "$SIZE now costs \$$price a month, more than the \$$MAX_MONTHLY approved."
  if [ ! -f "$KEY" ]; then
    (umask 077; ssh-keygen -q -t ed25519 -N '' -C "$NAME" -f "$KEY")
  fi
  key="$(ssh-keygen -l -E md5 -f "$KEY.pub" | awk '{ sub("MD5:", "", $2); print $2 }')"
  doctl compute ssh-key get "$key" >/dev/null 2>&1 || doctl compute ssh-key import "$NAME" --public-key-file "$KEY.pub" >/dev/null
  # The firewall goes first and finds the server by its tag, so the server is
  # never open, not even while it starts.
  doctl compute tag create "$NAME" >/dev/null 2>&1 || true
  firewall
  user_data="$(mktemp)"
  first_boot > "$user_data"
  doctl compute droplet create "$NAME" --region "$REGION" --size "$SIZE" --image "$IMAGE" --ssh-keys "$key" \
    --tag-name "$NAME" --user-data-file "$user_data" --wait >/dev/null
  rm -f "$user_data"
  echo "Created: \$$price a month. Setting itself up, about five minutes."
  for _ in $(seq 60); do
    if remote "test -f $FOLDER/.ready" 2>/dev/null; then check; return; fi
    sleep 10
  done
  fail 'Not ready after ten minutes. Look at: ./server.sh ssh tail -30 /var/log/riselight-bootstrap.log'
}

setting() { remote "sed -n 's/^$1=//p' $FOLDER/.env"; }

check() {
  local live turn name
  live="$(setting LIVEKIT_DOMAIN)"
  turn="$(setting TURN_DOMAIN)"
  echo "https://$live answers: $(curl -sS --max-time 10 "https://$live/" || true)"
  for name in "$live" "$turn"; do
    echo "$name certificate: $(echo | openssl s_client -connect "$name:443" -servername "$name" -verify_return_error 2>/dev/null | openssl x509 -noout -issuer -enddate 2>/dev/null | tr '\n' ' ' || true)"
  done
  remote "cd $FOLDER && docker compose ps --format '{{.Service}}: {{.Status}}'; free -m | awk '/Mem/ { print \"memory used: \" \$3 \" of \" \$2 \" MB\" }'; df -h / | awk 'NR == 2 { print \"disk used: \" \$5 }'; uptime"
}

names() {
  [ $# -eq 2 ] || fail 'Usage: ./server.sh names live.example.com turn.example.com'
  local name ip
  ip="$(address)"
  for name in "$1" "$2"; do
    [[ "$name" =~ ^[a-z0-9.-]+$ ]] || fail "$name is not a host name."
    dig +short "$name" A | grep -qxF "$ip" || fail "$name doesn't lead to $ip yet."
  done
  remote "cd $FOLDER && sed -i -e 's/^LIVEKIT_DOMAIN=.*/LIVEKIT_DOMAIN=$1/' -e 's/^TURN_DOMAIN=.*/TURN_DOMAIN=$2/' .env && ./update.sh >/dev/null 2>&1"
  sleep 20
  check
}

app_keys() {
  [ $# -eq 1 ] || fail 'Usage: ./server.sh app-keys FILE'
  (umask 077; remote "sed -n -e 's/^LIVEKIT_DOMAIN=/LIVEKIT_URL=wss:\/\//p' -e '/^LIVEKIT_API_/p' $FOLDER/.env" > "$1")
  chmod 600 "$1"
  echo "Saved to $1, readable only by you. Delete it when you are done."
}

# Enough to create and find a server, but not to delete anything or see bills.
login() {
  doctl auth login "$@" --scopes 'account:read actions:read droplet:create droplet:read firewall:create firewall:read firewall:update image:read regions:read sizes:read ssh_key:create ssh_key:read tag:create tag:read'
}

command="${1:-}"
shift || true
case "$command" in
  login) login "$@" ;;
  create) create ;;
  allow-me) firewall; echo 'This network can reach the server by SSH.' ;;
  check) check ;;
  names) names "$@" ;;
  app-keys) app_keys "$@" ;;
  ssh) remote "$@" ;;
  first-boot) first_boot ;;
  *) sed -n '2,13s/^# \{0,1\}//p' server.sh; exit 1 ;;
esac
