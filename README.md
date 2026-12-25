# dsh-access-manager

> English version: [`README.en.md`](README.en.md)

> ⚠️ **警告**：本项目主要通过 vibe coding（AI 辅助开发）完成，未经专业安全评审，也未在多设备/多平台充分测试。它控制通往一个具备远程命令执行能力的系统（DSH）的入口。请勿在重要数据、生产环境或公网暴露场景中直接使用；使用前请自行测试并承担风险。详见 [`SECURITY.md`](SECURITY.md)。

## 一句话

**给你的 DeepSeek Harness 网页版装一扇「门」：让你能在手机、外网安全地访问自己的 DSH，而不是把 DSH 裸奔到公网。**

DSH 默认只监听 `127.0.0.1`，网页只有本机能开。想用手机访问，要么改 `--host 0.0.0.0`（等于没有门禁），要么自己折腾隧道和认证。本插件把这件事做成了一个开关：**在 DSH 前面放一个前置反代，所有外部流量先过它（登录 + IP 黑白名单 + 角色权限 + 审计），再进 DSH。**

```
手机 / 外网
   │
   ▼
隧道（tailscale / cloudflared / frp，可选）   ← 公网/远程入口
   │
   ▼
前置反代 lib/proxy.js（0.0.0.0:8080）       ← 登录、IP ACL、角色、审计
   │
   ▼
DSH（127.0.0.1:3080，永远不直接对外）
```

## 能干什么

### 1. 局域网访问（手机在家用）

在「设置 → 访问管理」点一下「开启局域网访问」，手机连同一 WiFi 打开 `http://<电脑IP>:8080` 就能用，且必须先登录。

- 自动检测电脑 IP，面板直接给地址
- 支持固定域名（如电脑名）
- Windows 防火墙一键放行

### 2. 远程访问（出门在外）

在同一个面板开启远程隧道，支持三种后端：

| 后端 | 适合 | 地址 |
|---|---|---|
| **tailscale** | 个人设备，最省心 | `https://<机器名>.ts.net`（serve 仅 tailnet 内，Funnel 可公网） |
| **cloudflared** | 免账号快速隧道 | `https://xxx.trycloudflare.com`（随机域名）；Named Tunnel 可固定域名 |
| **frp** | 有 VPS/NAS 自托管 | `http://<服务器>:<远程端口>` 或自定义域名（HTTP/HTTPS vhost） |

隧道永远指向反代，不会绕过登录和权限。

### 3. 多用户与角色

- 登录页 + Cookie 会话（7 天），移动端比 Basic Auth 弹窗好用
- 三个角色：`admin` 完全控制 / `user` 可用会话不可改设置 / `viewer` 只读
- 密码 scrypt 加盐哈希存储，面板只回显用户名和角色

### 4. 只读分享链接

生成一个限时链接发给别人，无需账号就能**看** DSH；发消息、新建、删除、重命名等写操作一律 403。适合把某个会话/工作区展示给别人看。

### 5. 工具白名单 / 黑名单

限制 DSH 里能用哪些工具（如只允许 `read` / `edit`），被拒调用写审计。

### 6. 审计日志

登录、拒绝、配置变更、分享创建/撤销等都有 JSONL 记录，出问题能查「谁在什么时候从哪个 IP 干了什么」。

## 快速开始

前置：Node ≥ 20、已有 `dsh web` profile。

```sh
# 安装（本地开发用 link，改完代码重启 DSH 即可）
npx @deepseek-ai/dsh plugin --profile web add ./dsh-access-manager
```

重启 `dsh web`，打开网页 → 设置 → 访问管理：

1. 「局域网访问」→ 开启 → 手机连同一 WiFi 访问面板显示的地址
2. 需要外网 → 「远程隧道」选后端 → 开启 → 手机访问隧道地址
3. 需要分享 → 「只读分享链接」→ 填会话 ID → 创建 → 发链接

## 文档

| 文档 | 内容 |
|---|---|
| [`README.en.md`](README.en.md) | English README |
| [`DESIGN.md`](DESIGN.md) | 架构设计、版本路线图、关键决策 |
| [`UI_DESIGN.md`](UI_DESIGN.md) | 页面设计规范 |
| [`SECURITY.md`](SECURITY.md) | 安全模型、已知边界、风险警告（[`SECURITY.en.md`](SECURITY.en.md) English） |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本变更记录 |

## frp 自托管部署（有 VPS/NAS 时）

面板「远程隧道」选 frp，填好服务器、token、域名后点「生成 frps 服务端配置」，按生成内容部署：

1. 在服务器上放好生成的 `frps.toml`（frp 0.52+）和 `docker-compose.yml`：
   ```yaml
   services:
     frps:
       image: snowdreamtech/frps:latest
       restart: unless-stopped
       network_mode: host
       volumes:
         - ./frps.toml:/etc/frp/frps.toml
   ```
2. `docker compose up -d`。
3. **放行端口**（Vultr 等云厂商：不启用防火墙时可能只有 22 端口可用）：
   ```bash
   ufw allow 22/tcp
   ufw allow 7000/tcp      # bindPort
   ufw allow 8080/tcp      # HTTP vhost
   ufw allow 8443/tcp      # HTTPS vhost
   ufw --force enable
   ```
4. 回面板开启远程隧道，手机访问显示的 URL。

> 无域名用 TCP 模式：填远程端口，访问 `http://<服务器>:<远程端口>`。
> 国内直连海外 VPS 可能很慢（实测 Vultr 东京 <0.1MB/s）。生产建议选 CN2 GIA / 香港等线路友好的机房。

## 目录结构

```
dsh-access-manager/
├── lib/
│   ├── index.js        # 宿主半区：/access/api 路由、settings 持久化、反代/隧道状态机、审计
│   ├── client.js       # 浏览器半区：「设置 → 访问管理」面板
│   ├── proxy.js        # 前置反代子进程：HTTP/WebSocket 转发 + IP ACL + 认证 + 角色
│   └── tunnels.js      # 公网隧道后端：cloudflared / tailscale / frp
├── tests/              # 离线冒烟测试（host + proxy）
├── cordis.patch.yml    # 组合包层：把插件行插入 web profile
└── package.json        # 双面（host+client）包声明
```
