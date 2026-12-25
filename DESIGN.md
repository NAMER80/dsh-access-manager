# dsh-access-manager 设计文档

> 一句话定位：让 DeepSeek Harness（DSH）Web GUI 的**访问面**变得可见、可控、可审计 —— 从"谁能打开、从哪里打开、要不要密码"逐步做到"多用户分级权限"。

本文档记录完整愿景与路线图。**当前只实现 v0.1（最小闭环）**，其余版本按需、按能力推进。

---

## 1. 背景与现状调研

### 1.1 已有插件（已克隆到 `../reference/` 供研究）

| 项目 | 解决了什么 | 不足 |
|---|---|---|
| [`dsh-webui-auth`](../reference/dsh-webui-auth/) | HTTP/传输层登录认证（静态资源 + /api + WebSocket 四层拦截，HttpOnly 会话，SHA-256 加盐） | 靠**给核心包打补丁**实现，DSH 升级后要自动重打、需重启两次，脆弱 |
| [`dsh-tailscale-console`](../reference/dsh-tailscale-console/) | 基于 Tailscale 的远程访问面板（HTTPS 入口开关、健康检查、ACL 生成） | **锁死 Tailscale**、偏 macOS、无认证无 IP ACL |

**结论**：密码登录有人做了、公网访问面板也有人做了，但**没有一个把「公网开关 + IP 权限 + 用户密码」合成一个通用面板**的插件。这就是本项目的空白。

### 1.2 DSH 架构约束（从官方源码确认，决定我们"能做什么"）

这些是硬约束，写插件前必须知道：

| # | 事实 | 对我们的影响 |
|---|---|---|
| 1 | 监听地址是**启动期一次性绑定**，无运行时 re-bind | 「公网开关」不能靠改 DSH 自己的 bind，要靠**前置代理/隧道的启停**（子进程，可热控） |
| 2 | `dsh-host-webserver` 的 host schema 只允许 `127.0.0.1` / `0.0.0.0`，且 CLI 层又拒绝 `0.0.0.0` | 想绑所有网卡得用 `--patch` 覆盖，或干脆永远 `127.0.0.1` + 前置代理 |
| 3 | WebServer **没有全局中间件钩子**；`/api` 归 connection 插件独占 | 认证/ACL 想"挡在 DSH 前面"，要么学 auth 插件**给核心打补丁**（脆弱），要么放**前置反代**（干净） |
| 4 | 设置系统是一等公民（`ctx.settings` + schemastery schema → 自动生成表单） | **GUI 面板是最好做的一层**，几乎不用手写 UI |
| 5 | 有 `dsh-subprocess` / `dsh-native-command` / `shell` | 插件可以 spawn `cloudflared`/`frp`/`tailscale`/`caddy` 子进程，隧道生命周期可运行时管理 |
| 6 | 信任围栏（`trustedHosts`）只防 DNS rebinding，**不是认证** | 任何对外暴露都必须另加真认证，否则等于裸奔 |

### 1.3 双面插件结构（本项目采用的模板）

一个 DSH 插件可以同时有 host 半边 + browser 半边，靠 package.json 里的两个清单字段声明：

```jsonc
{
  "main": "lib/index.js",              // host 半边
  "exports": { ".": "./lib/index.js", "./client": "./lib/client.js" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },   // 组合包层
    "client": { "platform": "web", "inject": [...] } // 浏览器半边清单
  }
}
```

`cordis.patch.yml` 只需一行 insert；`dsh-client-modules` 会扫描声明了 `dsh.client` 的包，从 `exports["./client"]` 自动挂载浏览器半边。

---

## 2. 愿景（长期）

一个 DSH 的"访问控制台"：

1. **可见**：一眼看到当前暴露状态（监听地址、公网 URL、谁在登录）。
2. **可控**：GUI 里一键开关局域网/公网访问、管理 IP 白名单、设置用户密码。
3. **可审计**：谁、什么时候、从哪个 IP、做了什么，都有记录。
4. **主权**：不强制依赖某个云服务，自托管方案（frp/WireGuard）也能一键用。

