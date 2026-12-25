// dsh-access-manager 宿主半区冒烟测试（离线，无需 DSH 实例）。
//
// 目的：在作者重启 DSH 之前，先证明 v1.6/v1.7 的宿主端路由能独立工作：
//   - GET /access/api/frps-config 按当前设置生成四段配置（frps.toml/ini、Docker Compose、frpc.ini）
//   - GET /access/api/config 既有路由不回归
//
// 运行：node tests/host-smoke.mjs

import assert from "node:assert/strict"
import { apply } from "../lib/index.js"

/** 构造一个最小 mock ctx，满足 apply() 需要的注入面。 */
function mockCtx(rawConfig) {
  let route = null
  let guardFn = null
  const effects = []

  const sctx = {
    settings: {
      register(_ns, _schema, _opts) {
        return {
          get: () => ({ ...rawConfig }),
          async update(patch) { Object.assign(rawConfig, patch) },
        }
      },
    },
  }

  const tctx = {
    effect(fn) { effects.push(fn()); return () => {} },
    tools: {
      guard(fn) { guardFn = fn; effects.push(fn); return () => {} },
    },
  }

  const ctx = {
    get(_name) { return undefined },
    inject(deps, cb) {
      if (deps.includes("settings")) cb(sctx)
      if (deps.includes("tools")) cb(tctx)
    },
    effect(fn, label) {
      // cordis 的 effect 立即执行并保留清理器；这里立即执行，清理器丢弃。
      try { const off = fn(); if (typeof off === "function") effects.push({ label, off }) } catch { /* 忽略 teardown 错误 */ }
      return () => {}
    },
    webServer: {
      register(r) { route = r; return () => {} },
    },
  }

  return { ctx, getRoute: () => route, getGuard: () => guardFn }
}

/** 用假 req/res 调用路由 handler。 */
function callRoute(route, req) {
  return new Promise((resolve) => {
    let status = 0
    const res = {
      writeHead(s, _headers) { status = s },
      end(chunk) {
        const text = String(chunk || "")
        resolve({ status, body: text ? JSON.parse(text) : {} })
      },
    }
    Promise.resolve(route.handler(req, res)).catch((err) => {
      resolve({ status, error: String(err) })
    })
  })
}

const rawConfig = {
  proxyEnabled: false,
  proxyBind: "0.0.0.0",
  proxyPort: 8080,
  tunnelEnabled: false,
  tunnelBackend: "frp",
  frpServer: "vps.example.com:7000",
  frpToken: "sekrit",
  frpRemotePort: 8081,
  frpTls: true,
  tunnelHostname: "dsh.example.com",
  cloudflaredTunnelName: "",
  cloudflaredTunnelHostname: "",
  tailscaleFunnel: false,
  allowCidrs: [],
  denyCidrs: [],
  lanHosts: [],
  allowedTools: ["edit"],
  deniedTools: ["pwsh"],
  users: [],
  shares: [],
}

const instance = mockCtx(rawConfig)
apply(instance.ctx, rawConfig)
const route = instance.getRoute()
assert.ok(route, "apply 应注册 /access/api prefix 路由")

const frps = await callRoute(route, {
  method: "GET",
  url: "/access/api/frps-config",
  headers: { host: "127.0.0.1:3080" },
  socket: { remoteAddress: "127.0.0.1" },
})

assert.equal(frps.status, 200, "frps-config 应返回 200")
assert.equal(frps.body.ok, true)
assert.match(frps.body.serverToml, /bindPort = 7000/)
assert.match(frps.body.serverToml, /auth\.method = "token"/)
assert.match(frps.body.serverToml, /vhostHTTPPort = 8080/)
assert.match(frps.body.serverToml, /vhostHTTPSPort = 8443/)
assert.match(frps.body.serverIni, /\[common\]/)
assert.match(frps.body.clientIni, /type = https/)
assert.match(frps.body.clientIni, /custom_domains = dsh\.example\.com/)
assert.match(frps.body.dockerCompose, /snowdreamtech\/frps/)
assert.match(frps.body.note, /vhost_https_port/)

const cfg = await callRoute(route, {
  method: "GET",
  url: "/access/api/config",
  headers: { host: "127.0.0.1:3080" },
  socket: { remoteAddress: "127.0.0.1" },
})
assert.equal(cfg.status, 200)
assert.equal(cfg.body.ok, true)
assert.equal(cfg.body.proxyPort, 8080)

// 工具 guard：白名单只放行 edit，黑名单拒绝 pwsh。
const guard = instance.getGuard()
assert.ok(guard, "tools.guard 应被注册")
assert.equal(guard({ name: "edit" }), undefined)
assert.match(String(guard({ name: "pwsh" })), /禁止/)
assert.match(String(guard({ name: "read" })), /白名单/)

console.log("host-smoke: all assertions passed (frps-config + config + tool guard)")
