# 更新日志（Changelog）

本文件按版本记录 dsh-access-manager 的功能与修复。详细设计与踩坑见 `DESIGN.md`。

## v1.7.1

- 面板「局域网访问」按类型标注地址：局域网 / Tailscale 内网 / 自定义地址，并写明各自可达条件。
- tailscale 隧道地址下方标注当前是 serve 内网还是 Funnel 公网。
- `buildFrpsConfig` 生成的 frps.toml 补 `auth.method = "token"`。
- README 补充 frp 部署的防火墙放行步骤，以及国内直连海外 VPS 带宽注意事项。
- 新增 `tests/proxy-smoke.mjs`：认证/登录页/分享只读/ACL/WebSocket 离线冒烟。

## v1.7.0

- 主权访问：`GET /access/api/frps-config` 按当前设置生成 frps.toml / frps.ini / Docker Compose / 本机 frpc.ini。
- 面板 frp 区块新增「生成 frps 服务端配置」按钮。
- 新增 `tests/host-smoke.mjs` 与 `npm test`。

## v1.6.0

- 生产级公网入口：
  - tailscale Funnel（`tailscaleFunnel`）
  - cloudflared Named Tunnel（`cloudflaredTunnelName` + `cloudflaredTunnelHostname`）
  - frp HTTPS 虚拟主机（`frpTls`）
- 面板按后端显示新配置项。

## v1.5.1

- 修复局域网登录后会话/工作区列表全空：非安全上下文缺少 `crypto.randomUUID`，补 UUID v4 polyfill。
- 修复只读分享链接：读 RPC 也走 POST，改为读方法白名单；会话优先于分享。

## v1.5.0

- 只读分享链接：创建/撤销/列表 + 分享 Cookie + 写方法拒绝 + 审计。

## v1.4.0

- 工具白名单/黑名单：settings 配置 + `ctx.tools.guard()` 强制生效 + `tool.denied` 审计。

## v1.3.0

- 登录页 + Cookie 会话（7 天）+ 退出登录；冲突插件检测。

## v1.2.x

- v1.2.1：tailscale 自定义域名改为不支持；局域网可选固定域名；修复文本框被刷新清空。
- v1.2.0：次级按钮底衬；自定义域名（frp HTTP vhost）；页面设计规范 `UI_DESIGN.md`。

## v1.1.0

- 公网隧道：cloudflared / tailscale / frp 三后端；反代 Host 改写。

## v1.0.0

- 多用户 + 分级角色（admin/user/viewer）+ 审计日志。

## v0.x

- v0.4：Basic Auth + scrypt + 登录限流。
- v0.3：前置反代子进程 + IP ACL 真正生效。
- v0.2：配置持久化 + CIDR 白/黑名单。
- v0.1：只读状态面板。