---

## 3. 版本路线图（增量式，从简单到复杂）

> 原则：每一版都能独立跑通、独立交付，不贪多。复杂功能往后放。

### v0.1 —— 只读状态面板（✅ 已完成并实机验证）

**目标**：把"插件能跑起来 + 面板能显示"整条链路打通。

- host 半边注册 `/access/api/status` 只读端点
- browser 半边在「设置 → 访问管理」渲染状态卡片
- 显示：监听 host、port、trustedHosts、lanAddresses
- 带 DNS-rebinding 信任围栏（为后续写操作打底）

**刻意不做**：任何写操作、任何子进程、任何核心补丁。

### v0.2 —— 配置持久化 + IP 白名单/黑名单（✅ 已完成并实机验证）

**目标**：引入 `ctx.settings`，让面板能"存东西"。

- 用 schemastery 定义 settings namespace（`access-manager`）：`{ allowCidrs: string[], denyCidrs: string[] }`
- 面板上可编辑、校验（CIDR 格式）、持久化到 `~/.dsh/` 设置文件
- **关键决策**：这一版只"存"不"执行"（enforce 留给 v0.3），先把表单/校验/持久化做对
- 学会用 `installSettingsSection` 或手写 `settings.register` 把插件 Config 接进设置系统

### v0.3 —— 前置反代子进程 + IP ACL 真正生效（✅ 已完成并实机验证）

**目标**：第一个"真正能挡人"的版本。核心思想见 §4。

- 用 `ctx.subprocess` 拉起一个前置反代（首选 **caddy**：单二进制、自带 basic auth、ACL 用 `@` 匹配 + `allow`/`deny`）
- 「公网开关」= 启停该子进程（热切换，无需重启 DSH）
- IP ACL 在 caddy 层执行（`remote_ip` matcher），不碰 DSH 核心
- 面板显示：隧道状态、公网 URL、健康检查

### v0.4 —— 密码认证（✅ 已完成并实机验证）

**目标**：给对外访问加一层真认证。二选一：

- **A（推荐）**：caddy `basic_auth`（零补丁、干净）
- **B**：复用/整合 `dsh-webui-auth` 的登录页体验（深度集成但带核心补丁）

凭据用 `dsh-credentials` + `role('secret')` 存，永不回传前端明文；登录失败限流。

### v1.0 —— 多用户 + 分级权限 + 审计（✅ 已完成并实机验证）

**目标**：从"单人密码"升级为"多人协作"。这是本项目与现有插件的**核心差异化**。

- 多账户：管理员邀请协作者
- 角色/权限：只读（看会话） / 受限（只跑白名单工具） / 完全控制
- 审计日志：登录、登出、权限变更、关键操作（谁/何时/IP/做了什么）
- 数据模型要提前想好（见 §5 待定决策）

### v1.1 —— 公网隧道（✅ 已完成并实机验证）

**目标**：在反代之外再加一层隧道，让公网访问者能进来，且**永远先过反代**（IP ACL + 认证 + 角色，绝不裸奔）。

- 后端矩阵：cloudflared（免账号 quick tunnel）/ tailscale（serve，tailnet）/ frp（自建 frps）
- 每个后端实现 `detect()`（探测二进制 + 登录状态）+ `start()`（返回 stop/getUrl/getError）
- 检测优先：未装/未登录 → 面板显示「不可用 + 安装提示」，不静默失败
- 反代 Host 改写 + 删 Origin（`upstreamHeaders`），免 `--trusted-host` 低配方案

### v1.2 —— 自定义域名 + 页面设计规范（✅ 已完成并实机验证）

**目标**：补齐三个打磨点——① 次级按钮可见性；② 自定义域名；③ 沉淀页面设计规范。

