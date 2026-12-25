// dsh-access-manager —— 浏览器半区（browser half）
// 参考：reference/dsh-tailscale-console/lib/client.js
//       reference/deepseek-harness/packages/client/ui-settings-general（通用设置行式布局）
//       reference/deepseek-harness/packages/client/ui-primitives/src/Button.module.css（胶囊按钮）
//       reference/deepseek-harness/packages/client/ui-primitives/src/Menu.tsx + Menu.module.css（下拉菜单）
//
// 「设置 → 访问管理」：完全复刻「通用设置」——行式分区 + hairline 分割线 + 胶囊按钮
// （无 transition，hover/active 即切）+ 自定义下拉（复刻 DSH Menu：卡片 + 选中勾 +
// 外部点击/Esc 关闭 + fixed 定位逃出裁剪）。全部使用 --dsw-* 主题变量，适配浅色/暗色。

window.__ModuleLoader__.load({
  id: "dsh-access-manager",
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })

    // 局域网 HTTP 属于非安全上下文，浏览器不提供 crypto.randomUUID（DSH 连接层
    // mintRpcId 依赖它；缺了会在 host.describe 同步抛错 → 连接循环反复 abort，
    // 表现为会话/工作区列表全空）。用 getRandomValues 补一个标准 UUID v4。
    if (globalThis.crypto !== undefined
      && typeof globalThis.crypto.randomUUID !== "function"
      && typeof globalThis.crypto.getRandomValues === "function") {
      const randomUUID = function randomUUID() {
        const bytes = new Uint8Array(16)
        globalThis.crypto.getRandomValues(bytes)
        bytes[6] = (bytes[6] & 0x0f) | 0x40
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
        return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`
      }
      try { Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, writable: true, value: randomUUID }) }
      catch { try { globalThis.crypto.randomUUID = randomUUID } catch { /* Crypto 实例不可扩展时放弃；回环地址本来就有原生 randomUUID */ } }
    }

    const React = require("react")
    const h = React.createElement

    // ── 内联 SVG 图标（复刻 primitives 里的 14/16 描边图标）────────────
    const ChevronDown = h("svg", { width: 14, height: 14, viewBox: "0 0 14 14", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": "true" },
      h("path", { d: "M3.5 5.25 7 8.75 10.5 5.25", strokeLinecap: "round", strokeLinejoin: "round" }))
    const CheckMark = h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": "true" },
      h("path", { d: "m3.5 8.5 3 3 6-7", strokeLinecap: "round", strokeLinejoin: "round" }))

    // ── 自定义下拉（复刻 DSH Menu 的必需部分）─────────────────────────
    // 面板容器 overflow 裁剪，故用 fixed 定位（无 transform 祖先，能逃出裁剪），
    // 打开时按 anchor rect 定位 + scroll/resize 跟随 + 外部点击/Esc 关闭。
    function SelectMenu({ open, onToggle, onClose, onSelect, selectedId, items, label, disabled }) {
      const anchorRef = React.useRef(null)
      const listRef = React.useRef(null)
      const [pos, setPos] = React.useState(null)

      React.useLayoutEffect(() => {
        if (!open) { setPos(null); return }
        const place = () => {
          const r = anchorRef.current ? anchorRef.current.getBoundingClientRect() : null
          if (r === null) return
          const lw = listRef.current ? listRef.current.offsetWidth : 164
          const lh = listRef.current ? listRef.current.offsetHeight : 160
          const M = 12
          const x = Math.min(Math.max(r.right - lw, M), window.innerWidth - lw - M)
          const y = Math.min(Math.max(r.bottom + 4, M), window.innerHeight - lh - M)
          setPos({ left: x, top: y })
        }
        place()
        window.addEventListener("scroll", place, true)
        window.addEventListener("resize", place)
        return () => {
          window.removeEventListener("scroll", place, true)
          window.removeEventListener("resize", place)
        }
      }, [open])

      React.useEffect(() => {
        if (!open) return
        const onDown = (e) => {
          if (anchorRef.current !== null && anchorRef.current.contains(e.target)) return
          if (listRef.current !== null && listRef.current.contains(e.target)) return
          onClose()
        }
        const onKey = (e) => { if (e.key === "Escape") onClose() }
        document.addEventListener("pointerdown", onDown)
        document.addEventListener("keydown", onKey)
        return () => {
          document.removeEventListener("pointerdown", onDown)
          document.removeEventListener("keydown", onKey)
        }
      }, [open, onClose])

      return h("span", { className: "am-select-wrap", ref: anchorRef },
        h("button", {
          type: "button", className: "am-select", disabled,
          "aria-haspopup": "menu", "aria-expanded": open,
          onClick: onToggle,
        },
          h("span", { className: "am-select-label" }, label),
          h("span", { className: "am-select-chevron" }, ChevronDown)),
        open ? h("div", {
          className: "am-menu", ref: listRef, role: "menu",
          style: pos !== null ? { left: pos.left, top: pos.top } : { visibility: "hidden", left: 0, top: 0 },
          onClick: (e) => e.stopPropagation(),
        },
          items.map((it) => {
            const selected = it.id === selectedId
            return h("button", {
              key: it.id, type: "button", role: "menuitem",
              className: "am-menu-item" + (selected ? " am-menu-item-selected" : ""),
              disabled: !!it.disabled,
              onClick: () => { onSelect(it.id); onClose() },
            },
              h("span", { className: "am-menu-label" }, it.label),
              selected ? h("span", { className: "am-menu-check" }, CheckMark) : null)
          })) : null)
    }

    const api = async (method, path, body) => {
      const opts = body === undefined
        ? { method }
        : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      const r = await fetch(`/access/api/${path}`, opts)
      const data = await r.json().catch(() => ({ ok: false, error: "bad-json" }))
      return data
    }

    const STATE_LABEL_ZH = {
      stopped: "未开启",
      starting: "启动中…",
      running: "运行中",
      failed: "启动失败",
      stopping: "关闭中…",
    }
    const STATE_LABEL_EN = {
      stopped: "Off",
      starting: "Starting…",
      running: "Running",
      failed: "Failed",
      stopping: "Stopping…",
    }
    const ROLE_LABEL_ZH = { admin: "完全控制", user: "受限（可会话）", viewer: "只读" }
    const ROLE_LABEL_EN = { admin: "Full control", user: "Sessions only", viewer: "Read-only" }

    function Panel({ useLang }) {
      const lang = typeof useLang === "function" ? useLang() : "zh"
      const tr = (zh, en) => (lang === "en" ? en : zh)
      const STATE_LABEL = lang === "en" ? STATE_LABEL_EN : STATE_LABEL_ZH
      const ROLE_LABEL = lang === "en" ? ROLE_LABEL_EN : ROLE_LABEL_ZH
      const [info, setInfo] = React.useState(null)
      const [error, setError] = React.useState("")
      const [allowText, setAllowText] = React.useState("")
      const [denyText, setDenyText] = React.useState("")
      const [allowedToolsText, setAllowedToolsText] = React.useState("")
      const [deniedToolsText, setDeniedToolsText] = React.useState("")
      const [toolBusy, setToolBusy] = React.useState(false)
      const [proxy, setProxy] = React.useState(null)
      const [lanHostsText, setLanHostsText] = React.useState("")
      const [lanBusy, setLanBusy] = React.useState(false)
      const [fwBusy, setFwBusy] = React.useState(false)
      const [tunnel, setTunnel] = React.useState(null)
      const [tunnelBackends, setTunnelBackends] = React.useState([])
      const [frpServer, setFrpServer] = React.useState("")
      const [frpToken, setFrpToken] = React.useState("")
      const [frpRemotePort, setFrpRemotePort] = React.useState("")
      const [tunnelHostname, setTunnelHostname] = React.useState("")
      const [frpTls, setFrpTls] = React.useState(false)
      const [cloudflaredTunnelName, setCloudflaredTunnelName] = React.useState("")
      const [cloudflaredTunnelHostname, setCloudflaredTunnelHostname] = React.useState("")
      const [tailscaleFunnel, setTailscaleFunnel] = React.useState(false)
      const [frpsConfig, setFrpsConfig] = React.useState(null)
      const [users, setUsers] = React.useState([])
      const [shares, setShares] = React.useState([])
      const [shareSessionId, setShareSessionId] = React.useState("")
      const [shareNote, setShareNote] = React.useState("")
      const [shareTtl, setShareTtl] = React.useState("60")
      const [shareBusy, setShareBusy] = React.useState(false)
      const [audit, setAudit] = React.useState([])
      const [newUser, setNewUser] = React.useState("")
      const [newPass, setNewPass] = React.useState("")
      const [newRole, setNewRole] = React.useState("viewer")
      const [backendOpen, setBackendOpen] = React.useState(false)
      const [roleOpen, setRoleOpen] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [tunnelBusy, setTunnelBusy] = React.useState(false)
      const [userBusy, setUserBusy] = React.useState(false)
      const [msg, setMsg] = React.useState("")

      const refresh = React.useCallback(async () => {
        try {
          const [s, c, p, t, u, a, sh] = await Promise.all([
            api("GET", "status"), api("GET", "config"), api("GET", "proxy"),
            api("GET", "tunnel"), api("GET", "users"), api("GET", "audit"),
            api("GET", "shares"),
          ])
          if (s && s.ok) { setInfo(s); setError("") }
          if (c && c.ok) {
            setAllowText((c.allowCidrs || []).join("\n"))
            setDenyText((c.denyCidrs || []).join("\n"))
            setAllowedToolsText((c.allowedTools || []).join("\n"))
            setDeniedToolsText((c.deniedTools || []).join("\n"))
          }
          if (p && p.ok) {
            setProxy(p)
            setLanHostsText((p.lanHosts && p.lanHosts[0]) || "")
          }
          if (t && t.ok) {
            setTunnel(t)
            setTunnelBackends(t.backends || [])
            setFrpServer(t.frpServer || "")
            setFrpToken(t.frpToken || "")
            setFrpRemotePort(t.frpRemotePort ? String(t.frpRemotePort) : "")
            setTunnelHostname(t.hostname || "")
            setFrpTls(!!t.frpTls)
            setCloudflaredTunnelName(t.cloudflaredTunnelName || "")
            setCloudflaredTunnelHostname(t.cloudflaredTunnelHostname || "")
            setTailscaleFunnel(!!t.tailscaleFunnel)
          }
          if (u && u.ok) setUsers(u.users || [])
          if (a && a.ok) setAudit(a.entries || [])
          if (sh && sh.ok) setShares(sh.shares || [])
        } catch (err) {
          setError(String((err && err.message) || err))
        }
      }, [])

      React.useEffect(() => { refresh() }, [refresh])

      const splitList = (text) => text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)

      const save = async () => {
        setSaving(true); setMsg("")
        try {
          const r = await api("POST", "config", { allowCidrs: splitList(allowText), denyCidrs: splitList(denyText) })
          if (r && r.ok) {
            setAllowText((r.allowCidrs || []).join("\n"))
            setDenyText((r.denyCidrs || []).join("\n"))
            if (r.proxy) setProxy(r.proxy)
            setMsg(tr("已保存", "Saved"))
          } else if (r && r.error === "invalid-cidr") {
            setMsg(tr("无效的 CIDR：", "Invalid CIDR: ") + (r.invalid || []).join("、"))
          } else {
            setMsg(tr("保存失败：", "Save failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
          }
        } catch (err) {
          setMsg(tr("保存失败：", "Save failed: ") + String((err && err.message) || err))
        } finally { setSaving(false) }
      }

      const saveTools = async () => {
        setToolBusy(true); setMsg("")
        try {
          const r = await api("POST", "config", {
            allowedTools: splitList(allowedToolsText),
            deniedTools: splitList(deniedToolsText),
            allowCidrs: splitList(allowText),
            denyCidrs: splitList(denyText),
            lanHosts: splitList(lanHostsText),
          })
          if (r && r.ok) {
            setAllowedToolsText((r.allowedTools || []).join("\n"))
            setDeniedToolsText((r.deniedTools || []).join("\n"))
            setAllowText((r.allowCidrs || []).join("\n"))
            setDenyText((r.denyCidrs || []).join("\n"))
            setLanHostsText((r.lanHosts && r.lanHosts[0]) || "")
            if (r.proxy) setProxy(r.proxy)
            setMsg(tr("已保存", "Saved"))
          } else if (r && r.error === "invalid-tool-name") {
            setMsg(tr("无效的工具名：", "Invalid tool name: ") + (r.invalid || []).join("、"))
          } else {
            setMsg(tr("保存失败：", "Save failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
          }
        } catch (err) {
          setMsg(tr("保存失败：", "Save failed: ") + String((err && err.message) || err))
        } finally { setToolBusy(false) }
      }

      const saveLanHosts = async () => {
        setLanBusy(true); setMsg("")
        try {
          const lanHosts = lanHostsText.trim() ? [lanHostsText.trim()] : []
          // 带上 allow/deny 一起提交，避免旧版宿主端（还不认识 lanHosts）把白/黑名单清空。
          const r = await api("POST", "config", {
            lanHosts,
            allowCidrs: splitList(allowText),
            denyCidrs: splitList(denyText),
          })
          if (r && r.ok) {
            setLanHostsText((r.lanHosts && r.lanHosts[0]) || "")
            setAllowText((r.allowCidrs || []).join("\n"))
            setDenyText((r.denyCidrs || []).join("\n"))
            if (r.proxy) setProxy(r.proxy)
            setMsg(tr("已保存", "Saved"))
          } else if (r && r.error === "invalid-lan-host") {
            setMsg(tr("无效的地址：", "Invalid address: ") + (r.invalid || []).join("、"))
          } else if (r && r.error === "invalid-cidr") {
            setMsg(tr("无效的 CIDR：", "Invalid CIDR: ") + (r.invalid || []).join("、"))
          } else {
            setMsg(tr("保存失败：", "Save failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
          }
        } catch (err) {
          setMsg(tr("保存失败：", "Save failed: ") + String((err && err.message) || err))
        } finally { setLanBusy(false) }
      }

      const toggleProxy = async () => {
        const enabled = !(proxy && proxy.state === "running")
        setBusy(true); setMsg("")
        try {
          const r = await api("POST", "proxy", { enabled })
          if (r && r.ok) {
            setProxy(r)
            if (r.firewall && r.firewall.ok) setMsg(tr("已保存", "Saved") + (r.firewall.action === "added" || r.firewall.action === "added-elevated" ? tr("，防火墙已放行", ", firewall allowed") : ""))
            else if (r.firewall && !r.firewall.ok) setMsg(tr("开关成功，但防火墙放行失败：", "Toggled, but firewall rule failed: ") + String(r.firewall.error || tr("未知错误", "unknown error")))
            else setMsg(tr("已保存", "Saved"))
          } else setMsg(tr("开关失败：", "Toggle failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("开关失败：", "Toggle failed: ") + String((err && err.message) || err))
        } finally { setBusy(false) }
      }

      const ensureFirewall = async () => {
        setFwBusy(true); setMsg("")
        try {
          const r = await api("POST", "firewall")
          if (r && r.ok) setMsg(tr("防火墙已放行（或规则已存在）", "Firewall allowed (or rule already exists)"))
          else setMsg(tr("防火墙放行失败：", "Firewall rule failed: ") + String((r && r.error) || tr("未知错误", "unknown error")) + tr("（可手动运行 netsh advfirewall firewall add rule name=\"dsh-access-manager 8080\" dir=in action=allow protocol=TCP localport=8080）", " (you can manually run: netsh advfirewall firewall add rule name=\"dsh-access-manager 8080\" dir=in action=allow protocol=TCP localport=8080)"))
        } catch (err) {
          setMsg(tr("防火墙放行失败：", "Firewall rule failed: ") + String((err && err.message) || err))
        } finally { setFwBusy(false) }
      }

      const applyTunnelConfig = async (patch) => {
        setTunnelBusy(true); setMsg("")
        try {
          const r = await api("POST", "tunnel", patch)
          if (r && r.ok) { setTunnel(r); setMsg(tr("隧道已更新", "Tunnel updated")); refresh() }
          else setMsg(tr("隧道操作失败：", "Tunnel operation failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("隧道操作失败：", "Tunnel operation failed: ") + String((err && err.message) || err))
        } finally { setTunnelBusy(false) }
      }

      const toggleTunnel = async () => {
        const enabled = !(tunnel && tunnel.state === "running")
        await applyTunnelConfig({ enabled })
      }

      const saveTunnelBackend = async () => {
        await applyTunnelConfig({
          backend: tunnel ? tunnel.backend : "cloudflared",
          frpServer: frpServer.trim(),
          frpToken: frpToken.trim(),
          frpRemotePort: frpRemotePort === "" ? 0 : Number(frpRemotePort),
          frpTls,
          cloudflaredTunnelName: cloudflaredTunnelName.trim(),
          cloudflaredTunnelHostname: cloudflaredTunnelHostname.trim(),
          tailscaleFunnel,
        })
      }

      const saveHostname = async () => {
        if ((tunnelHostname.trim() || "") === ((tunnel && tunnel.hostname) || "").trim()) return
        await applyTunnelConfig({ hostname: tunnelHostname.trim() })
      }

      const openFrpsConfig = async () => {
        setTunnelBusy(true); setMsg("")
        try {
          const r = await api("GET", "frps-config")
          if (r && r.ok) { setFrpsConfig(r); setMsg(tr("已生成，见下方配置", "Generated — see below")) }
          else setMsg(tr("生成失败：", "Generate failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("生成失败：", "Generate failed: ") + String((err && err.message) || err))
        } finally { setTunnelBusy(false) }
      }

      const addUser = async () => {
        if (!newUser.trim() || !newPass) { setMsg(tr("请输入用户名和密码", "Enter username and password")); return }
        setUserBusy(true); setMsg("")
        try {
          const r = await api("POST", "users", { username: newUser.trim(), password: newPass, role: newRole })
          if (r && r.ok) { setUsers(r.users || []); setNewUser(""); setNewPass(""); setMsg(tr("用户已保存", "User saved")); refresh() }
          else setMsg(tr("保存失败：", "Save failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("保存失败：", "Save failed: ") + String((err && err.message) || err))
        } finally { setUserBusy(false) }
      }

      const removeUser = async (username) => {
        setUserBusy(true); setMsg("")
        try {
          const r = await api("POST", "users", { username, remove: true })
          if (r && r.ok) { setUsers(r.users || []); setMsg(tr("已删除 ", "Deleted ") + username); refresh() }
          else setMsg(tr("删除失败：", "Delete failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("删除失败：", "Delete failed: ") + String((err && err.message) || err))
        } finally { setUserBusy(false) }
      }

      const createShare = async () => {
        if (!shareSessionId.trim()) { setMsg(tr("请输入会话 ID", "Enter a session ID")); return }
        setShareBusy(true); setMsg("")
        try {
          const r = await api("POST", "shares", { sessionId: shareSessionId.trim(), note: shareNote.trim(), ttlMinutes: Number(shareTtl) || 60 })
          if (r && r.ok) { setShares(r.shares || []); setShareSessionId(""); setShareNote(""); setMsg(tr("分享链接已创建", "Share link created")) }
          else setMsg(tr("创建失败：", "Create failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("创建失败：", "Create failed: ") + String((err && err.message) || err))
        } finally { setShareBusy(false) }
      }

      const removeShare = async (token) => {
        setShareBusy(true); setMsg("")
        try {
          const r = await api("POST", "shares", { token, remove: true })
          if (r && r.ok) { setShares(r.shares || []); setMsg(tr("分享已撤销", "Share revoked")) }
          else setMsg(tr("撤销失败：", "Revoke failed: ") + String((r && r.error) || tr("未知错误", "unknown error")))
        } catch (err) {
          setMsg(tr("撤销失败：", "Revoke failed: ") + String((err && err.message) || err))
        } finally { setShareBusy(false) }
      }

      // ── 与「通用设置」一致的行式结构 ─────────────────────────────
      const group = (title, desc, ...children) =>
        h("div", { className: "am-group" },
          h("div", { className: "am-title" }, title),
          desc ? h("div", { className: "am-desc" }, desc) : null,
          children)

      const infoRow = (k, v) => h("div", { className: "am-row" },
        h("span", { className: "am-k" }, k),
        h("span", { className: "am-v" }, v))

      const btn = (label, onClick, opts) => {
        const cls = "am-btn" + (opts && opts.primary ? " am-btn-primary" : "")
          + (opts && opts.small ? " am-btn-sm" : "")
          + (opts && opts.danger ? " am-btn-danger" : "")
        return h("button", { className: cls, onClick, disabled: !!(opts && opts.disabled) }, label)
      }

      const proxyStateLabel = proxy ? (STATE_LABEL[proxy.state] || proxy.state) : "…"
      const isTailscaleIp = (a) => {
        const ip = String(a || "").split(":")[0].split(".")
        if (ip.length !== 4) return false
        const p = ip.map(Number)
        return p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && p[0] === 100 && p[1] >= 64 && p[1] <= 127
      }
      const isApipaIp = (a) => {
        const p = String(a || "").split(":")[0].split(".").map(Number)
        return p.length === 4 && p[0] === 169 && p[1] === 254
      }
      const cleanAddrs = (proxy ? (proxy.lanAddresses || []) : []).filter((a) => {
        const ip = String(a || "").split(":")[0]
        return ip !== "" && ip !== "0.0.0.0" && !ip.startsWith("127.") && !isApipaIp(a)
      })
      const customAddrs = (proxy ? (proxy.lanHosts || []) : []).filter((a) => a !== "")
      const tailscaleAddrs = cleanAddrs.filter((a) => !customAddrs.includes(a) && isTailscaleIp(a))
      const lanAddrs = cleanAddrs.filter((a) => !customAddrs.includes(a) && !isTailscaleIp(a))
      const urlOf = (a) => `http://${a}:${proxy.port}`
      const accessRows = [
        { kind: tr("局域网", "LAN"), addrs: lanAddrs, hint: tr("手机连同一 WiFi", "Phone on the same Wi-Fi") },
        { kind: tr("Tailscale 内网", "Tailscale"), addrs: tailscaleAddrs, hint: tr("手机开 Tailscale 且登录同一账号", "Phone signed in to the same tailnet") },
        { kind: tr("自定义地址", "Custom address"), addrs: customAddrs, hint: tr("需 DNS 解析到本机", "DNS must resolve to this machine") },
      ].filter((r) => r.addrs.length > 0)
      const tunnelStateLabel = tunnel ? (STATE_LABEL[tunnel.state] || tunnel.state) : "…"
      const backendName = (id) => lang === "en"
        ? ({ cloudflared: "Cloudflare Tunnel", tailscale: "Tailscale Serve", frp: "frp (self-hosted)" }[id] || id)
        : ({ cloudflared: "Cloudflare Tunnel", tailscale: "Tailscale Serve", frp: "frp" }[id] || id)
      const backendLabel = tunnel ? backendName(tunnel.backend) : backendName("cloudflared")

      const backendItems = (tunnelBackends.length ? tunnelBackends : [{ id: "cloudflared", label: "Cloudflare Tunnel" }])
        .map((b) => ({ id: b.id, label: backendName(b.id) + (b.available ? "" : tr("（未就绪）", " (not ready)")) }))

      const roleItems = [
        { id: "admin", label: ROLE_LABEL.admin },
        { id: "user", label: ROLE_LABEL.user },
        { id: "viewer", label: ROLE_LABEL.viewer },
      ]

      const userRows = users.map((u) =>
        h("div", { className: "am-row am-row-between", key: u.username },
          h("span", { className: "am-v" }, u.username + "（" + (ROLE_LABEL[u.role] || u.role) + "）"),
          btn(tr("删除", "Delete"), () => removeUser(u.username), { small: true, danger: true, disabled: userBusy })))

      const auditRows = audit.slice(-12).reverse().map((e, i) =>
        h("div", { className: "am-row", key: i },
          h("span", { className: "am-k am-k-time" }, (e.ts || "").replace("T", " ").slice(0, 19)),
          h("span", { className: "am-v" }, e.action + (e.username ? " " + e.username : "") + (e.ip ? " @" + e.ip : "") + (e.method ? " " + e.method : ""))))

      const shareUrl = (token) => {
        const base = (tunnel && tunnel.state === "running" && tunnel.url)
          ? tunnel.url
          : (proxy && proxy.lanAddresses && proxy.lanAddresses.length)
            ? `http://${proxy.lanAddresses[0]}:${proxy.port}`
            : (proxy ? `http://127.0.0.1:${proxy.port}` : "")
        return base ? `${base.replace(/\/$/, "")}/__dsh_access_share/${token}` : ""
      }

      const copyText = async (text) => {
        try {
          await navigator.clipboard.writeText(text)
          setMsg(tr("已复制链接", "Link copied"))
        } catch {
          const ta = document.createElement("textarea")
          ta.value = text
          document.body.appendChild(ta)
          ta.select()
          try { document.execCommand("copy"); setMsg(tr("已复制链接", "Link copied")) } catch { setMsg(tr("复制失败，请手动复制：", "Copy failed — copy manually: ") + text) } finally { ta.remove() }
        }
      }

      return h("div", { className: "am-section" },
        group(tr("当前访问状态", "Access Status"), null,
          info && info.conflicts && info.conflicts.length ? h("div", { className: "am-warn" }, tr("检测到功能重叠插件：", "Conflicting plugins detected: ") + info.conflicts.join("、") + tr("，与本插件同装会冲突，建议停用其一。", "; using both will conflict. Disable one.")) : null,
          infoRow(tr("监听地址", "Listen address"), info ? info.host : "…"),
          infoRow(tr("端口", "Port"), info ? info.port : "…"),
          infoRow(tr("可信来源", "Trusted origins"), info ? (info.trustedHosts.length ? info.trustedHosts.join("、") : tr("仅本机", "loopback only")) : "…"),
          infoRow(tr("局域网地址", "LAN addresses"), info ? (info.lanAddresses.length ? info.lanAddresses.join("、") : tr("未绑定", "not bound")) : "…"),
          h("div", { className: "am-row" }, btn(tr("刷新", "Refresh"), refresh, { small: true }))),

        group(tr("局域网访问", "LAN Access"),
          tr("手机访问本机 DSH 的入口，全部需要先过登录/权限。", "Phone access to this DSH always goes through login/permissions first."),
          infoRow(tr("状态", "Status"), proxyStateLabel),
          infoRow(tr("监听", "Listen"), proxy ? `${proxy.bind}:${proxy.port}` : "…"),
          accessRows.length
            ? accessRows.map((r) => h("div", { className: "am-row", key: r.kind },
                h("span", { className: "am-k" }, r.kind),
                h("span", { className: "am-v" }, r.addrs.map(urlOf).join("、")),
                h("span", { className: "am-note" }, r.hint)))
            : h("div", { className: "am-note" }, tr("本机无可用局域网地址", "No usable LAN address on this machine")),
          h("div", { className: "am-row" },
            h("span", { className: "am-k" }, tr("固定域名", "Fixed hostname")),
            h("input", { className: "am-input am-input-flex", placeholder: proxy && proxy.machineHostname ? tr("可选，如 ", "Optional, e.g. ") + proxy.machineHostname : tr("可选，需 DNS 解析到本机", "Optional, must resolve to this machine"), value: lanHostsText, onChange: (e) => setLanHostsText(e.target.value) }),
            btn(lanBusy ? tr("保存中…", "Saving…") : tr("保存", "Save"), saveLanHosts, { small: true, disabled: lanBusy })),
          h("div", { className: "am-note" }, tr("局域网：手机连同一 WiFi；Tailscale 内网：手机开 Tailscale 且登录同一账号；固定域名需 DNS 解析到本机。", "LAN: phone on the same Wi-Fi. Tailscale: phone signed in to the same tailnet. Fixed hostname must resolve to this machine.")),
          proxy && proxy.state === "failed" ? h("div", { className: "am-warn" }, tr("失败原因：", "Failure: ") + (proxy.error || tr("未知", "unknown"))) : null,
          h("div", { className: "am-row" },
            btn((busy || (proxy && (proxy.state === "starting" || proxy.state === "stopping"))) ? tr("切换中…", "Switching…") : (proxy && proxy.state === "running" ? tr("关闭局域网访问", "Disable LAN access") : tr("开启局域网访问", "Enable LAN access")), toggleProxy, {
              primary: !(proxy && proxy.state === "running"), disabled: busy || (proxy && (proxy.state === "starting" || proxy.state === "stopping")),
            }),
            btn(fwBusy ? tr("处理中…", "Working…") : tr("放行防火墙", "Allow firewall"), ensureFirewall, { small: true, disabled: fwBusy }))),

        group(tr("远程隧道", "Remote Tunnel"),
          tr("在局域网之外访问 DSH，需要先开启「局域网访问」。", "To reach DSH from outside your LAN, enable LAN access first."),
          h("div", { className: "am-row" },
            h("span", { className: "am-k" }, tr("后端", "Backend")),
            h(SelectMenu, {
              open: backendOpen,
              onToggle: () => setBackendOpen((v) => !v),
              onClose: () => setBackendOpen(false),
              onSelect: (id) => { applyTunnelConfig({ backend: id }) },
              selectedId: tunnel ? tunnel.backend : "cloudflared",
              items: backendItems,
              label: backendLabel,
              disabled: tunnelBusy,
            })),
          infoRow(tr("状态", "Status"), tunnelStateLabel),
          infoRow(tr("访问地址", "Access URL"), tunnel && tunnel.url ? h("a", { className: "am-link", href: tunnel.url, target: "_blank", rel: "noreferrer" }, tunnel.url) : tr("未开启或未取得地址", "Off or no URL yet")),
          tunnel && tunnel.backend === "tailscale" && tunnel.url ? h("div", { className: "am-note" }, tunnel.tailscaleFunnel
            ? tr("当前是 Funnel 公网模式：任何网络都能打开登录页。如不需要公网暴露，请关闭 Funnel。", "Funnel is on: this URL is public. Turn Funnel off if you do not need public exposure.")
            : tr("当前是 serve 内网模式：仅同一 tailnet 设备可访问。", "Serve mode: only devices on the same tailnet can reach it.")) : null,
          tunnel && tunnel.state === "failed" ? h("div", { className: "am-warn" }, tr("失败原因：", "Failure: ") + (tunnel.error || tr("未知", "unknown"))) : null,
          tunnel && tunnel.backend === "frp" ? h("div", { className: "am-row" },
            h("span", { className: "am-k" }, tr("自定义域名", "Custom domain")),
            h("input", { className: "am-input am-input-flex", placeholder: tr("留空用默认端口", "Empty = default port"), value: tunnelHostname, onChange: (e) => setTunnelHostname(e.target.value) }),
            btn(tunnelBusy ? "…" : tr("保存", "Save"), saveHostname, { small: true, disabled: tunnelBusy })) : null,
          tunnel && tunnel.backend === "frp" ? h("div", { className: "am-column" },
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("frps 服务器", "frps server")),
              h("input", { className: "am-input am-input-flex", placeholder: "host:port", value: frpServer, onChange: (e) => setFrpServer(e.target.value) })),
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("frps token", "frps token")),
              h("input", { className: "am-input am-input-flex", placeholder: tr("token（可选）", "token (optional)"), value: frpToken, onChange: (e) => setFrpToken(e.target.value) })),
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("远程端口", "Remote port")),
              h("input", { className: "am-input am-input-flex", placeholder: tr("0=自动", "0=auto"), value: frpRemotePort, onChange: (e) => setFrpRemotePort(e.target.value) })),
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("HTTPS 虚拟主机", "HTTPS vhost")),
              btn(frpTls ? tr("HTTPS：开", "HTTPS: on") : tr("HTTPS：关", "HTTPS: off"), () => setFrpTls((v) => !v), { small: true })),
            h("div", { className: "am-row" },
              btn(tunnelBusy ? tr("生成中…", "Generating…") : tr("生成 frps 服务端配置", "Generate frps server config"), openFrpsConfig, { small: true, disabled: tunnelBusy })),
            frpsConfig ? h("div", { className: "am-column" },
              h("div", { className: "am-label" }, tr("服务器端配置（frps.toml / frps.ini / Docker Compose / 本机 frpc.ini）", "Server config (frps.toml / frps.ini / Docker Compose / local frpc.ini)")),
              h("textarea", {
                className: "am-input am-input-flex",
                readOnly: true,
                style: { minHeight: "180px", fontFamily: "Consolas, monospace", fontSize: "12px" },
                value: `${frpsConfig.serverToml || ""}\n\n# Docker Compose（与 frps.toml 放同一目录后 docker compose up -d）\n${frpsConfig.dockerCompose || ""}\n\n# 旧版 frps.ini\n${frpsConfig.serverIni || ""}\n\n# 本机 frpc.ini（插件按当前设置生成）\n${frpsConfig.clientIni || ""}`,
              }),
              h("div", { className: "am-note" }, frpsConfig.note || "")) : null) : null,
          tunnel && tunnel.backend === "cloudflared" ? h("div", { className: "am-column" },
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("Named Tunnel", "Named Tunnel")),
              h("input", { className: "am-input am-input-flex", placeholder: tr("隧道名（留空=快速隧道）", "Tunnel name (empty = quick tunnel)"), value: cloudflaredTunnelName, onChange: (e) => setCloudflaredTunnelName(e.target.value) })),
            h("div", { className: "am-row" },
              h("span", { className: "am-k" }, tr("隧道域名", "Tunnel hostname")),
              h("input", { className: "am-input am-input-flex", placeholder: tr("如 dsh.example.com", "e.g. dsh.example.com"), value: cloudflaredTunnelHostname, onChange: (e) => setCloudflaredTunnelHostname(e.target.value) })),
            h("div", { className: "am-note" }, tr("需先在本机执行 cloudflared tunnel login 和 cloudflared tunnel create <名称>，并把域名 DNS 解析到 Cloudflare 边缘。", "Run `cloudflared tunnel login` and `cloudflared tunnel create <name>` first, then point the domain DNS to Cloudflare."))) : null,
          tunnel && tunnel.backend === "tailscale" ? h("div", { className: "am-row" },
            h("span", { className: "am-k" }, tr("公网 Funnel", "Public Funnel")),
            btn(tailscaleFunnel ? tr("Funnel：开", "Funnel: on") : tr("Funnel：关", "Funnel: off"), () => setTailscaleFunnel((v) => !v), { small: true }),
            h("span", { className: "am-note" }, tr("开启后手机在任意网络可访问（需 tailnet 已允许 Funnel）", "Public access from any network (tailnet must allow Funnel)"))) : null,
          h("div", { className: "am-row" },
            btn((tunnelBusy || (tunnel && (tunnel.state === "starting" || tunnel.state === "stopping"))) ? tr("切换中…", "Switching…") : (tunnel && tunnel.state === "running" ? tr("关闭远程隧道", "Disable remote tunnel") : tr("开启远程隧道", "Enable remote tunnel")), toggleTunnel, {
              primary: !(tunnel && tunnel.state === "running"), disabled: tunnelBusy || (tunnel && (tunnel.state === "starting" || tunnel.state === "stopping")),
            }),
            (tunnel && (tunnel.backend === "frp" || tunnel.backend === "cloudflared" || tunnel.backend === "tailscale")) ? btn(tr("保存配置", "Save config"), saveTunnelBackend, { disabled: tunnelBusy }) : null),
          (tunnelBackends || []).filter((b) => !b.available).length ? h("div", { className: "am-note" },
            (tunnelBackends || []).filter((b) => !b.available).map((b) => backendName(b.id) + "：" + (b.reason || tr("不可用", "unavailable")) + "（" + b.installHint + "）").join("；")) : null,
          h("div", { className: "am-note" }, tr("tailscale：serve 仅 tailnet 内可用，Funnel 为公网；cloudflared：快速隧道随机域名，Named Tunnel 固定域名；frp：TCP 端口转发或 HTTP/HTTPS 域名（需 frps 开放对应 vhost 端口）。", "tailscale: serve is tailnet-only, Funnel is public. cloudflared: quick tunnel has a random hostname, Named Tunnel uses a fixed domain. frp: TCP port forwarding or HTTP/HTTPS vhost (frps must open the matching vhost ports)."))),

        group(tr("多用户与角色", "Users & Roles"),
          tr("完全控制=全部权限；受限=可用会话、不可改设置/账户；只读=仅查看。密码用 scrypt 加盐哈希存储。", "Full control = all permissions; Sessions only = use sessions but cannot change settings/accounts; Read-only = view only. Passwords are stored as salted scrypt hashes."),
          users.length ? userRows : h("div", { className: "am-note" }, tr("未配置用户，认证关闭。", "No users configured — auth is off.")),
          h("div", { className: "am-row" },
            h("input", { className: "am-input am-input-flex", placeholder: tr("用户名", "Username"), value: newUser, onChange: (e) => setNewUser(e.target.value) }),
            h("input", { className: "am-input am-input-flex", type: "password", placeholder: tr("密码", "Password"), value: newPass, onChange: (e) => setNewPass(e.target.value) })),
          h("div", { className: "am-row" },
            h(SelectMenu, {
              open: roleOpen,
              onToggle: () => setRoleOpen((v) => !v),
              onClose: () => setRoleOpen(false),
              onSelect: (id) => { setNewRole(id) },
              selectedId: newRole,
              items: roleItems,
              label: ROLE_LABEL[newRole] || newRole,
              disabled: false,
            }),
            btn(userBusy ? tr("保存中…", "Saving…") : tr("添加 / 更新", "Add / Update"), addUser, { primary: true, disabled: userBusy || !newUser.trim() || !newPass }))),

        group(tr("只读分享链接", "Read-only Share Links"),
          tr("生成限时只读链接，无需账号即可查看 DSH（只读，不能发送/修改）。", "Create a time-limited read-only link. No account needed to view DSH (read-only; sending/editing is blocked)."),
          shares.length ? shares.map((s) =>
            h("div", { className: "am-row am-row-between", key: s.token },
              h("span", { className: "am-v" }, (s.note || s.sessionId) + "（" + (s.expiresAt || "").replace("T", " ").slice(0, 16) + " " + tr("到期", "expires") + "）"),
              h("span", { className: "am-row" },
                btn(tr("复制", "Copy"), () => copyText(shareUrl(s.token)), { small: true, disabled: shareBusy }),
                btn(tr("撤销", "Revoke"), () => removeShare(s.token), { small: true, danger: true, disabled: shareBusy })))) : h("div", { className: "am-note" }, tr("暂无分享。", "No shares yet.")),
          h("div", { className: "am-row" },
            h("input", { className: "am-input am-input-flex", placeholder: tr("会话 ID", "Session ID"), value: shareSessionId, onChange: (e) => setShareSessionId(e.target.value) }),
            h("input", { className: "am-input am-input-flex", placeholder: tr("备注（可选）", "Note (optional)"), value: shareNote, onChange: (e) => setShareNote(e.target.value) }),
            h("input", { className: "am-input", style: { width: "80px" }, placeholder: tr("分钟", "minutes"), value: shareTtl, onChange: (e) => setShareTtl(e.target.value) })),
          h("div", { className: "am-row" },
            btn(shareBusy ? tr("创建中…", "Creating…") : tr("创建分享链接", "Create share link"), createShare, { primary: true, disabled: shareBusy || !shareSessionId.trim() }))),

        group(tr("审计日志", "Audit Log"), null,
          auditRows.length ? auditRows : h("div", { className: "am-note" }, tr("暂无记录。", "No records yet.")),
          h("div", { className: "am-row" }, btn(tr("刷新", "Refresh"), refresh, { small: true }))),

        group(tr("工具白名单 / 黑名单", "Tool Allow / Deny List"),
          tr("一行一个工具名（如 pwsh、edit）。白名单非空时只允许列表内工具；黑名单始终拒绝，优先于白名单。", "One tool name per line (e.g. pwsh, edit). When the allow list is non-empty only listed tools are allowed; the deny list always wins."),
          h("div", { className: "am-column" },
            h("div", { className: "am-label" }, tr("白名单（留空不限制）", "Allow list (empty = no limit)")),
            h("textarea", { className: "am-ta", rows: 3, value: allowedToolsText, placeholder: tr("例如 pwsh\nedit\nread", "e.g. pwsh\nedit\nread"), onChange: (e) => setAllowedToolsText(e.target.value) }),
            h("div", { className: "am-label" }, tr("黑名单", "Deny list")),
            h("textarea", { className: "am-ta", rows: 3, value: deniedToolsText, placeholder: tr("例如 pwsh", "e.g. pwsh"), onChange: (e) => setDeniedToolsText(e.target.value) })),
          h("div", { className: "am-row" },
            btn(toolBusy ? tr("保存中…", "Saving…") : tr("保存", "Save"), saveTools, { primary: true, disabled: toolBusy }),
            msg ? h("span", { className: "am-note-inline" }, msg) : null)),

        group(tr("IP 白名单 / 黑名单", "IP Allow / Deny List"),
          tr("一行一个 CIDR（如 192.168.0.0/16）或单独 IP（自动补全 /32、/128）。", "One CIDR per line (e.g. 192.168.0.0/16) or a bare IP (auto-completed to /32 or /128)."),
          h("div", { className: "am-column" },
            h("div", { className: "am-label" }, tr("白名单", "Allow list")),
            h("textarea", { className: "am-ta", rows: 3, value: allowText, placeholder: tr("例如 192.168.1.0/24\n10.0.0.5", "e.g. 192.168.1.0/24\n10.0.0.5"), onChange: (e) => setAllowText(e.target.value) }),
            h("div", { className: "am-label" }, tr("黑名单", "Deny list")),
            h("textarea", { className: "am-ta", rows: 3, value: denyText, placeholder: tr("例如 203.0.113.0/24", "e.g. 203.0.113.0/24"), onChange: (e) => setDenyText(e.target.value) })),
          h("div", { className: "am-row" },
            btn(saving ? tr("保存中…", "Saving…") : tr("保存", "Save"), save, { primary: true, disabled: saving }),
            msg ? h("span", { className: "am-note-inline" }, msg) : null))
      )
    }

    const CSS = [
      // 行式布局（与通用设置一致；紧凑）
      ".am-section{display:flex;flex-direction:column;width:100%;min-width:0;}",
      ".am-group{display:flex;flex-direction:column;gap:6px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2);}",
      ".am-section > .am-group:last-child{border-bottom:none;}",
      ".am-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary);}",
      ".am-desc{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary);}",
      ".am-column{display:flex;flex-direction:column;gap:6px;}",
      ".am-row{display:flex;align-items:center;gap:8px;min-height:0;flex-wrap:wrap;}",
      ".am-row-between{justify-content:space-between;}",
      ".am-k{color:var(--dsw-alias-label-tertiary);min-width:120px;font-size:13px;line-height:22px;}",
      ".am-k-time{min-width:130px;font-size:12px;}",
      ".am-v{font-size:13px;line-height:22px;color:var(--dsw-alias-label-primary);word-break:break-all;}",
      ".am-label{font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".am-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}",
      ".am-note-inline{font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".am-warn{font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary);}",
      ".am-link{color:var(--dsw-alias-brand-text);}",
      // 胶囊按钮（复刻 Button.module.css，无 transition——hover/active 即切）
      ".am-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;border:none;border-radius:18px;cursor:pointer;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-module-platform);padding:0 14px;height:36px;}",
      ".am-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
      ".am-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active);}",
      ".am-btn:disabled{opacity:.4;cursor:not-allowed;}",
      ".am-btn-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);}",
      ".am-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}",
      ".am-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);}",
      ".am-btn-sm{height:28px;font-size:12px;line-height:18px;padding:0 10px;border-radius:14px;}",
      // 选择器胶囊（复刻 LanguageRow/EnterBehaviorRow 的 selector：h36 r18，文字+chevron gap12）
      ".am-select-wrap{position:relative;display:inline-flex;}",
      ".am-select{display:inline-flex;align-items:center;gap:12px;height:36px;padding:0 14px;border:none;border-radius:18px;background:var(--dsw-alias-bg-module-platform);font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);cursor:pointer;}",
      ".am-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
      ".am-select:disabled{opacity:.4;cursor:not-allowed;}",
      ".am-select-label{white-space:nowrap;}",
      ".am-select-chevron{flex:none;display:inline-flex;align-items:center;color:var(--dsw-alias-label-tertiary);}",
      // 下拉卡片（复刻 Menu.module.css：r12 反色描边 shadow-lv3，4px 内边距）
      ".am-menu{position:fixed;z-index:1100;box-sizing:border-box;padding:4px;display:flex;flex-direction:column;gap:0;border:1px solid var(--dsw-alias-border-inverted);border-radius:12px;background:var(--dsw-specific-menu);box-shadow:var(--dsw-shadow-lv3);min-width:164px;max-width:320px;}",
      ".am-menu-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:5px 10px;border:none;border-radius:10px;background:transparent;cursor:pointer;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left;}",
      ".am-menu-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
      ".am-menu-item:disabled{opacity:.4;cursor:not-allowed;}",
      ".am-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".am-menu-check{flex:none;display:inline-flex;align-items:center;color:var(--dsw-alias-label-primary);}",
      // 文本输入 / 多行输入
      ".am-input{height:36px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-specific-input-major);font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);box-sizing:border-box;}",
      ".am-input:focus{outline:none;border-color:var(--dsw-alias-brand-text);}",
      ".am-input-flex{flex:1;min-width:140px;}",
      ".am-ta{width:100%;box-sizing:border-box;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-specific-input-major);font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);font-family:monospace;resize:vertical;}",
      ".am-ta:focus{outline:none;border-color:var(--dsw-alias-brand-text);}",
    ].join("")

    exports.apply = function apply(ctx) {
      const slots = ctx.get("slots")
      if (slots === undefined) return

      // 跟随 DSH 语言设置：locale 服务在设置切语言时会 publish 新 snapshot。
      const locale = ctx.get("locale")
      const readLang = () => {
        try {
          const s = locale && typeof locale.getLocale === "function" ? locale.getLocale() : null
          return s && s.active === "en" ? "en" : "zh"
        } catch { return "zh" }
      }
      const langStore = { lang: readLang(), listeners: new Set() }
      if (locale && typeof locale.subscribe === "function") {
        ctx.effect(() => locale.subscribe(() => {
          langStore.lang = readLang()
          for (const fn of langStore.listeners) fn()
        }), "dsh-access-manager: locale")
      }
      const useLang = () => {
        const [lang, setLang] = React.useState(langStore.lang)
        React.useEffect(() => {
          const fn = () => setLang(langStore.lang)
          langStore.listeners.add(fn)
          return () => { langStore.listeners.delete(fn) }
        }, [])
        return lang
      }

      ctx.effect(() => {
        const style = document.createElement("style")
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      })
      slots.inject("settings.section", () => slots.register(
        { name: "settings.section", id: "access-manager", order: 60, label: "访问管理 / Access Manager" },
        () => h(Panel, { useLang }),
      ))
    }
    exports.inject = []

    return module.exports
  },
})
