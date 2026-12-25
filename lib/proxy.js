#!/usr/bin/env node
// dsh-access-manager 前置反代子进程（自包含，零外部依赖）。
//
// 由宿主半区用 ctx.subprocess 拉起，负责 DSH 的「外面这一层」：
//   - HTTP 反向代理到 127.0.0.1:<dsPort>
//   - WebSocket upgrade 透传（DSH 的 /api/events.mux、/api/events.host）
//   - IP ACL（allow/deny CIDR，deny 优先；无 allow 时仅按 deny 拦）
//   - 多用户认证 + 角色分级权限（admin / user / viewer）
//     · 浏览器：登录页（/__dsh_access_login）+ HttpOnly Cookie 会话 + 退出登录
//     · API/curl：继续支持 Basic Auth
//   - 登录失败限流 + 审计日志（JSONL）
//   - /__dsh_access_health 健康检查（本机探活，不做 ACL/认证）
//
// 配置经 --config '<json>' 传入：
// { targetHost, targetPort, bind, port, allowCidrs[], denyCidrs[],
//   users: [{ username, passwordHash, role }], auditPath }

import { createServer, request as httpRequest } from "node:http"
import { connect as tcpConnect, BlockList, isIP } from "node:net"
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto"
import { appendFile, mkdir } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { dirname } from "node:path"

const HEALTH_PATH = "/__dsh_access_health"

function readConfig() {
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && i + 1 < argv.length) {
      try { return JSON.parse(argv[i + 1]) } catch { return null }
    }
    if (argv[i] === "--config-file" && i + 1 < argv.length) {
      try { return JSON.parse(readFileSync(argv[i + 1], "utf8")) } catch { return null }
    }
  }
  return null
}

const cfg = readConfig()
if (cfg === null || typeof cfg !== "object") {
  console.error("proxy: missing or invalid --config <json>")
  process.exit(2)
}

const targetHost = cfg.targetHost ?? "127.0.0.1"
const targetPort = Number(cfg.targetPort ?? 3080)
const TARGET_AUTHORITY = `${targetHost}:${targetPort}`
const bind = cfg.bind ?? "0.0.0.0"
const port = Number(cfg.port ?? 8080)
const allowCidrs = Array.isArray(cfg.allowCidrs) ? cfg.allowCidrs : []
const denyCidrs = Array.isArray(cfg.denyCidrs) ? cfg.denyCidrs : []
const users = Array.isArray(cfg.users) ? cfg.users.filter((u) => u && u.username && u.passwordHash) : []
const shares = Array.isArray(cfg.shares) ? cfg.shares : []
const auditPath = cfg.auditPath || null

// ── 登录会话（浏览器 Cookie，HttpOnly）─────────────────────────────────────
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7 // 7 天
const SESSION_COOKIE = "dsh_access_session"
const SHARE_COOKIE = "dsh_access_share"
const SHARE_PATH_PREFIX = "/__dsh_access_share/"
const LOGIN_PATH = "/__dsh_access_login"
const LOGOUT_PATH = "/__dsh_access_logout"
const sessions = new Map() // token -> { username, role, expiresAt }

function issueSession(user) {
  const now = Date.now()
  for (const [token, s] of sessions) if (s.expiresAt <= now) sessions.delete(token)
  const token = randomBytes(32).toString("base64url")
  sessions.set(token, { username: user.username, role: user.role, expiresAt: now + SESSION_TTL_MS })
  return token
}

function readSession(req) {
  const cookie = req.headers.cookie
  if (typeof cookie !== "string" || cookie === "") return null
  const m = cookie.match(/(?:^|;\s*)dsh_access_session=([^;]+)/)
  if (m === null) return null
  const token = m[1]
  const s = sessions.get(token)
  if (s === undefined) return null
  if (s.expiresAt <= Date.now()) { sessions.delete(token); return null }
  return s
}