- 次级按钮（关闭/删除/刷新等）加 `--dsw-alias-bg-module-platform` 底衬，非高亮时与背景可分辨（与下拉选择器同款）
- 新增 `tunnelHostname` 配置（settings namespace），按后端解释：frp HTTP vhost（`type=http` + `custom_domains`，frps 需开 `vhost_http_port`）/ tailscale 与 cloudflared 快速隧道不支持（v1.2.1 已修正，tailscale 不再覆盖展示 URL）
- 面板「远程隧道」组新增「自定义域名」输入框（仅 frp 后端显示；显式保存，改配置时隧道运行中自动重启应用）
- 新增 [`UI_DESIGN.md`](UI_DESIGN.md)：页面设计规范（复刻通用设置的布局/控件/主题变量约定）

### v1.3 —— 登录页 + 会话保持（✅ 已完成并实机验证）

**目标**：把浏览器 Basic Auth 弹窗换成正式登录页，移动端更好用；登录后 Cookie 会话保持 7 天，不用每次输密码。

- `proxy.js` 新增 `GET/POST /__dsh_access_login`：移动端友好的登录页（viewport 适配、明暗主题），POST 校验用户密码，成功发 HttpOnly Cookie（`dsh_access_session`，SameSite=Lax，7 天）并 302 到 `/`
- 新增 `POST /__dsh_access_logout`：清 Cookie 并回登录页
- 认证优先级：Cookie 会话 → Basic Auth（curl/API 兼容）；浏览器无会话时 302 到登录页，API 无凭据时仍 401 + `WWW-Authenticate`
- 登录失败限流沿用（10 次/分钟 429）；审计新增 `auth.login.success` / `auth.failure`
- 面板「当前访问状态」新增冲突插件检测：检测到 `dsh-webui-auth` / `dsh-tailscale-console` 时显示互斥警告

### v1.4 —— 工具白名单 / 黑名单（✅ 已实现，待实机验证）

**目标**：给「受限」铺底——面板可配置全局工具白名单/黑名单，宿主端通过 `ctx.tools.guard()` 强制生效，被拒调用写审计。

- settings 新增 `allowedTools` / `deniedTools`（string[]，空 = 不限制）
- 宿主端注入 `tools` 服务，注册单调 guard：黑名单优先拒绝；白名单非空时只放行列表内工具；拒绝原因写审计 `tool.denied`
- 面板新增「工具白名单 / 黑名单」组（两个 textarea，显式保存）
- 说明：这是全局工具限制（所有角色生效）；按角色区分工具权限需要 DSH 会话与代理用户打通，留给后续版本

### v1.5 —— 只读分享链接（✅ 已完成并实机验证）

**目标**：生成限时只读链接，无需账号即可查看 DSH，不能发送/修改。

- settings 新增 `shares`（token / sessionId / note / expiresAt）
- 宿主端 `GET/POST /access/api/shares`：创建（默认 60 分钟，5 分钟～24 小时）、撤销、列表；变更后自动重启反代以加载新 shares
- 反代新增 `GET /__dsh_access_share/<token>`：校验有效期，发 `dsh_access_share` Cookie 并 302 到 `/`
- 持有 share Cookie 的请求：按读方法白名单放行读 RPC（DSH 读也走 POST），写方法一律 403 `read-only-share` 并写审计 `share.denied`；WebSocket 放行（只读事件流）；会话 Cookie 优先于分享 Cookie
- 面板新增「只读分享链接」组：创建、打开、撤销
- 已知限制：只读作用于整个 Web UI（不能按单个会话裁剪），按会话裁剪需要 DSH 核心支持

### v1.6 —— 生产级公网入口（✅ 已实现，待实机验证）

**目标**：让公网入口可稳定、可预期，而不是只有 cloudflared 随机域名。

- settings 新增 `cloudflaredTunnelName` / `cloudflaredTunnelHostname`（Named Tunnel，固定域名）、`tailscaleFunnel`（tailscale serve 升级为公网 HTTPS）、`frpTls`（frp HTTPS 虚拟主机）
- `tunnels.js`：
  - cloudflared：配置隧道名后改跑 `cloudflared tunnel run <name>`，URL 为 `https://<hostname>`
  - tailscale：`tailscaleFunnel=true` 时跑 `tailscale funnel --bg`，URL 仍为机器 FQDN；停止时先 `funnel reset` 再 `serve reset`
  - frp：`frpTls=true` 且配置自定义域名时生成 `type=https` + `custom_domains`，URL 为 `https://<hostname>`；`buildFrpIni` 抽成纯函数供配置生成器复用
