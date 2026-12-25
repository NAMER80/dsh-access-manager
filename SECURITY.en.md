# Security

> ⚠️ **Important warning**
>
> This project is largely built through **vibe coding (AI-assisted development)**, has not undergone professional security review, and has not been thoroughly tested across devices or platforms. It controls the entrance to a system with remote command execution capabilities (DSH) — any flaw in authentication, ACLs, sessions, or tunnels could lead to full compromise of the host machine.
>
> Before using this plugin with important data, in production, or exposed to the public internet, you must:
> 1. Test it yourself in an isolated environment;
> 2. Have someone with security experience review the code;
> 3. Use it only on trusted networks or in scenarios whose risks you fully understand.
>
> The author is not responsible for any loss caused by using this plugin. Use it privately and at your own risk.

## What this plugin is

`dsh-access-manager` is the access-control layer in front of the DeepSeek Harness web GUI. It does not provide RCE itself, but it **decides who can reach the RCE entry point**, so its security assumptions must be explicit.

## Protections it provides

- The reverse proxy is the only supported path to DSH from outside; DSH stays on `127.0.0.1`.
- IP allow/deny lists (CIDR, deny wins).
- Multi-user accounts with scrypt salted hashes; login rate limiting (10 failures/minute, counting only wrong-credential attempts).
- Login page + HttpOnly cookie session (7 days, logout invalidates immediately); Basic Auth for API compatibility.
- Role-based permissions: admin / user / viewer (write methods are blocked per role; `/access/*` management endpoints are admin-only).
- Read-only share links: an explicit read-method allowlist; every other POST gets 403.
- Audit log (append-only JSONL).
- Tunnels (tailscale/cloudflared/frp) always point at the reverse proxy, never directly at DSH.
- Proxy child config (password hashes / share tokens) is passed via a 0600 temp file, never in process argv.

## Known limitations and gaps

- **CSRF**: session cookies use `SameSite=Lax`, which blocks most cross-site POSTs, but there is no CSRF token. If cookies are ever relaxed to `SameSite=None`, CSRF protection must be added.
- **Plain HTTP**: on LAN and frp TCP mode, passwords and content may travel in plaintext. Acceptable on a trusted LAN; for public access use TLS-terminating paths (tailscale Funnel, cloudflared, frp HTTPS vhost).
- **Share-link granularity**: read-only applies to the entire web UI, not to a single session (would require DSH core support).
- **Audit integrity**: the audit file is append-only but not signed; anyone with filesystem access can tamper with it.
- **Basic Auth**: API-compatibility channel; the password is base64-encoded, not encrypted. Prefer the login page in browsers and use Basic Auth only on trusted networks.
- **IP ACL through tunnels**: tunnel traffic appears as `127.0.0.1` at the proxy, so deny rules against public IPs do not work for tunneled traffic; rely on account auth for tunnels.
- **DSH trust fence**: the proxy rewrites Host to loopback to pass DSH's `/api` trust fence, so the fence does not add extra protection for proxied traffic — the plugin enforces admin-only on `/access/*` at the proxy layer itself.

## Verified against deepseek-harness source

- The WebSocket downlinks are read-only: the DSH host (`websocket-downlink.ts`) closes the socket with `1008 'downlink only'` if a client sends a message, so share/viewer WebSockets cannot send RPC in reverse.
- DSH's `/api` fetch handler rejects path/body method mismatches with 400, so a "read path + write body" confusion is not exploitable.

## Reporting security issues

This repository may be public, but it is a personal project. If you find a security issue, please contact the author directly, or open a private advisory if GitHub supports it for the repository.
