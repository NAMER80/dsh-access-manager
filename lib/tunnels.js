// dsh-access-manager —— 公网隧道后端（DSH 无关、纯函数、可单测）。
//
// 每个后端把公网/远程流量转发到本地前置反代 127.0.0.1:<targetPort>，
// 从而复用反代的 IP ACL + 多用户认证 + 角色（绝不裸奔）。
//
// 后端接口：
//   detect() -> { available, path?, reason? }
//   start(bin, opts) -> TunnelRun
// TunnelRun = { kind:'subprocess'|'daemon', stop(), getUrl() }
//
// 依赖：仅 node:child_process / node:fs / node:os / node:path。

import { spawn, execFile, spawnSync } from "node:child_process"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"

/** 在 PATH 或常见目录里找二进制；返回绝对路径或 null。 */
function findBinary(name, extraDirs = []) {
  const exe = process.platform === "win32" ? `${name}.exe` : name
  const which = process.platform === "win32" ? "where" : "which"
  const byWhich = spawnSync(which, [name], { encoding: "utf8", timeout: 5000, windowsHide: true })
  if (byWhich.status === 0 && byWhich.stdout && byWhich.stdout.trim()) {
    return byWhich.stdout.trim().split(/\r?\n/)[0]
  }
  for (const dir of extraDirs) {
    const candidate = join(dir, exe)
    const r = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true })
    if (r.error === undefined || r.status !== null) return candidate
  }
  return null
}

function platformDirs() {
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files"
    const pfx86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
    const local = process.env.LOCALAPPDATA || ""
    return {
      cloudflared: [join(pf, "cloudflared"), join(pfx86, "cloudflared"), join(local, "cloudflared")],
      tailscale: [join(pf, "Tailscale")],
      frpc: [join(pf, "frp"), join(pfx86, "frp")],
    }
  }
  const home = homedir()
  return {
    cloudflared: [join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"],
    tailscale: ["/Applications/Tailscale.app/Contents/MacOS", "/usr/bin", "/usr/local/bin"],
    frpc: [join(home, ".local", "bin"), "/usr/local/bin"],
  }
}

const DIRS = platformDirs()

/** 一次性命令：execFile + 超时，返回 { ok, stdout, stderr, code }。 */
function run(bin, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, stdout: String(stdout || ""), stderr: String(stderr || err.message || ""), code: err.code })
      else resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || ""), code: 0 })
    })
  })
}

/** 等待子进程退出（stop 用）。 */
function waitExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", () => resolve())
    child.once("error", () => resolve())
  })
}