- 面板「远程隧道」按后端显示：frp 的 HTTPS 开关、cloudflared 的 Named Tunnel 名称/域名、tailscale 的 Funnel 开关

### v1.7 —— 主权访问：frps 配置生成器 + NAS 部署（✅ 已实现，待实机验证）

**目标**：让"自托管 frp"这条路径对 NAS/VPS 用户一键可落地——插件直接生成服务端和客户端配置。

- 宿主端新增 `GET /access/api/frps-config`：按当前 frp 设置生成
  - `frps.toml`（frp 0.52+）与 `frps.ini`（旧版）：bind_port / token / vhost_http_port / vhost_https_port
  - Docker Compose（snowdreamtech/frps，network_mode: host）
  - 本机 `frpc.ini`（复用 `buildFrpIni`，与 v1.6 一致）
- 面板 frp 区块新增「生成 frps 服务端配置」按钮，生成后以只读文本框展示全部片段和说明
- 部署说明写入 README：VPS/NAS 上 `docker compose up -d` 起 frps → 插件里填 frps 地址/token/域名 → 开隧道即可

### 未来 / 理想（能力到位再做）

- **平台级贡献**：把"访问控制原语（认证/ACL/隧道钩子）"提成 DSH 核心能力并向上游提交 PR —— 一次性修好，所有后来者受益（80k+ star 项目的真实杠杆）
- **主权访问**：自托管 frp + WireGuard/mTLS，打包给 NAS 用户一键用
- **只读分享链接**：把你的 agent 会话以只读方式分享 1 小时，链接过期

---

## 4. 核心架构（从 v0.3 起）

**一句话原则：DSH 永远只听 `127.0.0.1`，本插件负责管理"外面这一层"。**

```
外部访问者
   │
   ▼
前置层（caddy / frp / cloudflared / Tailscale Serve）  ← 本插件管理的子进程
   ├─ 认证（basic auth / 登录页）
   ├─ IP ACL（allow/deny CIDR）
   └─ → 127.0.0.1:3080（DSH，永远不直接对外）
        │
        ▼
   dsh-access-manager 宿主半区（提供 /access/api/* 控制接口）
        │
        ▼
   设置面板「访问管理」（本插件的浏览器半区）
```

**为什么这么设计**：

- 绕过约束 #1/#2：不改 DSH bind，用子进程启停实现热切换
- 绕过约束 #3：认证/ACL 放在前置层，不碰核心、不补丁
- 复用约束 #4/#5：面板用 settings + slot 实现，隧道用 subprocess 实现

**子进程生命周期状态机（v0.3 需要认真设计）**：

```
stopped ⇄ starting → running → stopping → stopped
                ↘ failed（记录 stderr 供面板展示）
```

- 启动失败要回传 stderr；面板显示原因，不能静默失败
- DSH 关闭时子进程要随 composition teardown 一起回收（`ctx.effect` 返回清理函数）
- 参考 `dsh-tailscale-console` 的 `serveSet`：跑命令 → 验证 → 失败重试

---

## 4.5 公网隧道（v1.1 起）

### 4.5.1 架构

公网隧道在「前置反代」之外再加一层，让**互联网**上的访问者也能进来。隧道**永远指向前置反代**（`127.0.0.1:8080`），而不是直连 DSH —— 这样公网流量复用反代的 IP ACL + 多用户认证 + 角色，绝不裸奔：

```
公网访问者（4G/5G、任意网络）
   │
   ▼
隧道（cloudflared / tailscale serve / frp）  ← 本插件管理的子进程/守护
   │  （把公网流量转发到本地 127.0.0.1:8080）
   ▼
前置反代 lib/proxy.js（127.0.0.1:8080）      ← IP ACL + 多用户认证 + 角色
   │
   ▼
DSH（127.0.0.1:3080，永远不直接对外）
```

