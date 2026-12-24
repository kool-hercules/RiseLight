# RiseLight's own LiveKit server

One small Linux machine running two containers: LiveKit, and Caddy for
certificates and port 443. Why, what it costs and how to move over:
[docs/self-hosted-livekit.md](../../docs/self-hosted-livekit.md).

## Set up a server

```sh
brew install doctl
./server.sh login     # opens the browser; asks for no more access than it needs
./server.sh create
```

That makes one $6 a month DigitalOcean server in San Francisco (it refuses if
the price is higher, or if the server exists), puts a firewall in front of it
first, and runs `bootstrap.sh` on first boot: Docker, security updates and restarts around noon,
swap, certificates, a watchdog, and a key pair made on the server that is never
printed. The login is an SSH key in `~/.ssh`, on that Mac only.

| Port open | For |
|---|---|
| TCP 22, from your address only | looking after it. Run `./server.sh allow-me` when your address changes |
| TCP 80 | getting certificates |
| TCP 443 | app connections, and media (TURN over TLS) on networks that only allow web traffic |
| UDP 443 | TURN over UDP |
| TCP 7881 | media when UDP is blocked |
| UDP 50000-60000 | media, the normal path |

It starts with temporary names. Point two DNS names at its address, then
`./server.sh names live.example.com turn.example.com`.

**Another host:** open the same ports, copy this folder (without `lab/`) to
`/opt/riselight-livekit` on Ubuntu 24.04, and run `bootstrap.sh` as root.

There is nothing to back up: a lost server is replaced with `create`, and the
app gets the new settings from `./server.sh app-keys FILE`.

## Look after it

- **Check:** `./server.sh check` shows health, certificates, memory and disk.
- **Update:** on the server, change the version in `compose.yaml`, then `./update.sh`, in the
  daytime. Everyone drops for a few seconds and returns by themselves.
- **Go back:** undo the version change and run `./update.sh` again.
- **Never** use plain `docker compose up` to apply a change: phones take
  several times longer to come back than with `update.sh`.
- **Logs:** `docker compose logs --since 1h livekit`

[lab/](lab/README.md) tests this same setup on one computer.
