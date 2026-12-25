// dsh-access-manager —— 宿主半区（host half）
// 参考：reference/dsh-tailscale-console/lib/index.js（路由 + 信任围栏 + 子进程）
//       reference/deepseek-harness/packages/settings/settings（settings 服务）
//       reference/deepseek-harness/packages/subprocess/subprocess（ctx.subprocess）
//
// v0.3：在 v0.2 的配置持久化之上，加入前置反代子进程 + IP ACL 真正生效。
// 核心模型见 DESIGN.md §4：DSH 永远只听 127.0.0.1，本插件管理「外面这一层」。
// 「公网开关」= 启停前置反代子进程（热切换，不重启 DSH）。
// v1.2：新增 tunnelHostname（自定义域名，按后端解释，见 DESIGN.md §4.5.3）。

import z from "schemastery"
import { isIP } from "node:net"
import { networkInterfaces, homedir, hostname as osHostname, tmpdir } from "node:os"
import { randomBytes, scryptSync } from "node:crypto"
import { appendFile, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { execFile } from "node:child_process"
import { TUNNEL_BACKENDS, TUNNEL_BACKEND_LIST, detectBackends, buildFrpsConfig } from "./tunnels.js"

export const name = "dsh-access-manager"
export const inject = ["webServer"]

/** settings namespace：kebab-case，唯一归属本插件。 */
const NS = "access-manager"
/** 前置反代子进程脚本（与本文件同目录）。 */
const PROXY_SCRIPT = fileURLToPath(new URL("./proxy.js", import.meta.url))
const HEALTH_PATH = "/__dsh_access_health"
/** 审计日志（JSONL）路径。 */
const AUDIT_DIR = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "storages", "access-manager")
const AUDIT_PATH = join(AUDIT_DIR, "audit.jsonl")

/** 本插件 Config。 */
export const Config = z.object({
  allowCidrs: z.array(z.string()).default([]),
  denyCidrs: z.array(z.string()).default([]),
  /** 公网开关：是否拉起前置反代子进程。 */
  proxyEnabled: z.boolean().default(false),
  /** 前置反代监听地址（0.0.0.0 = 所有网卡）。 */
  proxyBind: z.string().default("0.0.0.0"),
  /** 前置反代监听端口。 */
  proxyPort: z.number().min(1).max(65535).default(8080),
  /** 自定义局域网访问地址（IP 或域名），展示在「访问地址」里（可选）。 */
  lanHosts: z.array(z.string()).default([]),
  /** 工具白名单：非空时只允许列表内的工具；空 = 不限制。 */
  allowedTools: z.array(z.string()).default([]),
  /** 工具黑名单：始终拒绝列表内的工具（优先级高于白名单）。 */
  deniedTools: z.array(z.string()).default([]),
  /** 多用户：admin 完全控制 / user 可用会话不可管理 / viewer 只读。 */
  users: z.array(z.object({
    username: z.string(),
    passwordHash: z.string(),
    role: z.union([z.const("admin"), z.const("user"), z.const("viewer")]),
  })).default([]),
  /** 公网隧道开关（独立于 proxyEnabled；开启时自动拉起反代）。 */
  tunnelEnabled: z.boolean().default(false),
  /** 隧道后端：cloudflared / tailscale / frp。 */
  tunnelBackend: z.union([z.const("cloudflared"), z.const("tailscale"), z.const("frp")]).default("cloudflared"),
  /** frp：frps 服务器 host:port。 */
  frpServer: z.string().default(""),
  /** frp：frps 认证 token。 */
  frpToken: z.string().default(""),
  /** frp：远程端口（0 = 由 frps 分配）。 */
  frpRemotePort: z.number().min(0).max(65535).default(0),
  /** 自定义访问域名（可选）：覆盖隧道展示/使用的访问地址。tailscale 需 tailnet 已配置对应域名；frp 走 HTTP/HTTPS vhost；cloudflared 快速隧道忽略。 */
  tunnelHostname: z.string().default(""),
  /** cloudflared Named Tunnel 名称（可选）：配置后优先用 `cloudflared tunnel run <name>`，不再使用 quick tunnel。 */
  cloudflaredTunnelName: z.string().default(""),
  /** cloudflared Named Tunnel 对外域名（可选，如 dsh.example.com）。 */
  cloudflaredTunnelHostname: z.string().default(""),
  /** tailscale Funnel：把 serve 升级为公网 HTTPS（需 tailnet 已开启 Funnel）。 */
  tailscaleFunnel: z.boolean().default(false),
  /** frp HTTPS 虚拟主机：type=https + custom_domains（需 frps 开启 vhost_https_port）。 */
  frpTls: z.boolean().default(false),
  /** 只读分享链接（token 由插件生成；expiresAt ISO 字符串）。 */
  shares: z.array(z.object({
    token: z.string(),
    sessionId: z.string(),
    note: z.string().default(""),
    expiresAt: z.string(),
  })).default([]),
})