**关键规则**：隧道开关依赖反代 —— 开启隧道时若反代未运行，先自动拉起反代（否则公网裸奔）。

### 4.5.2 后端矩阵（尽可能多实现、按可用性降级）

| backend | 原理 | 依赖 | 公网 URL 来源 | 生命周期模型 |
|---|---|---|---|---|
| `cloudflared` | Cloudflare quick tunnel | 只需 `cloudflared` 单二进制，**无需账号** | 输出里的 `https://*.trycloudflare.com` | 持有的子进程（`cloudflared tunnel --url ...`） |
| `tailscale` | tailnet 的 Serve/Funnel | `tailscale` 二进制 + 已 `tailscale up` 登录 | MagicDNS `https://<machine>.<tailnet>.ts.net` | 守护进程（`tailscale serve --bg` / `reset`） |
| `frp` | 自建 frps 反代 | `frpc` 二进制 + 一台跑 `frps` 的服务器 | `http://<frps-host>:<remote-port>` | 持有的子进程（`frpc -c <cfg>`） |

- **检测优先**（决策 #6）：每个后端 `detect()` 只探测二进制是否存在 + 登录/配置是否就绪；未装/未登录则面板显示「不可用 + 安装提示」，不静默失败。
- **WireGuard / mTLS** 属系统级 VPN/证书，需要 OS 网络配置，**超出本插件范围**（列入路线图，不在 v1.1 实现）。

### 4.5.3 配置（settings namespace `access-manager` 新增）

```js
tunnelEnabled:  z.boolean().default(false),   // 隧道开关（独立于 proxyEnabled）
tunnelBackend:  z.union([z.const("cloudflared"), z.const("tailscale"), z.const("frp")]).default("cloudflared"),
frpServer:      z.string().default(""),        // frps 服务器 host:port
frpToken:       z.string().default(""),        // frps 认证 token（非敏感，可回显）
frpRemotePort:  z.number().min(1).max(65535).default(0), // 0 = 让 frps 分配
tunnelHostname: z.string().default(""),        // 自定义域名（v1.2 起，按后端解释）
```

**自定义域名（v1.2）按后端解释**：

| backend | 行为 | 前提 |
|---|---|---|
| `tailscale` | **不支持**：tailscale serve 固定使用机器 MagicDNS FQDN（CLI 无 `--hostname` 参数），插件只展示该 FQDN | — |
| `frp` | 改用 HTTP 虚拟主机模式（ini 写 `type=http` + `custom_domains`），URL 为 `http://<hostname>` | frps 需开启 `vhost_http_port` |
| `cloudflared` | **不支持**：quick tunnel 域名随机，自定义域名需 Named Tunnel + Cloudflare 账号，超出本插件范围 | — |

> 仅当 `tunnelHostname` 非空且后端为 `frp` 时生效；留空 = 各后端默认 URL。改配置时若隧道运行中会自动重启以应用（见 4.5.4 状态机）。

### 4.5.4 隧道状态机（独立于反代状态机）

```
stopped ⇄ starting → running → stopping → stopped
                ↘ failed（记录 stderr / 未登录 / 未安装原因）
```

- `startTunnel()`：先 `detect()` → 不可用则 `failed(hint)`；确保反代 running（否则先 `startProxy()`）→ 拉起后端 → 轮询解析公网 URL → `running`。
- `stopTunnel()`：`terminate()`（子进程型）或 `tailscale serve reset`（守护型）。
- teardown：插件卸载/DSH 关闭时随 `ctx.effect` 回收。

### 4.5.5 后端接口（`lib/tunnels.js`，纯函数、DSH 无关、可单测）

```js
// 每个后端实现：
{
  id, label, installHint,
  async detect()   -> { available: boolean, path?: string, reason?: string }
  async start(ctx) -> { kind: 'subprocess'|'daemon', stop, getUrl, handle? }
}
```