function clearSession(req, res) {
  const cookie = req.headers.cookie
  if (typeof cookie === "string" && cookie.includes(SESSION_COOKIE + "=")) {
    res.setHeader("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
  }
}

function readShare(req) {
  const cookie = req.headers.cookie
  if (typeof cookie !== "string" || cookie === "") return null
  const m = cookie.match(/(?:^|;\s*)dsh_access_share=([^;]+)/)
  if (m === null) return null
  const token = m[1]
  const share = shares.find((s) => s.token === token)
  if (share === undefined) return null
  if (new Date(share.expiresAt).getTime() <= Date.now()) return null
  return share
}

function validShareByToken(token) {
  const share = shares.find((s) => s.token === token)
  if (share === undefined) return null
  if (new Date(share.expiresAt).getTime() <= Date.now()) return null
  return share
}

function loginPageHtml(errorMessage) {
  const err = errorMessage
    ? `<p class="err" role="alert">${errorMessage.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]))}</p>`
    : ""
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>DSH 访问登录</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
         background: #f5f6f7; color: #1f2329; padding: 16px; }
  @media (prefers-color-scheme: dark) { body { background: #17191c; color: #e8eaed; } }
  .card { width: 100%; max-width: 380px; background: #ffffff; border: 1px solid rgba(0,0,0,.08);
          border-radius: 16px; padding: 24px 20px; }
  @media (prefers-color-scheme: dark) { .card { background: #22252a; border-color: rgba(255,255,255,.1); } }
  h1 { margin: 0 0 4px; font-size: 20px; line-height: 28px; }
  .sub { margin: 0 0 20px; font-size: 13px; opacity: .55; }
  label { display: block; font-size: 13px; margin: 12px 0 6px; opacity: .75; }
  input { width: 100%; height: 42px; padding: 0 12px; font-size: 15px;
          border: 1px solid rgba(0,0,0,.15); border-radius: 10px; background: #fff; color: inherit; }
  @media (prefers-color-scheme: dark) { input { background: #1b1d21; border-color: rgba(255,255,255,.15); } }
  input:focus { outline: none; border-color: #4c6fff; }
  button { width: 100%; height: 44px; margin-top: 20px; border: none; border-radius: 22px;
           background: #4c6fff; color: #fff; font-size: 15px; cursor: pointer; }
  button:active { opacity: .85; }
  .err { margin: 16px 0 0; padding: 8px 10px; font-size: 13px; border-radius: 8px;
         background: rgba(255,59,48,.12); color: #ff3b30; }
</style>
</head>
<body>
  <form class="card" method="post" action="${LOGIN_PATH}">
    <h1>DSH 访问登录</h1>
    <p class="sub">请输入访问账号与密码</p>
    <label for="username">用户名</label>
    <input id="username" name="username" type="text" autocomplete="username" required autofocus>
    <label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">登录</button>
    ${err}
  </form>
</body>
</html>`
}

// 转发时把 Host/Origin 改写成本机 loopback：DSH 的 /api 信任围栏只认 loopback
// 或 --trusted-host，反代是认证+ACL 的信任边界，改写后无需用户带 --trusted-host。
function upstreamHeaders(req) {
  const headers = { ...req.headers }
  headers.host = TARGET_AUTHORITY
  delete headers.origin
  return headers
}

// ── IP ACL ────────────────────────────────────────────────────────────────
function addRule(list, cidr) {
  const s = String(cidr || "").trim()
  if (s === "") return
  const slash = s.indexOf("/")
  const addr = slash === -1 ? s : s.slice(0, slash)
  const prefix = slash === -1 ? null : s.slice(slash + 1)
  const fam = isIP(addr)
  if (fam === 0) return
  const type = fam === 6 ? "ipv6" : "ipv4"
  if (prefix === null) list.addAddress(addr, type)
  else list.addSubnet(addr, Number(prefix), type)
}

const allowList = new BlockList()
const denyList = new BlockList()
for (const c of allowCidrs) addRule(allowList, c)
for (const c of denyCidrs) addRule(denyList, c)
const hasAllow = allowCidrs.length > 0

function isAllowed(ip) {
  if (ip === undefined) return false
  const fam = isIP(ip)
  if (fam === 0) return false
  const type = fam === 6 ? "ipv6" : "ipv4"
  if (denyList.check(ip, type)) return false
  if (!hasAllow) return true
  return allowList.check(ip, type)
}

// ── 审计 ─────────────────────────────────────────────────────────────────
async function audit(action, detail) {
  if (auditPath === null) return
  try {
    await mkdir(dirname(auditPath), { recursive: true })
    await appendFile(auditPath, JSON.stringify({ ts: new Date().toISOString(), action, ...detail }) + "\n")
  } catch { /* 审计失败不阻断请求 */ }
}

// ── 多用户认证 ───────────────────────────────────────────────────────────
function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored || "").split(":")
    if (parts.length !== 3 || parts[0] !== "scrypt") return resolve(false)
    let salt, hash
    try {
      salt = Buffer.from(parts[1], "hex")
      hash = Buffer.from(parts[2], "hex")
    } catch { return resolve(false) }
    scrypt(password, salt, 64, (err, candidate) => {
      if (err) return resolve(false)
      let ok = false
      try { ok = candidate.length === hash.length && timingSafeEqual(candidate, hash) } catch { ok = false }
      resolve(ok)
    })
  })
}

function parseBasicAuth(header) {
  if (typeof header !== "string" || !header.startsWith("Basic ")) return null
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8")
    const idx = decoded.indexOf(":")
    if (idx === -1) return null
    return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) }
  } catch { return null }
}

function parseFormBody(text) {
  const out = {}
  for (const pair of String(text || "").split("&")) {
    if (pair === "") continue
    const idx = pair.indexOf("=")
    const key = decodeURIComponent(idx === -1 ? pair : pair.slice(0, idx)).trim()
    const value = idx === -1 ? "" : decodeURIComponent(pair.slice(idx + 1)).trim()
    if (key !== "") out[key] = value
  }
  return out
}

const failures = new Map() // ip -> { count, resetAt }
function tooManyFailures(ip) {
  const now = Date.now()
  const rec = failures.get(ip)
  if (rec === undefined) return false
  if (now >= rec.resetAt) { failures.delete(ip); return false }
  return rec.count >= 10
}
function recordFailure(ip) {
  const now = Date.now()
  const rec = failures.get(ip)
  if (rec === undefined || now >= rec.resetAt) failures.set(ip, { count: 1, resetAt: now + 60000 })
  else rec.count += 1
}
function clearFailures(ip) { failures.delete(ip) }

/** 认证并返回该用户对象；未配置用户时放行（auth 关闭）。 */
async function authenticate(req, ip) {
  if (users.length === 0) return { user: null, disabled: true }
  if (tooManyFailures(ip)) return { user: null, limited: true }
  const cred = parseBasicAuth(req.headers.authorization)
  if (cred === null) { await audit("auth.failure", { ip, username: null, reason: "no-credentials" }); return { user: null } }
  const match = users.find((u) => u.username === cred.username)
  if (match === undefined || !(await verifyPassword(cred.password, match.passwordHash))) {
    recordFailure(ip)
    await audit("auth.failure", { ip, username: cred.username, reason: "bad-credentials" })
    return { user: null }
  }
  clearFailures(ip)
  return { user: match }
}

// ── 角色分级权限 ─────────────────────────────────────────────────────────
// 写方法集合；viewer 全部禁写，user 禁「管理类」写（settings/workspace/账户），admin 全放。
const SESSION_WRITES = new Set(["session.create", "session.rename", "session.send", "session.stop", "session.remove", "session.delete", "session.clear"])
const ADMIN_WRITES = new Set(["settings.update", "settings.replace", "settings.mutate", "settings.openDocument", "workspace.create", "workspace.rename", "workspace.remove", "workspace.delete"])

// 只读分享的读方法白名单：DSH 读 RPC 也走 POST，按 method 精确放行，其余一律拒绝。
// 注意不能用“写方法黑名单”，DSH 写方法很多（session.prompt/fork/updateQueue/archiveSession…），漏一个就是越权。
const SHARE_READ_METHODS = new Set([
  "host.describe",
  "session.list",
  "session.search",
  "session.history",
  "session.models",
  "workspace.list",
  "skill.list",
  "agentPreset.list",
  "subagent.list",
  "subagent.history",
  "settings.describe",
  "llm.providers",
  "llm.models",
])

function methodAllowed(role, method) {
  if (role === "admin" || role === undefined || role === null) return true
  const isSessionWrite = SESSION_WRITES.has(method)
  const isAdminWrite = ADMIN_WRITES.has(method)
  if (!isSessionWrite && !isAdminWrite) return true // 读方法
  if (role === "user") return isSessionWrite // user 可会话，不可管理
  return false // viewer 禁一切写
}

/** 从 URL 路径或请求体解析 DSH RPC method（/api/session.list 或 body.method）。 */
function extractMethod(req, bodyText) {
  try {
    const pathname = new URL(req.url ?? "/", "http://x").pathname
    if (pathname.startsWith("/api/")) {
      const m = pathname.slice("/api/".length).split("/")[0]
      if (m !== "") return m
    }
  } catch { /* 路径解析失败走 body */ }
  try {
    const parsed = JSON.parse(bodyText)
    if (parsed && typeof parsed.method === "string" && parsed.method !== "") return parsed.method
  } catch { /* 非 JSON 或无 method */ }
  return ""
}

async function readRequestBody(req, maxBytes = 65536) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    chunks.push(chunk)
    total += chunk.length
    if (total > maxBytes) break
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sendForbidden(res, extra) {
  res.writeHead(403, { "content-type": "application/json" })
  res.end(JSON.stringify({ ok: false, error: "forbidden", ...extra }))
}

// ── HTTP 转发 ─────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  const ip = req.socket.remoteAddress
  let pathname = "/"
  try { pathname = new URL(req.url ?? "/", "http://x").pathname } catch { /* keep "/" */ }

  if (req.url === HEALTH_PATH) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, target: `${targetHost}:${targetPort}` }))
    return
  }
  if (!isAllowed(ip)) {
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "forbidden", ip }))
    return
  }

  // 登录页 / 退出登录（不转发 DSH）
  if (pathname === LOGIN_PATH) {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(loginPageHtml(""))
    } else if (req.method === "POST") {
      if (users.length === 0) {
        res.writeHead(302, { location: "/" })
        res.end()
        return
      }
      if (tooManyFailures(ip)) {
        res.writeHead(429, { "content-type": "text/html; charset=utf-8" })
        res.end(loginPageHtml("尝试次数过多，请 1 分钟后再试"))
        return
      }
      const bodyText = await readRequestBody(req)
      const form = parseFormBody(bodyText)
      const username = String(form.username ?? "")
      const password = String(form.password ?? "")
      const match = users.find((u) => u.username === username)
      if (match === undefined || !(await verifyPassword(password, match.passwordHash))) {
        recordFailure(ip)
        await audit("auth.failure", { ip, username: username || null, reason: "login-bad-credentials" })
        res.writeHead(401, { "content-type": "text/html; charset=utf-8" })
        res.end(loginPageHtml("用户名或密码错误"))
        return
      }
      clearFailures(ip)
      const token = issueSession(match)
      res.writeHead(302, {
        location: "/",
        "set-cookie": `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      })
      await audit("auth.login.success", { ip, username: match.username, role: match.role })
      res.end()
    } else {
      res.writeHead(405, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: "method-not-allowed" }))
    }
    return
  }

  if (pathname === LOGOUT_PATH) {
    const m = (req.headers.cookie || "").match(/(?:^|;\s*)dsh_access_session=([^;]+)/)
    if (m) sessions.delete(m[1])
    clearSession(req, res)
    res.writeHead(302, { location: LOGIN_PATH })
    res.end()
    return
  }

  // 只读分享链接：兑换 Cookie 后只允许读。
  if (pathname.startsWith(SHARE_PATH_PREFIX)) {
    const token = pathname.slice(SHARE_PATH_PREFIX.length)
    const share = validShareByToken(token)
    if (share === null) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" })
      res.end("<!doctype html><meta charset=\"utf-8\"><title>分享链接无效</title><p>分享链接无效或已过期。</p>")
      return
    }
    const maxAge = Math.max(1, Math.floor((new Date(share.expiresAt).getTime() - Date.now()) / 1000))
    res.writeHead(302, {
      location: "/",
      "set-cookie": `${SHARE_COOKIE}=${share.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`,
    })
    await audit("share.view", { ip, token: share.token, sessionId: share.sessionId })
    res.end()
    return
  }

  const session = readSession(req)
  if (session !== null) {
    // Cookie 会话：已登录，直接按角色放行。
    const user = users.find((u) => u.username === session.username) ?? null
    if (user === null) {
      clearSession(req, res)
      redirectToLogin(req, res)
      return
    }
    await handleAuthorized(req, res, ip, user)
    return
  }

  // 只读分享：无会话时才生效；POST 需按 RPC method 放行读方法（DSH 读取也走 POST）。
  const share = readShare(req)
  if (share !== null) {
    if (pathname.startsWith("/access/")) {
      await audit("share.denied", { ip, token: share.token, sessionId: share.sessionId, method: req.method, path: pathname })
      sendForbidden(res, { reason: "read-only-share", path: pathname })
      return
    }
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      forward(req, res)
      return
    }
    if (req.method === "POST") {
      const bodyText = await readRequestBody(req)
      const method = extractMethod(req, bodyText)
      if (!SHARE_READ_METHODS.has(method)) {
        await audit("share.denied", { ip, token: share.token, sessionId: share.sessionId, method })
        sendForbidden(res, { reason: "read-only-share", method })
        return
      }
      forwardWithBody(req, res, bodyText)
      return
    }
    await audit("share.denied", { ip, token: share.token, sessionId: share.sessionId, method: req.method })
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "read-only-share" }))
    return
  }

  const { user, limited, disabled } = await authenticate(req, ip)
  if (disabled) {
    forward(req, res)
    return
  }
  if (user === null) {
    if (limited || tooManyFailures(ip)) {
      res.writeHead(429, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: "too-many-attempts" }))
    } else if (wantsHtml(req)) {
      redirectToLogin(req, res)
    } else {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Basic realm="dsh-access"' })
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }))
    }
    return
  }
  await audit("auth.success", { ip, username: user.username, role: user.role })
  await handleAuthorized(req, res, ip, user)
})