// ── 浏览器信任围栏（DNS rebinding 防护）────────────────────────────────────
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true
  const parts = String(hostname || "").split(".")
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

function parseAuthority(authority) {
  try { return new URL(`http://${authority}`) } catch { return undefined }
}

function canonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port
  return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

function isTrustedAuthority(hostUrl, trustedHosts) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

function isTrustedRequest(req, trustedHosts) {
  const host = req.headers.host
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}

function trustedHostsOf(ctx) {
  const hosts = []
  const runtime = ctx.get("webRuntime")
  if (runtime !== undefined && Array.isArray(runtime.trustedHosts)) hosts.push(...runtime.trustedHosts)
  return [...new Set(hosts)]
}

// ── CIDR 校验 / 归一化 ──────────────────────────────────────────────────────
function normalizeCidr(input) {
  const s = String(input || "").trim()
  if (s === "") return null
  const slash = s.indexOf("/")
  const addr = slash === -1 ? s : s.slice(0, slash)
  const prefix = slash === -1 ? null : s.slice(slash + 1)
  const fam = isIP(addr)
  if (fam === 0) return null
  if (prefix === null) return `${addr}/${fam === 4 ? 32 : 128}`
  if (!/^\d+$/.test(prefix)) return null
  const p = Number(prefix)
  const max = fam === 4 ? 32 : 128
  if (p < 0 || p > max) return null
  return `${addr}/${p}`
}

function normalizeCidrList(list) {
  const out = []
  const invalid = []
  for (const item of list) {
    const n = normalizeCidr(item)
    if (n === null) invalid.push(String(item))
    else if (!out.includes(n)) out.push(n)
  }
  return { out, invalid }
}

/** 自定义局域网地址：合法 IP 或主机名（不含端口）。 */
function normalizeLanHost(input) {
  const s = String(input || "").trim()
  if (s === "") return null
  if (isIP(s) !== 0) return s
  if (/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(s) && s.length <= 253) return s
  return null
}

function normalizeLanHostList(list) {
  const out = []
  const invalid = []
  for (const item of list) {
    const n = normalizeLanHost(item)
    if (n === null) invalid.push(String(item))
    else if (!out.includes(n)) out.push(n)
  }
  return { out, invalid }
}

/** 工具名：非空且不含空白字符。 */
function normalizeToolName(input) {
  const s = String(input || "").trim()
  if (s === "") return null
  if (/\s/.test(s)) return null
  return s
}

function normalizeToolNameList(list) {
  const out = []
  const invalid = []
  for (const item of list) {
    const n = normalizeToolName(item)
    if (n === null) invalid.push(String(item))
    else if (!out.includes(n)) out.push(n)
  }
  return { out, invalid }
}

function assertValidConfig(value) {
  for (const [key, list] of [["allowCidrs", value.allowCidrs], ["denyCidrs", value.denyCidrs]]) {
    for (const item of list) {
      if (normalizeCidr(item) === null) throw new Error(`无效的 CIDR "${item}"（${key}）`)
    }
  }
  for (const item of value.lanHosts) {
    if (normalizeLanHost(item) === null) throw new Error(`无效的局域网地址 "${item}"（lanHosts）`)
  }
  for (const [key, list] of [["allowedTools", value.allowedTools], ["deniedTools", value.deniedTools]]) {
    for (const item of list) {
      if (normalizeToolName(item) === null) throw new Error(`无效的工具名 "${item}"（${key}）`)
    }
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(chunk)
    if (chunks.reduce((n, c) => n + c.length, 0) > 65536) break
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (text === "") return {}
  try { return JSON.parse(text) } catch { return null }
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" }

function json(res, status, payload) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(payload))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── Windows 防火墙放行（手机同 WiFi 访问前置反代需要）──────────────────────
function firewallRuleName(port) { return `dsh-access-manager ${port}` }

function runExe(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) resolve({ ok: false, stdout: String(stdout || ""), stderr: String(stderr || err.message || ""), code: err.code })
      else resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || ""), code: 0 })
    })
  })
}

async function firewallRuleExists(port) {
  const r = await runExe("netsh", ["advfirewall", "firewall", "show", "rule", `name=${firewallRuleName(port)}`])
  return r.ok && r.stdout.includes(firewallRuleName(port))
}

