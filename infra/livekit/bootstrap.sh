#!/usr/bin/env bash
# Turns a fresh Ubuntu 24.04 machine into RiseLight's media server. server.sh
# sends this folder to a new server and runs it on first boot; it is safe to
# run again. Prints no keys: they are made here and stay in .env.
set -euo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive
# Updates and restarts happen in the daytime by this clock.
TIME_ZONE="${TIME_ZONE:-America/Denver}"

echo '== System'
timedatectl set-timezone "$TIME_ZONE"
if ! swapon --show | grep -q . && [ ! -e /swapfile ]; then
  # Room for updates on a 1 GB machine.
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null
  swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab || echo 'No swap here; carrying on.'
fi
# LiveKit asks for bigger UDP buffers than Ubuntu's default.
echo 'net.core.rmem_max = 5000000
net.core.wmem_max = 5000000' > /etc/sysctl.d/90-livekit.conf
sysctl --quiet --load /etc/sysctl.d/90-livekit.conf || true
mkdir -p /etc/ssh/sshd_config.d
echo 'PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password' > /etc/ssh/sshd_config.d/00-riselight.conf
systemctl try-reload-or-restart ssh.service 2>/dev/null || true

echo '== Docker and automatic security updates'
# Containers keep running while Docker itself is updated.
mkdir -p /etc/docker
echo '{ "live-restore": true }' > /etc/docker/daemon.json
# The machine may still be busy with its own first-boot updates.
apt-get -o DPkg::Lock::Timeout=300 -qq update
apt-get -o DPkg::Lock::Timeout=300 -qq install -y docker.io docker-compose-v2 unattended-upgrades cron curl openssl >/dev/null
echo 'APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "12:00";' > /etc/apt/apt.conf.d/52riselight
mkdir -p /etc/systemd/system/apt-daily-upgrade.timer.d
echo '[Timer]
OnCalendar=
OnCalendar=*-*-* 11:00
RandomizedDelaySec=15m
Persistent=false' > /etc/systemd/system/apt-daily-upgrade.timer.d/daytime.conf
systemctl daemon-reload
systemctl enable --now docker cron unattended-upgrades apt-daily-upgrade.timer >/dev/null 2>&1

echo '== Names and keys'
if [ ! -f .env ]; then
  # Without a domain yet: names that lead to this machine's own address.
  address="$(curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address || hostname -I | awk '{print $1}')"
  (
    umask 077
    {
      echo "LIVEKIT_DOMAIN=${LIVEKIT_DOMAIN:-live.${address//./-}.sslip.io}"
      echo "TURN_DOMAIN=${TURN_DOMAIN:-turn.${address//./-}.sslip.io}"
      echo "LIVEKIT_API_KEY=RL$(openssl rand -hex 8)"
      echo "LIVEKIT_API_SECRET=$(openssl rand -hex 32)"
      [ -z "${TLS_ISSUER:-}" ] || echo "TLS_ISSUER=$TLS_ISSUER"
    } > .env.new
    mv .env.new .env
  )
fi
chmod 600 .env

echo '== Watchdog'
echo "* * * * * root $PWD/watchdog.sh" > /etc/cron.d/riselight-watchdog
chmod 644 /etc/cron.d/riselight-watchdog

echo '== Start'
docker compose pull --quiet
docker compose up --detach --wait --wait-timeout 120
touch .ready
echo 'Ready.'