function wantsHtml(req) {
  const accept = req.headers.accept
  return typeof accept === "string" && accept.includes("text/html")
}

function redirectToLogin(req, res) {
  const next = encodeURIComponent(req.url ?? "/")
  res.writeHead(302, { location: `${LOGIN_PATH}?next=${next}` })
  res.end()
}

/** 已认证请求的角色权限检查与转发。 */
async function handleAuthorized(req, res, ip, user) {
  // 管理接口只允许 admin：/access/api/* 是插件自身的控制面（用户/配置/隧道/审计）。
  let pathname = "/"
  try { pathname = new URL(req.url ?? "/", "http://x").pathname } catch { /* keep "/" */ }
  if (pathname.startsWith("/access/") && user.role !== "admin") {
    await audit("role.denied", { ip, username: user.username, role: user.role, method: "access-api", path: pathname })
    sendForbidden(res, { reason: "admin-only", path: pathname })
    return
  }

  // 角色权限：非 admin 需按 method 判定（POST 才可能有写操作）。
  if (user.role !== "admin" && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const bodyText = await readRequestBody(req)
    const method = extractMethod(req, bodyText)
    if (!methodAllowed(user.role, method)) {
      await audit("role.denied", { ip, username: user.username, role: user.role, method })
      sendForbidden(res, { reason: "role-not-allowed", method })
      return
    }
    forwardWithBody(req, res, bodyText)
    return
  }

  forward(req, res)
}