async function ensureFirewallRule(port) {
  if (process.platform !== "win32") return { ok: true, exists: false, action: "skipped-non-win" }
  if (await firewallRuleExists(port)) return { ok: true, exists: true, action: "already" }

  const direct = await runExe("netsh", [
    "advfirewall", "firewall", "add", "rule",
    `name=${firewallRuleName(port)}`,
    "dir=in", "action=allow", "protocol=TCP", `localport=${port}`,
  ])
  if (direct.ok) return { ok: true, exists: false, action: "added" }

  // 非管理员进程直接 add 会失败 → 写临时脚本，请求 UAC 提权重试一次。
  const scriptPath = join(tmpdir(), `dsh-access-manager-firewall-${port}.ps1`)
  await writeFile(scriptPath, `netsh advfirewall firewall add rule name="${firewallRuleName(port)}" dir=in action=allow protocol=TCP localport=${port}\n`, "utf8")
  const elev = await runExe("powershell", [
    "-NoProfile", "-Command",
    `Start-Process -Verb RunAs -Wait -WindowStyle Hidden -FilePath 'powershell' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}'`,
  ])
  const exists = await firewallRuleExists(port)
  if (exists) return { ok: true, exists: true, action: "added-elevated" }
  return {
    ok: false,
    exists: false,
    action: "failed",
    error: (elev.stderr || elev.stdout || direct.stderr || "无法添加防火墙规则").trim().split("\n").slice(-3).join(" / "),
  }
}

