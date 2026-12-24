# RiseLight's own LiveKit server

One small Linux machine running two containers: LiveKit, and Caddy for
certificates and port 443. Why, what it costs and how to move over:
[docs/self-hosted-livekit.md](../../docs/self-hosted-livekit.md).

## Set up a server

Needs Ubuntu 24.04 with Docker, and two DNS names pointing at its IP address.

1. Open these ports in the host's firewall, and no others except SSH from your own address:

   | Port | For |
   |---|---|
   | TCP 80 | getting certificates |
   | TCP 443 | app connections, and media (TURN over TLS) on networks that only allow web traffic |
   | UDP 443 | TURN over UDP |
   | TCP 7881 | media when UDP is blocked |
   | UDP 50000-60000 | media, the normal path |

2. Copy this folder (without `lab/`) to `/opt/riselight-livekit`.
3. `cp .env.example .env && chmod 600 .env`, then fill it in.
4. `docker compose up --detach --wait`
5. Add the watchdog to root's crontab: `* * * * * /opt/riselight-livekit/watchdog.sh`
6. Turn on Ubuntu's unattended security updates, with automatic reboot in the daytime.
7. Check: `https://LIVEKIT_DOMAIN/` answers `OK`, and
   `openssl s_client -connect TURN_DOMAIN:443 -servername TURN_DOMAIN` shows a valid certificate.

There is nothing to back up except `.env`.

## Look after it

- **Update:** change the version in `compose.yaml`, then `./update.sh`, in the
  daytime. Everyone drops for a few seconds and returns by themselves.
- **Go back:** undo the version change and run `./update.sh` again.
- **Never** use plain `docker compose up` to apply a change: phones take
  several times longer to come back than with `update.sh`.
- **Logs:** `docker compose logs --since 1h livekit`

[lab/](lab/README.md) tests this same setup on one computer.