function forward(req, res) {
  const upstream = httpRequest({
    host: targetHost,
    port: targetPort,
    method: req.method,
    path: req.url,
    headers: upstreamHeaders(req),
  }, (upRes) => {
    res.writeHead(upRes.statusCode ?? 502, upRes.headers)
    upRes.pipe(res)
  })
  upstream.on("error", (err) => {
    res.writeHead(502, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "upstream-error", message: String(err && err.message) }))
  })
  req.pipe(upstream)
}

function forwardWithBody(req, res, bodyText) {
  const headers = { ...upstreamHeaders(req), "content-length": Buffer.byteLength(bodyText) }
  const upstream = httpRequest({
    host: targetHost,
    port: targetPort,
    method: req.method,
    path: req.url,
    headers,
  }, (upRes) => {
    res.writeHead(upRes.statusCode ?? 502, upRes.headers)
    upRes.pipe(res)
  })
  upstream.on("error", (err) => {
    res.writeHead(502, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "upstream-error", message: String(err && err.message) }))
  })
  upstream.end(bodyText)
}

// ── WebSocket 转发（透传 upgrade；下行只读，各角色均可用）──────────────────
function pipeUpgrade(req, socket, head) {
  const upstream = tcpConnect(targetPort, targetHost, () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
    const raw = req.rawHeaders
    for (let i = 0; i < raw.length; i += 2) {
      const key = raw[i].toLowerCase()
      if (key === "host") { lines.push(`${raw[i]}: ${TARGET_AUTHORITY}`); continue }
      if (key === "origin") continue
      lines.push(`${raw[i]}: ${raw[i + 1]}`)
    }
    lines.push("\r\n")
    upstream.write(lines.join("\r\n"))
    if (head && head.length > 0) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  upstream.on("error", () => socket.destroy())
  socket.on("error", () => upstream.destroy())
}

server.on("upgrade", async (req, socket, head) => {
  const ip = socket.remoteAddress
  if (!isAllowed(ip)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
    socket.destroy()
    return
  }
  // 会话优先于分享：已登录浏览器即使残留分享 Cookie 也按账号角色走。
  const session = readSession(req)
  if (session !== null) {
    const user = users.find((u) => u.username === session.username) ?? null
    if (user !== null) {
      pipeUpgrade(req, socket, head)
      return
    }
  }
  if (readShare(req) !== null) {
    pipeUpgrade(req, socket, head)
    return
  }
  const auth = await authenticate(req, ip)
  if (!auth.disabled && auth.user === null) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n")
    socket.destroy()
    return
  }
  pipeUpgrade(req, socket, head)
})

server.on("error", (err) => {
  console.error("proxy: server error:", err && err.message)
  process.exit(1)
})

server.listen(port, bind, () => {
  console.log(`proxy: listening on ${bind}:${port} -> ${targetHost}:${targetPort} (users=${users.length})`)
})

process.on("SIGTERM", () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1000).unref()
})
