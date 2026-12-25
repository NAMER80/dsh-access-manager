# 安全说明（Security）

> English version: [`SECURITY.en.md`](SECURITY.en.md)

> ⚠️ **重要警告**
>
> 本项目很大程度上通过 **vibe coding（AI 辅助开发）** 完成，**未经专业安全评审，也未在新设备 / 多平台矩阵上充分测试**。它控制着通往一个具有远程命令执行能力的系统（DSH）的入口——任何认证、ACL、会话或隧道上的缺陷都可能导致宿主机器被完全控制。
>
> 在把本插件用于重要数据、生产环境或公网暴露之前，请务必：
> 1. 在隔离环境自行测试；
> 2. 请有安全经验的人审查代码；
> 3. 只在可信网络或你完全理解风险的场景使用。
>
> 作者不对因使用本插件造成的损失承担责任。私有使用、自行承担风险。

## 定位

`dsh-access-manager` 是给 DeepSeek Harness Web GUI 开门禁的插件。它本身不提供 RCE 能力，但**决定了谁能够到 RCE 入口**，因此安全假设必须写清楚。

## 已提供的防护

- 前置反代默认只监听 `127.0.0.1` 可达的 DSH；对外必须经过反代。
- IP 白/黑名单（CIDR，deny 优先）。
- 多用户 + scrypt 加盐哈希；登录失败限流（10 次/分钟，只统计"提供了凭据但错误"的尝试）。
- 登录页 + HttpOnly Cookie 会话（7 天，退出登录即时失效）；API 兼容 Basic Auth。
- 角色分级：admin / user / viewer（写方法拦截；管理接口 `/access/*` 仅 admin 可用）。
- 只读分享链接：按读方法白名单放行，写方法一律 403。
- 审计日志（JSONL，只追加）。
- 隧道（tailscale/cloudflared/frp）永远指向反代，不直连 DSH。
- 反代子进程配置（含密码哈希/分享 token）经 0600 临时文件传递，不出现在进程命令行。

## 已知边界与未覆盖项

- **CSRF**：会话 Cookie 使用 `SameSite=Lax` 降低跨站风险，但没有 CSRF token。`Lax` 会阻止大多数跨站 POST；若未来放宽为 `None`，必须补 CSRF 防护。
- **明文 HTTP**：局域网/公网 TCP 模式下，密码和内容可能明文传输。局域网内属可接受风险；公网请使用 tailscale Funnel / cloudflared / frp HTTPS vhost 等 TLS 终止方式。
- **分享链接粒度**：只读作用于整个 Web UI，不能按单个会话裁剪（需 DSH 核心支持）。
- **审计不可抵赖**：审计文件为追加式 JSONL，但未签名，有文件系统权限者可篡改。
- **Basic Auth**：API 兼容通道，密码 base64 传输，仅建议在受信任网络使用；浏览器优先走登录页。
- **隧道下的 IP ACL**：隧道流量在反代侧显示为 `127.0.0.1`，因此针对公网 IP 的 deny 规则对隧道不生效；隧道安全应依赖账号认证。
- **DSH 信任围栏**：反代会把 Host 改写为 loopback 以通过 DSH 的 `/api` 信任围栏；这意味着 DSH 侧 `/access/api/*` 的围栏本身不构成对反代流量的额外保护——插件已在反代层对非 admin 拦截 `/access/*`。

## 已核实（对照 deepseek-harness 源码）

- WebSocket 下行通道是**只读**的：DSH 宿主端 `websocket-downlink.ts` 收到客户端消息会直接 `close(1008, 'downlink only')`，因此 share/viewer 的 WS 不能反向发送 RPC。
- DSH `/api` fetch handler 会校验路径 method 与请求体 method 一致，不一致返回 400；因此"读路径+写 body"的混淆不可行。

## 报告安全问题

本项目目前为私有仓库。发现问题请直接联系作者，或在确认不影响他人的前提下提交私有 issue。