/** 用 scrypt 加盐哈希密码，返回 `scrypt:<saltHex>:<hashHex>`。永不存明文。 */
function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 64)
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`
}

/** 追加一条审计日志（JSONL），失败不阻断。 */
async function audit(action, detail) {
  try {
    await mkdir(AUDIT_DIR, { recursive: true })
    await appendFile(AUDIT_PATH, JSON.stringify({ ts: new Date().toISOString(), action, ...detail }) + "\n")
  } catch { /* 审计失败忽略 */ }
}

/** 返回不含 passwordHash 的用户公开视图。 */
function publicUsers(users) {
  return (users || []).map((u) => ({ username: u.username, role: u.role }))
}

/** 本机实际 LAN IPv4 地址（前置反代绑定 0.0.0.0 时在这些地址上可达）。 */
function lanAddressesOf() {
  const addrs = new Set()
  // 排除明确的虚拟/回环/APIPA 适配器；Tailscale 保留（面板会标注为 Tailscale 内网）。
  const skipIf = /loopback|vethernet|docker|wsl|vmware|virtualbox|virtualnet|heysocks|zerotier|radmin|hamachi/i
  for (const [name, ifaces] of Object.entries(networkInterfaces())) {
    if (skipIf.test(name)) continue
    for (const i of ifaces || []) {
      if (i.family !== "IPv4" || i.internal) continue
      const p = String(i.address || "").split(".").map(Number)
      if (p.length === 4 && p[0] === 169 && p[1] === 254) continue // APIPA
      addrs.add(i.address)
    }
  }
  return [...addrs]
}

/** 检测与本插件功能重叠、不建议同装的插件。 */
function conflictingPlugins(ctx) {
  const conflicts = new Set()
  try {
    if (ctx.loader && typeof ctx.loader.entries === "function") {
      for (const entry of ctx.loader.entries()) {
        const id = String(entry && entry.options && entry.options.id ? entry.options.id : "")
        const name = String(entry && entry.options && entry.options.name ? entry.options.name : "")
        for (const p of ["dsh-tailscale-console", "dsh-webui-auth"]) {
          if (id.includes(p) || name.includes(p)) conflicts.add(p)
        }
      }
    }
  } catch { /* 检测失败不影响主流程 */ }
  return [...conflicts]
}

export function apply(ctx, rawConfig) {
  const entry = Config(rawConfig ?? {})

  let scope = null
  ctx.inject(["settings"], (sctx) => {
    scope = sctx.settings.register(NS, Config, { base: entry, validate: assertValidConfig })
    // 启动即拉起：持久化的 proxyEnabled / tunnelEnabled=true 时自动开启（顺序执行防竞态）。
    void (async () => {
      const cfg = scope.get()
      if (cfg.proxyEnabled || cfg.tunnelEnabled) await startProxy()
      if (cfg.tunnelEnabled) await startTunnel()
    })()
  })
  let memory = { ...entry }

  const readConfig = () => (scope !== null ? scope.get() : memory)
  const writeConfig = async (patch) => {
    if (scope !== null) await scope.update(patch)
    else memory = { ...memory, ...patch }
  }

  // 工具白/黑名单：注册全局单调 guard（拒绝优先；空配置不限制）。
  ctx.inject(["tools"], (tctx) => {
    tctx.effect(() => {
      const off = tctx.tools.guard((exec) => {
        const cfg = readConfig()
        const deny = cfg.deniedTools || []
        const allow = cfg.allowedTools || []
        if (deny.includes(exec.name)) {
          void audit("tool.denied", { tool: exec.name, reason: "deny-list" })
          return `工具 ${exec.name} 已被访问管理插件禁止`
        }
        if (allow.length > 0 && !allow.includes(exec.name)) {
          void audit("tool.denied", { tool: exec.name, reason: "not-in-allow-list" })
          return `工具 ${exec.name} 不在访问管理插件白名单内`
        }
        return undefined
      })
      return off
    })
  })

  // ── 前置反代子进程状态机：stopped → starting → running → failed / stopping ─
  let proxyState = "stopped"
  let proxyHandle = null
  let proxyToken = 0
  let proxyError = ""
  let proxyLog = ""

  const probeHost = (bind) => (bind === "0.0.0.0" || bind === "::" || bind === "127.0.0.1" ? "127.0.0.1" : bind)

  async function probeHealth(port, bind) {
    try {
      const host = probeHost(bind)
      const url = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}${HEALTH_PATH}`
      const r = await fetch(url, { signal: AbortSignal.timeout(1000) })
      return r.ok
    } catch { return false }
  }

  async function startProxy() {
    if (proxyState === "starting" || proxyState === "running" || proxyState === "stopping") return proxyStatus()
    const sp = ctx.get("subprocess")
    if (sp === undefined) { proxyState = "failed"; proxyError = "subprocess 服务不可用"; return proxyStatus() }

    const cfg = readConfig()
    const port = Math.trunc(cfg.proxyPort)
    if (port === ctx.webServer.port) {
      proxyState = "failed"
      proxyError = `代理端口 ${port} 与 DSH 监听端口冲突，请换一个`
      return proxyStatus()
    }

    proxyState = "starting"
    proxyError = ""
    proxyLog = ""
    const config = {
      targetHost: "127.0.0.1",
      targetPort: ctx.webServer.port,
      bind: cfg.proxyBind,
      port,
      allowCidrs: cfg.allowCidrs || [],
      denyCidrs: cfg.denyCidrs || [],
      users: cfg.users || [],
      shares: cfg.shares || [],
      auditPath: AUDIT_PATH,
    }

    // 凭据（scrypt 哈希、分享 token）不进 argv：写入 0600 临时文件，子进程读后随生命周期清理。
    const cfgDir = await mkdtemp(join(tmpdir(), "dsh-access-proxy-"))
    const cfgPath = join(cfgDir, "config.json")
    try { await writeFile(cfgPath, JSON.stringify(config), { mode: 0o600 }) }
    catch (err) { proxyState = "failed"; proxyError = "无法写入反代配置：" + String((err && err.message) || err); return proxyStatus() }

    let handle
    try {
      handle = sp.spawn({
        argv: [process.execPath, PROXY_SCRIPT, "--config-file", cfgPath],
        cwd: process.cwd(),
        stdio: { stdin: "ignore", stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
        graceMs: 3000,
      })
    } catch (err) {
      await rm(cfgDir, { recursive: true, force: true }).catch(() => {})
      proxyState = "failed"; proxyError = String((err && err.message) || err)
      return proxyStatus()
    }

    const token = ++proxyToken
    proxyHandle = handle

    if (handle.pid === -1) {
      proxyState = "failed"; proxyError = "spawn 失败"
      proxyHandle = null
      return proxyStatus()
    }

    handle.done.then((outcome) => {
      if (token !== proxyToken) return
      const stderr = handle.collected.stderr ? handle.collected.stderr.readFrom(0).text : ""
      const stdout = handle.collected.stdout ? handle.collected.stdout.readFrom(0).text : ""
      proxyLog = (stdout + "\n" + stderr).trim()
      proxyHandle = null
      if (proxyState === "stopping") { proxyState = "stopped"; proxyError = "" }
      else { proxyState = "failed"; proxyError = stderr.trim() || `进程退出（exitCode=${outcome.exitCode}）` }
      void rm(cfgDir, { recursive: true, force: true }).catch(() => {})
    }).catch((err) => {
      if (token !== proxyToken) return
      proxyHandle = null
      if (proxyState === "stopping") { proxyState = "stopped"; proxyError = "" }
      else { proxyState = "failed"; proxyError = String((err && err.message) || err) }
      void rm(cfgDir, { recursive: true, force: true }).catch(() => {})
    })

    for (let i = 0; i < 30; i++) {
      if (await probeHealth(port, cfg.proxyBind)) {
        const stdout = handle.collected.stdout ? handle.collected.stdout.readFrom(0).text : ""
        proxyLog = stdout.trim()
        proxyState = "running"
        proxyError = ""
        return proxyStatus()
      }
      if (proxyState !== "starting" || token !== proxyToken) return proxyStatus()
      await sleep(250)
    }
    if (token !== proxyToken) return proxyStatus()
    proxyState = "failed"
    proxyError = "启动超时（健康检查未通过）"
    try { handle.terminate() } catch { /* 忽略 */ }
    proxyHandle = null
    return proxyStatus()
  }

  /** 终止反代句柄，最多等 5 秒；超时也强制回到 stopped，避免卡在 stopping。 */
  async function terminateProxyHandle(handle) {
    if (handle === null) return
    try { handle.terminate() } catch { /* 忽略 */ }
    await Promise.race([
      handle.done.catch(() => {}),
      sleep(5000),
    ])
  }

  async function stopProxy() {
    ++proxyToken
    const handle = proxyHandle
    proxyHandle = null
    if (handle !== null) {
      proxyState = "stopping"
      await terminateProxyHandle(handle)
    }
    proxyState = "stopped"
    proxyError = ""
    return proxyStatus()
  }

  /** 运行中则重启前置反代，使新的 CIDR / 端口 / 绑定生效。 */
  async function restartProxyIfRunning() {
    if (proxyState !== "running" && proxyState !== "starting") return
    ++proxyToken
    const handle = proxyHandle
    proxyHandle = null
    if (handle !== null) {
      proxyState = "stopping"
      await terminateProxyHandle(handle)
    }
    proxyState = "stopped"
    proxyError = ""
    await startProxy()
  }

  function proxyStatus() {
    const cfg = readConfig()
    const custom = cfg.lanHosts || []
    const lanAddresses = [...custom, ...lanAddressesOf()].filter((v, i, a) => a.indexOf(v) === i)
    return {
      enabled: cfg.proxyEnabled,
      state: proxyState,
      error: proxyError,
      log: proxyLog,
      bind: cfg.proxyBind,
      port: cfg.proxyPort,
      lanHosts: [...custom],
      lanAddresses,
      machineHostname: osHostname(),
    }
  }

  // 插件卸载 / DSH 关闭时回收子进程（优雅 SIGTERM → graceMs → SIGKILL）。
  ctx.effect(() => async () => {
    if (proxyHandle !== null) {
      proxyState = "stopping"
      await terminateProxyHandle(proxyHandle)
      proxyHandle = null
    }
  }, "dsh-access-manager: proxy teardown")

  // ── 公网隧道状态机：stopped → starting → running → failed / stopping ─────
  // 隧道永远指向前置反代（127.0.0.1:proxyPort），复用其 IP ACL + 认证 + 角色。
  let tunnelState = "stopped"
  let tunnelRun = null
  let tunnelError = ""
  let tunnelUrl = null
  let tunnelToken = 0

  async function startTunnel() {
    if (tunnelState === "starting" || tunnelState === "running" || tunnelState === "stopping") return tunnelStatus()
    const cfg = readConfig()
    const backend = TUNNEL_BACKENDS[cfg.tunnelBackend]
    if (backend === undefined) { tunnelState = "failed"; tunnelError = "未知隧道后端"; return tunnelStatus() }

    tunnelState = "starting"
    tunnelError = ""
    tunnelUrl = null

    // 1) 探测后端可用性（未装/未登录 → 明确提示）
    const det = await backend.detect()
    if (!det.available) {
      tunnelState = "failed"
      tunnelError = det.reason || "后端不可用"
      return tunnelStatus()
    }

    // 2) 确保前置反代运行（隧道绝不直连 DSH）
    if (proxyState !== "running") await startProxy()
    for (let i = 0; i < 40 && proxyState === "starting"; i++) await sleep(250)
    if (proxyState !== "running") {
      tunnelState = "failed"
      tunnelError = "前置反代未能启动：" + (proxyError || "未知原因")
      return tunnelStatus()
    }

    // 3) 启动后端
    try {
      tunnelRun = await backend.start(det.path, {
        targetPort: Math.trunc(cfg.proxyPort),
        dnsName: det.dnsName,
        hostname: (cfg.tunnelHostname || "").trim(),
        frp: { server: cfg.frpServer, token: cfg.frpToken, remotePort: cfg.frpRemotePort, tls: cfg.frpTls },
        cloudflared: { tunnelName: (cfg.cloudflaredTunnelName || "").trim(), hostname: (cfg.cloudflaredTunnelHostname || "").trim() },
        funnel: cfg.tailscaleFunnel,
      })
    } catch (err) {
      tunnelState = "failed"
      tunnelError = String((err && err.message) || err)
      tunnelRun = null
      return tunnelStatus()
    }

    // 子进程型后端：监听退出，避免进程死了面板还显示“运行中 + 旧 URL”。
    const token = ++tunnelToken
    const run = tunnelRun
    if (run.kind === "subprocess" && run.handle !== undefined) {
      run.handle.once("exit", (code) => {
        if (token !== tunnelToken || tunnelRun !== run) return
        if (tunnelState === "stopping" || tunnelState === "stopped") return
        tunnelState = "failed"
        tunnelError = `隧道进程退出（exitCode=${code ?? "unknown"}）`
        tunnelUrl = null
      })
      run.handle.once("error", (err) => {
        if (token !== tunnelToken || tunnelRun !== run) return
        if (tunnelState === "stopping" || tunnelState === "stopped") return
        tunnelState = "failed"
        tunnelError = String((err && err.message) || err)
        tunnelUrl = null
      })
    }

    // 4) 轮询解析公网 URL（cloudflared 建立隧道要几秒）
    for (let i = 0; i < 60; i++) {
      const url = await tunnelRun.getUrl()
      if (url) {
        tunnelUrl = url
        tunnelState = "running"
        await audit("tunnel.start", { backend: backend.id, url })
        return tunnelStatus()
      }
      await sleep(500)
    }
    tunnelState = "failed"
    tunnelError = "启动超时（未获取到公网 URL）"
    try { await tunnelRun.stop() } catch { /* 忽略 */ }
    tunnelRun = null
    return tunnelStatus()
  }

  async function stopTunnel() {
    ++tunnelToken
    const run = tunnelRun
    tunnelRun = null
    if (run !== null) {
      tunnelState = "stopping"
      try { await run.stop() } catch { /* 忽略 */ }
    }
    tunnelState = "stopped"
    tunnelUrl = null
    await audit("tunnel.stop", {})
    return tunnelStatus()
  }

  function tunnelStatus() {
    const cfg = readConfig()
    return {
      enabled: cfg.tunnelEnabled,
      backend: cfg.tunnelBackend,
      state: tunnelState,
      error: tunnelError,
      url: tunnelUrl,
      frpServer: cfg.frpServer,
      frpToken: cfg.frpToken,
      frpRemotePort: cfg.frpRemotePort,
      hostname: cfg.tunnelHostname,
      frpTls: cfg.frpTls,
      cloudflaredTunnelName: cfg.cloudflaredTunnelName,
      cloudflaredTunnelHostname: cfg.cloudflaredTunnelHostname,
      tailscaleFunnel: cfg.tailscaleFunnel,
    }
  }

  // 隧道 teardown（先停隧道再停反代，顺序安全）。
  ctx.effect(() => async () => {
    if (tunnelRun !== null) {
      tunnelState = "stopping"
      try { await tunnelRun.stop() } catch { /* 忽略 */ }
      tunnelRun = null
    }
  }, "dsh-access-manager: tunnel teardown")

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/access/api",
    handler: async (req, res) => {
      if (!isTrustedRequest(req, trustedHostsOf(ctx))) {
        json(res, 403, { ok: false, error: "forbidden" })
        return
      }

      const pathname = new URL(req.url ?? "/", "http://access.internal").pathname

      if (pathname === "/access/api/status") {
        const runtime = ctx.get("webRuntime")
        json(res, 200, {
          ok: true,
          host: ctx.webServer.host,
          port: ctx.webServer.port,
          trustedHosts: trustedHostsOf(ctx),
          lanAddresses: (runtime !== undefined && Array.isArray(runtime.lanAddresses)) ? runtime.lanAddresses : [],
          conflicts: conflictingPlugins(ctx),
        })
        return
      }

      if (pathname === "/access/api/config") {
        if (req.method === "GET") {
          const cfg = readConfig()
          json(res, 200, {
            ok: true,
            allowCidrs: [...cfg.allowCidrs],
            denyCidrs: [...cfg.denyCidrs],
            lanHosts: [...(cfg.lanHosts || [])],
            allowedTools: [...(cfg.allowedTools || [])],
            deniedTools: [...(cfg.deniedTools || [])],
            proxyEnabled: cfg.proxyEnabled,
            proxyBind: cfg.proxyBind,
            proxyPort: cfg.proxyPort,
          })
          return
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req)
          if (parsed === null || typeof parsed !== "object") {
            json(res, 400, { ok: false, error: "invalid-body" })
            return
          }
          const allow = Array.isArray(parsed.allowCidrs) ? normalizeCidrList(parsed.allowCidrs) : null
          const deny = Array.isArray(parsed.denyCidrs) ? normalizeCidrList(parsed.denyCidrs) : null
          const lan = Array.isArray(parsed.lanHosts) ? normalizeLanHostList(parsed.lanHosts) : null
          const allowedTools = Array.isArray(parsed.allowedTools) ? normalizeToolNameList(parsed.allowedTools) : null
          const deniedTools = Array.isArray(parsed.deniedTools) ? normalizeToolNameList(parsed.deniedTools) : null
          const invalid = [...(allow ? allow.invalid : []), ...(deny ? deny.invalid : [])]
          if (invalid.length > 0) {
            json(res, 400, { ok: false, error: "invalid-cidr", invalid })
            return
          }
          if (lan && lan.invalid.length > 0) {
            json(res, 400, { ok: false, error: "invalid-lan-host", invalid: lan.invalid })
            return
          }
          const invalidTool = [...(allowedTools ? allowedTools.invalid : []), ...(deniedTools ? deniedTools.invalid : [])]
          if (invalidTool.length > 0) {
            json(res, 400, { ok: false, error: "invalid-tool-name", invalid: invalidTool })
            return
          }
          const patch = {}
          if (allow) patch.allowCidrs = allow.out
          if (deny) patch.denyCidrs = deny.out
          if (lan) patch.lanHosts = lan.out
          if (allowedTools) patch.allowedTools = allowedTools.out
          if (deniedTools) patch.deniedTools = deniedTools.out
          if (Object.keys(patch).length > 0) {
            await writeConfig(patch)
            await audit("config.update", patch)
            if (allow || deny) await restartProxyIfRunning()
          }
          const cfg = readConfig()
          json(res, 200, {
            ok: true,
            allowCidrs: [...cfg.allowCidrs],
            denyCidrs: [...cfg.denyCidrs],
            lanHosts: [...(cfg.lanHosts || [])],
            allowedTools: [...(cfg.allowedTools || [])],
            deniedTools: [...(cfg.deniedTools || [])],
            proxy: proxyStatus(),
          })
          return
        }
        json(res, 405, { ok: false, error: "method-not-allowed" })
        return
      }

      if (pathname === "/access/api/proxy") {
        if (req.method === "GET") {
          json(res, 200, { ok: true, ...proxyStatus() })
          return
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req)
          if (parsed === null || typeof parsed !== "object" || typeof parsed.enabled !== "boolean") {
            json(res, 400, { ok: false, error: "invalid-body" })
            return
          }
          await writeConfig({ proxyEnabled: parsed.enabled })
          await audit("proxy.toggle", { enabled: parsed.enabled })
          const status = parsed.enabled ? await startProxy() : await stopProxy()
          let firewall = null
          if (parsed.enabled && status.state === "running") {
            firewall = await ensureFirewallRule(Math.trunc(readConfig().proxyPort))
            await audit("firewall.ensure", firewall)
          }
          json(res, 200, { ok: true, ...status, firewall })
          return
        }
        json(res, 405, { ok: false, error: "method-not-allowed" })
        return
      }

      if (pathname === "/access/api/shares") {
        if (req.method === "GET") {
          json(res, 200, { ok: true, shares: readConfig().shares || [] })
          return
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req)
          if (parsed === null || typeof parsed !== "object") {
            json(res, 400, { ok: false, error: "invalid-body" })
            return
          }
          const cfg = readConfig()
          let shares = (cfg.shares || []).map((s) => ({ ...s }))
          if (parsed.remove === true && typeof parsed.token === "string" && parsed.token !== "") {
            shares = shares.filter((s) => s.token !== parsed.token)
            await writeConfig({ shares })
            await audit("share.remove", { token: parsed.token })
            await restartProxyIfRunning()
            json(res, 200, { ok: true, shares })
            return
          }
          if (typeof parsed.sessionId !== "string" || parsed.sessionId.trim() === "") {
            json(res, 400, { ok: false, error: "invalid-session-id" })
            return
          }
          const ttlMinutes = Math.min(24 * 60, Math.max(5, Number(parsed.ttlMinutes) || 60))
          const token = randomBytes(18).toString("base64url")
          const share = {
            token,
            sessionId: parsed.sessionId.trim(),
            note: typeof parsed.note === "string" ? parsed.note.trim() : "",
            expiresAt: new Date(Date.now() + ttlMinutes * 60000).toISOString(),
          }
          shares.push(share)
          await writeConfig({ shares })
          await audit("share.create", { token, sessionId: share.sessionId, ttlMinutes, note: share.note })
          await restartProxyIfRunning()
          json(res, 200, { ok: true, shares })
          return
        }
        json(res, 405, { ok: false, error: "method-not-allowed" })
        return
      }

      if (pathname === "/access/api/firewall") {
        if (req.method !== "POST") {
          json(res, 405, { ok: false, error: "method-not-allowed" })
          return
        }
        const result = await ensureFirewallRule(Math.trunc(readConfig().proxyPort))
        await audit("firewall.ensure", result)
        json(res, 200, { ok: result.ok, ...result })
        return
      }

      if (pathname === "/access/api/users") {
        if (req.method === "GET") {
          json(res, 200, { ok: true, users: publicUsers(readConfig().users) })
          return
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req)
          if (parsed === null || typeof parsed !== "object" || typeof parsed.username !== "string" || parsed.username.trim() === "") {
            json(res, 400, { ok: false, error: "invalid-body" })
            return
          }
          const username = parsed.username.trim()
          const cfg = readConfig()
          let users = (cfg.users || []).map((u) => ({ ...u }))

          if (parsed.remove === true) {
            const target = users.find((u) => u.username === username)
            if (target !== undefined && target.role === "admin" && users.filter((u) => u.role === "admin").length <= 1) {
              json(res, 400, { ok: false, error: "cannot-remove-last-admin" })
              return
            }
            users = users.filter((u) => u.username !== username)
            await writeConfig({ users })
            await audit("user.remove", { username })
            await restartProxyIfRunning()
            json(res, 200, { ok: true, users: publicUsers(users) })
            return
          }

          if (typeof parsed.password !== "string" || parsed.password === "") {
            json(res, 400, { ok: false, error: "empty-password" })
            return
          }
          const role = (parsed.role === "admin" || parsed.role === "user" || parsed.role === "viewer") ? parsed.role : "viewer"
          const hash = hashPassword(parsed.password)
          const existing = users.find((u) => u.username === username)
          if (existing !== undefined) {
            existing.passwordHash = hash
            existing.role = role
            await audit("user.update", { username, role })
          } else {
            users.push({ username, passwordHash: hash, role })
            await audit("user.create", { username, role })
          }
          await writeConfig({ users })
          await restartProxyIfRunning()
          json(res, 200, { ok: true, users: publicUsers(users) })
          return
        }
        json(res, 405, { ok: false, error: "method-not-allowed" })
        return
      }

      if (pathname === "/access/api/audit") {
        if (req.method !== "GET") {
          json(res, 405, { ok: false, error: "method-not-allowed" })
          return
        }
        try {
          const text = await readFile(AUDIT_PATH, "utf8")
          const lines = text.trim().split("\n").filter(Boolean)
          const entries = lines.slice(-200).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
          json(res, 200, { ok: true, entries })
        } catch {
          json(res, 200, { ok: true, entries: [] })
        }
        return
      }

      if (pathname === "/access/api/frps-config") {
        if (req.method !== "GET") {
          json(res, 405, { ok: false, error: "method-not-allowed" })
          return
        }
        const cfg = readConfig()
        const q = new URL(req.url ?? "/", "http://access.internal").searchParams
        const result = buildFrpsConfig({
          server: cfg.frpServer,
          token: cfg.frpToken,
          remotePort: cfg.frpRemotePort,
          tls: cfg.frpTls,
          proxyPort: Math.trunc(cfg.proxyPort),
          hostname: cfg.tunnelHostname,
          vhostHttp: Number(q.get("vhostHttp")) || 8080,
          vhostHttps: Number(q.get("vhostHttps")) || 8443,
        })
        json(res, 200, { ok: true, ...result })
        return
      }

      if (pathname === "/access/api/tunnel") {
        if (req.method === "GET") {
          const det = await detectBackends()
          const backends = TUNNEL_BACKEND_LIST.map((b) => ({
            id: b.id,
            label: b.label,
            installHint: b.installHint,
            available: det[b.id] ? det[b.id].available : false,
            reason: det[b.id] ? (det[b.id].reason || "") : "",
          }))
          json(res, 200, { ok: true, ...tunnelStatus(), backends })
          return
        }
        if (req.method === "POST") {
          const parsed = await readJsonBody(req)
          if (parsed === null || typeof parsed !== "object") {
            json(res, 400, { ok: false, error: "invalid-body" })
            return
          }
          // 切后端 / 改 frp / cloudflared named tunnel / tailscale funnel 配置
          const patch = {}
          if (typeof parsed.backend === "string" && TUNNEL_BACKENDS[parsed.backend] !== undefined) patch.tunnelBackend = parsed.backend
          if (typeof parsed.frpServer === "string") patch.frpServer = parsed.frpServer
          if (typeof parsed.frpToken === "string") patch.frpToken = parsed.frpToken
          if (typeof parsed.frpRemotePort === "number") patch.frpRemotePort = Math.trunc(parsed.frpRemotePort)
          if (typeof parsed.hostname === "string") patch.tunnelHostname = parsed.hostname.trim()
          if (typeof parsed.frpTls === "boolean") patch.frpTls = parsed.frpTls
          if (typeof parsed.cloudflaredTunnelName === "string") patch.cloudflaredTunnelName = parsed.cloudflaredTunnelName.trim()
          if (typeof parsed.cloudflaredTunnelHostname === "string") patch.cloudflaredTunnelHostname = parsed.cloudflaredTunnelHostname.trim()
          if (typeof parsed.tailscaleFunnel === "boolean") patch.tailscaleFunnel = parsed.tailscaleFunnel
          if (typeof parsed.enabled === "boolean") patch.tunnelEnabled = parsed.enabled
          if (Object.keys(patch).length > 0) await writeConfig(patch)
          await audit("tunnel.config", patch)

          if (typeof parsed.enabled === "boolean") {
            const status = parsed.enabled ? await startTunnel() : await stopTunnel()
            json(res, 200, { ok: true, ...status })
          } else {
            // 仅改配置，若运行中则重启以应用
            if (tunnelState === "running" || tunnelState === "starting") {
              await stopTunnel()
              if (readConfig().tunnelEnabled) await startTunnel()
            }
            json(res, 200, { ok: true, ...tunnelStatus() })
          }
          return
        }
        json(res, 405, { ok: false, error: "method-not-allowed" })
        return
      }

      json(res, 404, { ok: false, error: "not-found" })
    },
  }), "dsh-access-manager: /access/api routes")
}