// ── cloudflared（Cloudflare quick tunnel，免账号）───────────────────────────
const cloudflared = {
  id: "cloudflared",
  label: "Cloudflare Tunnel（免账号）",
  installHint: "winget install Cloudflare.cloudflared",
  async detect() {
    const path = findBinary("cloudflared", DIRS.cloudflared)
    return path ? { available: true, path } : { available: false, reason: "未检测到 cloudflared（可运行 winget install Cloudflare.cloudflared）" }
  },
  async start(bin, opts) {
    const targetPort = opts.targetPort || 8080
    const named = opts.cloudflared || {}
    const tunnelName = (named.tunnelName || "").trim()
    const tunnelHostname = (named.hostname || "").trim()
    if (tunnelName) {
      // Named Tunnel：需要用户先 `cloudflared tunnel login` + `cloudflared tunnel create <name>`
      // 并完成 DNS 解析；URL 固定为配置的域名，不再每次换 trycloudflare 随机域名。
      const child = spawn(bin, ["tunnel", "run", tunnelName, "--no-autoupdate", "--loglevel", "info"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      let output = ""
      child.stdout.on("data", (d) => { output += d.toString() })
      child.stderr.on("data", (d) => { output += d.toString() })
      let spawnError = null
      child.on("error", (e) => { spawnError = e })
      return {
        kind: "subprocess",
        handle: child,
        getUrl: async () => (tunnelHostname ? `https://${tunnelHostname}` : null),
        getError: async () => (spawnError ? String(spawnError.message) : output.trim().split("\n").slice(-3).join("\n")),
        stop: async () => {
          if (!child.killed) child.kill()
          await waitExit(child)
        },
      }
    }
    const child = spawn(bin, ["tunnel", "--url", `http://127.0.0.1:${targetPort}`, "--no-autoupdate", "--loglevel", "info"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let output = ""
    let url = null
    const onData = (d) => {
      output += d.toString()
      const m = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
      if (m) url = m[0]
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    let spawnError = null
    child.on("error", (e) => { spawnError = e })
    return {
      kind: "subprocess",
      handle: child,
      getUrl: async () => url,
      getError: async () => (spawnError ? String(spawnError.message) : output.trim().split("\n").slice(-3).join("\n")),
      stop: async () => {
        if (!child.killed) child.kill()
        await waitExit(child)
      },
    }
  },
}

// ── tailscale（tailnet Serve；需已 tailscale up 登录）──────────────────────
const tailscale = {
  id: "tailscale",
  label: "Tailscale Serve（需登录）",
  installHint: "安装 Tailscale 并运行 tailscale up 登录",
  async detect() {
    const path = findBinary("tailscale", DIRS.tailscale)
    if (!path) return { available: false, reason: "未检测到 tailscale" }
    const r = await run(path, ["status", "--json"])
    if (!r.ok) return { available: false, reason: "无法读取 tailscale 状态（服务未启动？）", path }
    try {
      const d = JSON.parse(r.stdout)
      const dns = d.Self && d.Self.DNSName ? String(d.Self.DNSName).replace(/\.$/, "") : ""
      const online = !(d.Self && d.Self.Online === false)
      if (!dns || !online) return { available: false, reason: "Tailscale 未登录（请先 tailscale up）", path }
      return { available: true, path, dnsName: dns }
    } catch {
      return { available: false, reason: "tailscale status 输出异常", path }
    }
  },
  async start(bin, opts) {
    const targetPort = opts.targetPort || 8080
    const funnel = opts.funnel === true
    // Funnel 把 serve 升级为公网 HTTPS（需 tailnet 已开启 Funnel），URL 仍为机器 FQDN。
    const cmd = funnel ? ["funnel", "--bg", `http://127.0.0.1:${targetPort}`] : ["serve", "--bg", `http://127.0.0.1:${targetPort}`]
    const serve = await run(bin, cmd, 20000)
    if (!serve.ok) {
      throw new Error(`tailscale ${funnel ? "funnel" : "serve"} 失败: ${(serve.stderr || serve.stdout).trim().split("\n").slice(-2).join(" / ")}`)
    }
    return {
      kind: "daemon",
      // tailscale serve/funnel 固定使用机器 MagicDNS FQDN，不支持自定义域名（CLI 无 --hostname 参数）。
      getUrl: async () => (opts.dnsName ? `https://${opts.dnsName}` : null),
      getError: async () => (serve.stderr || serve.stdout).trim(),
      stop: async () => {
        // funnel reset 清理 Funnel；serve reset 兜底清理 serve 配置（两者共用一套 serve 配置）。
        if (funnel) await run(bin, ["funnel", "reset"], 20000)
        await run(bin, ["serve", "reset"], 20000)
      },
    }
  },
}

/**
 * 生成 frpc.ini 内容（纯函数，供 start 与配置生成器复用）。
 * @param frpCfg - { server, token, remotePort, tls }
 * @param targetPort - 本地反代端口（127.0.0.1）
 * @param hostname - 自定义域名（空 = TCP 模式；非空 = HTTP/HTTPS vhost）
 * @returns frpc.ini 文本
 */
export function buildFrpIni(frpCfg, targetPort, hostname) {
  const server = String(frpCfg.server || "").trim()
  if (!server.includes(":")) throw new Error("frp 需要配置 frps 服务器 host:port")
  const [serverAddr, serverPort = "7000"] = server.split(":")
  const remotePort = Number(frpCfg.remotePort) || 0
  const tls = frpCfg.tls === true
  const name = (hostname || "").trim()
  const common = [
    "[common]",
    `server_addr = ${serverAddr}`,
    `server_port = ${serverPort}`,
    frpCfg.token ? `token = ${frpCfg.token}` : "",
  ].filter((l) => l !== "")
  const proxy = [
    "",
    "[dsh-web]",
    name ? (tls ? "type = https" : "type = http") : "type = tcp",
    "local_ip = 127.0.0.1",
    `local_port = ${targetPort}`,
    name ? `custom_domains = ${name}` : `remote_port = ${remotePort}`,
  ]
  return [...common, ...proxy].join("\n")
}

/**
 * 生成 frps 服务端配置（纯函数，供 /access/api/frps-config 与测试复用）。
 * @param cfg - { server, token, remotePort, tls, proxyPort, hostname, vhostHttp, vhostHttps }
 * @returns { serverIni, serverToml, dockerCompose, clientIni, note }
 */
export function buildFrpsConfig(cfg) {
  const server = String(cfg.server || "").trim()
  const token = String(cfg.token || "").trim()
  const hostname = String(cfg.hostname || "").trim()
  const tls = cfg.tls === true
  const proxyPort = Math.trunc(cfg.proxyPort) || 8080
  const vhostHttp = Math.min(65535, Math.max(1, Math.trunc(cfg.vhostHttp) || 8080))
  const vhostHttps = Math.min(65535, Math.max(1, Math.trunc(cfg.vhostHttps) || 8443))
  const [addr = "vps.example.com", port = "7000"] = server.includes(":") ? server.split(":") : [server || "vps.example.com", "7000"]
  const serverIni = [
    "[common]",
    `bind_port = ${port}`,
    token ? `token = ${token}` : "",
    hostname ? `vhost_http_port = ${vhostHttp}` : "",
    hostname && tls ? `vhost_https_port = ${vhostHttps}` : "",
  ].filter((l) => l !== "").join("\n")
  const serverToml = [
    `bindPort = ${port}`,
    token ? `auth.method = "token"` : "",
    token ? `auth.token = "${token}"` : "",
    hostname ? `vhostHTTPPort = ${vhostHttp}` : "",
    hostname && tls ? `vhostHTTPSPort = ${vhostHttps}` : "",
  ].filter((l) => l !== "").join("\n")
  const dockerCompose = [
    "services:",
    "  frps:",
    "    image: snowdreamtech/frps:latest",
    "    restart: unless-stopped",
    "    network_mode: host",
    "    volumes:",
    "      - ./frps.toml:/etc/frp/frps.toml",
  ].join("\n")
  const clientIni = server ? buildFrpIni({ server, token, remotePort: cfg.remotePort, tls }, proxyPort, hostname) : null
  const note = hostname
    ? (tls ? "frps 需开放 vhost_https_port（默认 8443）并给域名配证书；frpc 走 HTTPS vhost。" : "frps 需开放 vhost_http_port（默认 8080）；frpc 走 HTTP vhost。")
    : "TCP 模式：frps 只需 bind_port 和 token；手机访问 http://<服务器>:<remote_port>。"
  return { serverIni, serverToml, dockerCompose, clientIni, note }
}

// ── frp（自建 frps 服务器，TCP 反代）───────────────────────────────────────
const frp = {
  id: "frp",
  label: "frp（自建服务器）",
  installHint: "下载 frpc 并准备一台 frps 服务器",
  async detect() {
    const path = findBinary("frpc", DIRS.frpc)
    return path ? { available: true, path } : { available: false, reason: "未检测到 frpc" }
  },
  async start(bin, opts) {
    const frpCfg = opts.frp || {}
    const targetPort = opts.targetPort || 8080
    const hostname = (opts.hostname || "").trim()
    const tls = frpCfg.tls === true
    const [serverAddr = "127.0.0.1"] = String(frpCfg.server || "").trim().split(":")
    const remotePort = Number(frpCfg.remotePort) || 0
    const ini = buildFrpIni(frpCfg, targetPort, hostname)

    const dir = await mkdtemp(join(tmpdir(), "dsh-frp-"))
    const cfgPath = join(dir, "frpc.ini")
    await writeFile(cfgPath, ini, "utf8")

    const child = spawn(bin, ["-c", cfgPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let output = ""
    child.stdout.on("data", (d) => { output += d.toString() })
    child.stderr.on("data", (d) => { output += d.toString() })
    return {
      kind: "subprocess",
      handle: child,
      getUrl: async () => (hostname ? `${tls ? "https" : "http"}://${hostname}` : (remotePort ? `http://${serverAddr}:${remotePort}` : null)),
      getError: async () => output.trim().split("\n").slice(-3).join("\n"),
      stop: async () => {
        if (!child.killed) child.kill()
        await waitExit(child)
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      },
    }
  },
}

export const TUNNEL_BACKENDS = { cloudflared, tailscale, frp }
export const TUNNEL_BACKEND_LIST = [cloudflared, tailscale, frp]

/** 探测所有后端可用性。 */
export async function detectBackends() {
  const out = {}
  for (const b of TUNNEL_BACKEND_LIST) out[b.id] = await b.detect()
  return out
}
