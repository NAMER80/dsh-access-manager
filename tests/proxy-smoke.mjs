// dsh-access-manager 前置反代离线冒烟测试。
//
// 起一个假 DSH 目标服务 + 一个真实 proxy.js 子进程，验证：
//   - 健康检查、无会话浏览器 302 登录页、错误密码 401、正确登录发 Cookie
//   - 会话 Cookie 访问转发、Basic Auth 兼容、share 只读白名单（读放行/写 403）
//   - WebSocket upgrade 经分享 Cookie 透传
//   - deny CIDR 生效
//
// 运行：node tests/proxy-smoke.mjs

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request as httpRequest } from "node:http"
import { randomBytes, scryptSync } from "node:crypto"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"

const PROXY = join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "proxy.js")
const TARGET_PORT = 3198
const PROXY_PORT = 18090
const PROXY2_PORT = 18091

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 64)
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`
}

async function waitHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__dsh_access_health`)
      if (r.ok) return
    } catch { /* 等待子进程起来 */ }
    await sleep(150)
  }
  throw new Error(`proxy on ${port} health timeout`)
}

function startProxy(config) {
  const child = spawn(process.execPath, [PROXY, "--config", JSON.stringify(config)], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  child.stdout.on("data", (d) => { output += d.toString() })
  child.stderr.on("data", (d) => { output += d.toString() })
  return { child, getOutput: () => output }
}

async function stopProxy(p) {
  if (p.child.exitCode === null) p.child.kill()
  await new Promise((resolve) => p.child.once("exit", resolve))
}

function cookieValue(setCookie, name) {
  const m = String(setCookie || "").match(new RegExp(`${name}=([^;]+)`))
  return m ? m[1] : null
}

// 假 DSH 目标服务。
const target = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("target-ok")
    return
  }
  if (req.method === "POST" && req.url.startsWith("/api/")) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, path: req.url }))
    return
  }
  res.writeHead(404)
  res.end("not-found")
})
target.on("upgrade", (_req, socket) => {
  socket.write([
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Accept: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n"))
})
await new Promise((resolve) => target.listen(TARGET_PORT, "127.0.0.1", resolve))

const auditDir = await mkdtemp(join(tmpdir(), "dsh-proxy-smoke-"))
const future = new Date(Date.now() + 3600_000).toISOString()

const p1 = startProxy({
  targetHost: "127.0.0.1",
  targetPort: TARGET_PORT,
  bind: "127.0.0.1",
  port: PROXY_PORT,
  allowCidrs: [],
  denyCidrs: [],
  users: [
    { username: "alice", passwordHash: hashPassword("pw123"), role: "admin" },
    { username: "bob", passwordHash: hashPassword("pw123"), role: "viewer" },
  ],
  shares: [{ token: "t1", sessionId: "s1", note: "", expiresAt: future }],
  auditPath: join(auditDir, "audit.jsonl"),
})
await waitHealth(PROXY_PORT)

try {
  // 1. 健康检查。
  const health = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).target, "127.0.0.1:3198")

  // 2. 浏览器无会话 → 302 登录页（浏览器 Accept 是 text/html）。
  const anon = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { accept: "text/html" },
    redirect: "manual",
  })
  assert.equal(anon.status, 302)
  assert.match(anon.headers.get("location") || "", /__dsh_access_login/)

  // 3. 登录页 GET 200。
  const loginPage = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_login`)
  assert.equal(loginPage.status, 200)

  // 4. 错误密码 401。
  const badLogin = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=alice&password=wrong",
    redirect: "manual",
  })
  assert.equal(badLogin.status, 401)

  // 5. 正确登录 302 + 会话 Cookie。
  const goodLogin = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=alice&password=pw123",
    redirect: "manual",
  })
  assert.equal(goodLogin.status, 302)
  const sessionCookie = cookieValue(goodLogin.headers.get("set-cookie"), "dsh_access_session")
  assert.ok(sessionCookie, "应下发会话 Cookie")

  // 6. 会话 Cookie 访问 / → 转发到目标。
  const authed = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { cookie: `dsh_access_session=${sessionCookie}` },
  })
  assert.equal(authed.status, 200)
  assert.equal(await authed.text(), "target-ok")

  // 7. Basic Auth 兼容。
  const basic = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { authorization: "Basic " + Buffer.from("alice:pw123").toString("base64") },
  })
  assert.equal(basic.status, 200)

  // 7b. viewer 不得访问 /access/* 管理接口。
  const viewerLogin = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=bob&password=pw123",
    redirect: "manual",
  })
  assert.equal(viewerLogin.status, 302)
  const viewerCookie = cookieValue(viewerLogin.headers.get("set-cookie"), "dsh_access_session")
  assert.ok(viewerCookie)
  const viewerAudit = await fetch(`http://127.0.0.1:${PROXY_PORT}/access/api/audit`, {
    headers: { cookie: `dsh_access_session=${viewerCookie}` },
  })
  assert.equal(viewerAudit.status, 403)
  const viewerUserWrite = await fetch(`http://127.0.0.1:${PROXY_PORT}/access/api/users`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `dsh_access_session=${viewerCookie}` },
    body: JSON.stringify({ username: "evil", password: "pw123", role: "admin" }),
  })
  assert.equal(viewerUserWrite.status, 403)

  // 7c. 退出登录后旧会话 Cookie 应立即失效。
  await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_logout`, {
    headers: { cookie: `dsh_access_session=${sessionCookie}` },
    redirect: "manual",
  })
  const afterLogout = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { accept: "text/html", cookie: `dsh_access_session=${sessionCookie}` },
    redirect: "manual",
  })
  assert.equal(afterLogout.status, 302)

  // 7d. 无凭据 API 请求不计入登录限流：12 次后正确密码仍可登录。
  for (let i = 0; i < 12; i++) {
    await fetch(`http://127.0.0.1:${PROXY_PORT}/`, { headers: { accept: "application/json" } })
  }
  const loginAfterAnon = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=alice&password=pw123",
    redirect: "manual",
  })
  assert.equal(loginAfterAnon.status, 302, "无凭据请求不应触发限流")

  // 8. 分享链接兑换 → 302 + 分享 Cookie。
  const redeem = await fetch(`http://127.0.0.1:${PROXY_PORT}/__dsh_access_share/t1`, { redirect: "manual" })
  assert.equal(redeem.status, 302)
  const shareCookie = cookieValue(redeem.headers.get("set-cookie"), "dsh_access_share")
  assert.ok(shareCookie, "应下发分享 Cookie")

  // 9. 分享 Cookie GET / → 200。
  const shared = await fetch(`http://127.0.0.1:${PROXY_PORT}/`, {
    headers: { cookie: `dsh_access_share=${shareCookie}` },
  })
  assert.equal(shared.status, 200)

  // 10. 分享读方法放行（DSH 读也走 POST）。
  const readRpc = await fetch(`http://127.0.0.1:${PROXY_PORT}/api/session.list`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `dsh_access_share=${shareCookie}` },
    body: JSON.stringify({ type: "client-request", rpcId: "00000000-0000-4000-8000-000000000001", method: "session.list", payload: {} }),
  })
  assert.equal(readRpc.status, 200)
  assert.equal((await readRpc.json()).path, "/api/session.list")

  // 11. 分享写方法 403。
  const writeRpc = await fetch(`http://127.0.0.1:${PROXY_PORT}/api/session.create`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `dsh_access_share=${shareCookie}` },
    body: JSON.stringify({ type: "client-request", rpcId: "00000000-0000-4000-8000-000000000002", method: "session.create", payload: {} }),
  })
  assert.equal(writeRpc.status, 403)
  assert.equal((await writeRpc.json()).reason, "read-only-share")

  // 12. WebSocket upgrade 经分享 Cookie 透传。
  await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: PROXY_PORT,
      path: "/api/events.mux",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        cookie: `dsh_access_share=${shareCookie}`,
      },
    })
    req.on("upgrade", (res, socket) => {
      assert.equal(res.statusCode, 101)
      socket.destroy()
      resolve()
    })
    req.on("error", reject)
    req.end()
  })

  // 13. deny CIDR 生效（第二个反代实例只 deny 127.0.0.1）。
  const p2 = startProxy({
    targetHost: "127.0.0.1",
    targetPort: TARGET_PORT,
    bind: "127.0.0.1",
    port: PROXY2_PORT,
    allowCidrs: [],
    denyCidrs: ["127.0.0.1/32"],
    users: [],
    shares: [],
    auditPath: join(auditDir, "audit2.jsonl"),
  })
  await waitHealth(PROXY2_PORT)
  try {
    const denied = await fetch(`http://127.0.0.1:${PROXY2_PORT}/`, { redirect: "manual" })
    assert.equal(denied.status, 403)
  } finally {
    await stopProxy(p2)
  }

  console.log("proxy-smoke: all assertions passed (auth/login/share/ACL/WS)")
} finally {
  await stopProxy(p1)
  target.close()
  await rm(auditDir, { recursive: true, force: true }).catch(() => {})
}