- `start()` 返回 `getUrl()`（轮询/解析公网 URL）+ `stop()`（幂等回滚）。
- 后端内部用 `node:child_process`（一次性命令用 `execFile`，长驻用 `spawn` + 跟踪句柄），与反代的 `ctx.subprocess` 解耦，便于独立测试。

---

## 5. 关键决策点（待拍板，会显著影响实现）

| # | 决策 | 选项 | 倾向 |
|---|---|---|---|
| 1 | 前置反代选型 | caddy / nginx / 自研 node http / 直接调 frp | **caddy**（单二进制、自带 auth+ACL、配置简单） |
| 2 | 后端范围 | 只 Tailscale / 只 cloudflared / 多后端 | 先 **caddy + cloudflared**，再按需扩展 |
| 3 | 认证形态 | 反代 basic auth / WebUI 登录页 | 先 **basic auth**（v0.4-A），登录页后补 |
| 4 | 权限数据模型 | 自建用户表 / 复用 dsh 会话体系 | v1.0 时再定，先画 ER 图 |
| 5 | 目标平台 | Windows / Linux / macOS / NAS | 先 **Windows+Linux**，隧道二进制按平台分发 |
| 6 | 隧道二进制怎么来 | 打包进插件 / 检测系统已有 / 自动下载 | 先**检测系统已有**，避免体积爆炸 |

> **v1.0 已定**（取代上面的「待定」）：前置反代未用 caddy，而是插件自带的自包含 Node 反代 `lib/proxy.js`（零外部依赖，HTTP + WebSocket 透传 + IP ACL + Basic Auth + 角色），因为 caddy 不在本机、且 Node 反代可完全离线验证。caddy/cloudflared 作为未来可选的「生产级 TLS」后端仍保留在路线图。

### 5.1 数据模型（ER，v1.0 已定）

```
User ──< 属于 >── Role          Role ∈ { admin, user, viewer }
 │                     │
 │ username (PK)        │
 │ passwordHash(scrypt) │
 │ role                 │
 └────────┬─────────────┘
          │ 1:N
          ▼
AuditLogEntry
 ├ ts (ISO8601)
 ├ action        # auth.success / auth.failure / role.denied / user.create / user.update / user.remove / config.update / proxy.toggle
 ├ ip            # 来源 IP
 ├ username?     # 相关用户
 ├ role? / method? / enabled? / allowCidrs? / denyCidrs?
 └ 追加式 JSONL（~/.dsh/storages/access-manager/audit.jsonl），只追加不改写
```

- `User` 存在 settings namespace `access-manager`（`~/.dsh/settings.yaml`），密码永不存明文、永不回传前端（`publicUsers()` 只回 `{username, role}`）。
- `Role` 语义：`admin` 完全控制；`user` 可用会话（session.create/send/rename/stop…）不可改设置/账户/工作区；`viewer` 只读（禁一切写）。
- `AuditLogEntry` 由 host（账户/配置变更）与 proxy（登录/角色拒绝）双写，JSONL 只追加。

---

## 6. 风险与已知边界

- **安全风险**：本插件本质是"给 RCE 开大门"，一旦做错就是灾难。铁律：**默认关闭、对外必认证、写操作必须过信任围栏**。
- **信任围栏 ≠ 认证**：`trustedHosts` 只防 DNS rebinding，不要当权限用（官方源码已明确）。
- **进程清理**：隧道子进程若不在 teardown 里回收，会留下孤儿进程。
- **跨平台**：`scutil`/`ufw`/`networksetup` 等命令平台相关，需按平台降级（参考 tailscale-console 的 `platform` 判断）。
- **DSH 升级**：本项目不碰核心包，因此升级 DSH 一般不影响；但若未来用 settings/服务的 API 有变，需跟进。

---

## 7. 参考仓库（已克隆到本地）

- `../reference/dsh-webui-auth/` —— 登录认证、host 半边注册路由、凭据加盐哈希
- `../reference/dsh-tailscale-console/` —— 设置里加自定义区块、子进程跑命令、信任围栏、健康检查
- `../reference/deepseek-harness/` —— 官方源码（packages/ 下有所有内置插件的 TS 源码，是写插件最好的教科书）
