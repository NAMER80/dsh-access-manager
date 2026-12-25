# dsh-access-manager

> ⚠️ **Warning**: This project is largely built through vibe coding (AI-assisted development), has not undergone professional security review, and has not been thoroughly tested across devices or platforms. It controls the entrance to a system with remote command execution capabilities (DSH). Do not use it with important data, in production, or exposed to the public internet without your own testing and risk acceptance. See [`SECURITY.md`](SECURITY.md).

## In one sentence

**Put a "front door" on your DeepSeek Harness web UI: so you can safely reach your DSH from a phone or the internet, instead of exposing DSH directly.**

DSH listens on `127.0.0.1` by default — its web UI is only reachable from the local machine. To use it from a phone you either change `--host 0.0.0.0` (no access control at all) or build tunnels and auth yourself. This plugin turns that into a switch: **it runs a reverse proxy in front of DSH. All external traffic passes through it first (login + IP allow/deny + roles + audit), and only then reaches DSH.**

```
Phone / internet
   │
   ▼
Tunnel (tailscale / cloudflared / frp, optional)   ← remote/public entry
   │
   ▼
Reverse proxy lib/proxy.js (0.0.0.0:8080)         ← login, IP ACL, roles, audit
   │
   ▼
DSH (127.0.0.1:3080, never directly exposed)
```

## What it does

### 1. LAN access (phone at home)

Click "Enable LAN access" in Settings → Access Manager. The phone opens `http://<computer-IP>:8080` on the same Wi-Fi and must log in first.

- Detects the machine's IPs and shows them in the panel
- Optional fixed hostname (e.g. the computer name)
- One-click Windows firewall rule

### 2. Remote access (away from home)

Enable a tunnel in the same panel. Three backends:

| Backend | Best for | URL |
|---|---|---|
| **tailscale** | Personal devices, easiest | `https://<machine>.ts.net` (serve = tailnet only, Funnel = public) |
| **cloudflared** | No-account quick tunnel | `https://xxx.trycloudflare.com` (random); Named Tunnel for a fixed domain |
| **frp** | Self-hosted VPS/NAS | `http://<server>:<remote-port>` or a custom domain (HTTP/HTTPS vhost) |

Tunnels always point at the reverse proxy — login and permissions are never bypassed.

### 3. Multi-user and roles

- Login page + cookie session (7 days), much better than Basic Auth popups on mobile
- Three roles: `admin` full control / `user` sessions but no settings / `viewer` read-only
- Passwords stored as scrypt salted hashes; the panel only echoes usernames and roles

### 4. Read-only share links

Generate a time-limited link so someone without an account can **view** DSH. Sending, creating, deleting, renaming, etc. all get 403. Good for showing a session/workspace to others.

### 5. Tool allow/deny lists

Restrict which tools DSH may use (e.g. only `read` / `edit`). Denied calls are written to the audit log.

### 6. Audit log

Logins, denials, config changes, share creation/revocation are appended to a JSONL log — you can trace "who did what from which IP, when".

## Quick start

Prerequisites: Node ≥ 20, an existing `dsh web` profile.

```sh
# Install (local development uses link; restart DSH after code changes)
npx @deepseek-ai/dsh plugin --profile web add ./dsh-access-manager
```

Restart `dsh web`, open the web UI → Settings → Access Manager:

1. "LAN access" → enable → phone opens the shown address on the same Wi-Fi
2. Need remote access → "Remote tunnel" → pick a backend → enable → phone opens the tunnel URL
3. Need sharing → "Read-only share links" → enter a session ID → create → copy the link

## Docs

| Doc | Contents |
|---|---|
| [`README.md`](README.md) | 中文说明 |
| [`DESIGN.md`](DESIGN.md) | Architecture, roadmap, key decisions |
| [`UI_DESIGN.md`](UI_DESIGN.md) | UI design conventions |
| [`SECURITY.md`](SECURITY.md) | Security model, known limitations, risk warning (English: [`SECURITY.en.md`](SECURITY.en.md)) |
| [`CHANGELOG.md`](CHANGELOG.md) | Version history |

## frp self-hosted deployment (VPS/NAS)

In the panel choose the frp backend, fill in server/token/domain, then click "Generate frps server config":

1. Put the generated `frps.toml` (frp 0.52+) and this `docker-compose.yml` on the server:
   ```yaml
   services:
     frps:
       image: snowdreamtech/frps:latest
       restart: unless-stopped
       network_mode: host
       volumes:
         - ./frps.toml:/etc/frp/frps.toml
   ```
2. `docker compose up -d`.
3. **Open the ports** (some cloud providers like Vultr only allow port 22 until a firewall is enabled):
   ```bash
   ufw allow 22/tcp
   ufw allow 7000/tcp      # bindPort
   ufw allow 8080/tcp      # HTTP vhost
   ufw allow 8443/tcp      # HTTPS vhost
   ufw --force enable
   ```
4. Back in the panel, enable the tunnel and open the shown URL on the phone.

> No domain? Use TCP mode: fill in a remote port and visit `http://<server>:<remote-port>`.
> Direct connections from mainland China to overseas VPS can be very slow (Vultr Tokyo measured <0.1MB/s). Prefer CN2 GIA / Hong Kong routes or your own optimized line.

## Directory layout

```
dsh-access-manager/
├── lib/
│   ├── index.js        # host half: /access/api routes, settings, proxy/tunnel state machines, audit
│   ├── client.js       # browser half: Settings → Access Manager panel
│   ├── proxy.js        # reverse proxy child: HTTP/WebSocket forwarding + IP ACL + auth + roles
│   └── tunnels.js      # tunnel backends: cloudflared / tailscale / frp
├── tests/              # offline smoke tests (host + proxy)
├── cordis.patch.yml    # bundle layer: inserts the plugin row into the web profile
└── package.json        # dual-face (host + client) package
```
