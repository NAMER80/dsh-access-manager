# dsh-access-manager 页面设计规范（UI_DESIGN）

> 本文档规定「访问管理」面板的页面设计与交互规范。原则：**与 DSH 内置「通用设置」页面保持一致**——相同的排版、相同的间距、相同的组件语言，让插件面板看起来是 DSH 原生的一部分，而不是"外挂的插件页"。
>
> 对照实现：`lib/client.js` 中的 CSS 常量与 `Panel` 组件；参考源：`reference/deepseek-harness/packages/client/ui-settings-general/`、`ui-primitives/`、`ui-theme/`。
>
> 版本：随插件 **v1.2** 定稿（v1.2 起次级按钮带底衬、新增自定义域名输入框）；后续 UI 改动按 §12 维护规范同步更新本文档。

---

## 1. 设计原则

| # | 原则 | 说明 |
|---|---|---|
| 1 | **复刻通用设置** | 所有布局、控件、动效都以 DSH 内置设置页为准，不发明新风格 |
| 2 | **不用硬编码颜色** | 一律使用 `--dsw-*` 主题变量，自动适配明/暗主题与品牌主题 |
| 3 | **无过渡动画** | hover/active 状态**立即切换**（与 Button.module.css 一致），不做渐变动效，避免"拖沓感" |
| 4 | **明确可分辨** | 所有可点击控件在**非高亮状态也必须可见**——给次级按钮与选择器一样的"底衬"背景，不能与页面背景融为一体 |
| 5 | **信息密度紧凑** | 行高、字号、间距贴合通用设置的紧凑风格 |

---

## 2. 布局结构（Section → Group → Row）

```
设置对话框
└── 访问管理（settings.section 注册项，order=60）
    └── .am-section                    弹性列，width:100%
        ├── .am-group                  一组设置；上下 padding 12px，底部 1px 分割线
        │   ├── .am-title              组标题（14px）
        │   ├── .am-desc               组说明（12px 三级文字色）
        │   └── .am-row / .am-column   行 / 纵向块
        ├── .am-group                  （每组之间用分割线划分区域）
        └── .am-group:last-child       最后一组去掉底部分割线
```

### 2.1 分组（.am-group）

| 属性 | 值 |
|---|---|
| 布局 | `flex-direction:column; gap:6px` |
| 内边距 | `padding:12px 0`（行式布局，非卡片式——通用设置即此风格） |
| 分割线 | `border-bottom:1px solid var(--dsw-alias-border-l2)` |
| 末组 | 去掉底部分割线（`.am-section > .am-group:last-child`） |

### 2.2 行（.am-row / .am-row-between / .am-column）

| 类 | 用途 | 关键样式 |
|---|---|---|
| `.am-row` | 键值行 / 控件行 | `display:flex; align-items:center; gap:8px; flex-wrap:wrap` |
| `.am-row-between` | 两端对齐行（如时间行） | 追加 `justify-content:space-between` |
| `.am-column` | 纵向堆叠多个子行 | `display:flex; flex-direction:column; gap:6px` |

### 2.3 文本角色

| 类 | 用途 | 样式 |
|---|---|---|
| `.am-title` | 组标题 | 14px / 22px / `--dsw-alias-label-primary` |
| `.am-desc` | 组说明 | 12px / 18px / `--dsw-alias-label-tertiary` |
| `.am-k` | 键名（行左列） | 13px / `--dsw-alias-label-tertiary`，`min-width:120px` |
| `.am-v` | 值（行右列） | 13px / `--dsw-alias-label-primary`，`word-break:break-all` |
| `.am-note` | 脚注 / 提示 | 12px / `--dsw-alias-label-tertiary` |
| `.am-warn` | 错误 / 失败提示 | 12px / `--dsw-alias-state-warn-primary` |
| `.am-link` | 可点击链接 | `--dsw-alias-brand-text` |

---

## 3. 按钮（胶囊按钮，复刻 Button.module.css）

**通用规则**：`border-radius:18px`（小号 14px）；**无 transition**，hover/active 立即切换。

### 3.1 视觉层级

| 层级 | 类 | 常态背景 | hover | active |
|---|---|---|---|---|
| 主操作 | `.am-btn-primary` | `--dsw-alias-button-primary-fill`，前景 `--dsw-alias-label-primary-foreground` | `--dsw-alias-button-primary-hover` | 同 hover |
| 次级操作（**默认**） | `.am-btn` | **`--dsw-alias-bg-module-platform`（必填底衬！）** | `--dsw-alias-interactive-bg-hover` | `--dsw-alias-interactive-bg-active` |
| 危险操作 | `.am-btn.am-btn-danger` | 同次级 | `--dsw-alias-interactive-bg-hover-danger` | 同 hover |
| 禁用 | 任意 + `:disabled` | `opacity:.4; cursor:not-allowed` | — | — |

> **⚠️ 关键规则（本次修复）**：次级按钮**必须**带 `--dsw-alias-bg-module-platform` 底衬背景。此前用 `background:transparent`，非高亮时与白色面板融为一体、完全无法分辨。该底衬与下拉选择器（`.am-select`）同一变量，保证"所有可点控件在面板上同样可见"。

### 3.2 尺寸

| 尺寸 | 类 | 高度 | 圆角 | 字号/行高 | 内边距 |
|---|---|---|---|---|---|
| 标准 | `.am-btn` | 36px | 18px | 14px/22px | 0 14px |
| 小号 | `.am-btn-sm` | 28px | 14px | 12px/18px | 0 10px |

### 3.3 语义约定

- 开关类按钮文案随状态变化：`开启局域网访问` ⇄ `关闭局域网访问`；操作中加后缀 `切换中…`（同时 `disabled`）。
- 主/次关系：开启（正向操作）= primary；关闭 / 删除 / 保存 = 次级。
- 同一行多个按钮时（如 `关闭远程隧道` + `保存 frp 配置`），用 `.am-row` + `gap:8px` 排布。

---

## 4. 下拉选择器（复刻 LanguageRow/EnterBehaviorRow 的 selector + Menu）

### 4.1 选择器胶囊（.am-select，`SelectMenu` 组件的触发器）

| 属性 | 值 |
|---|---|
| 高度 / 圆角 | 36px / 18px |
| 背景 | `--dsw-alias-bg-module-platform`（**可见底衬**） |
| 内部 | 文字 + **12px 间距** + chevron 图标（`--dsw-alias-label-tertiary` 色） |
| hover | `--dsw-alias-interactive-bg-hover`，无过渡 |
| 禁用 | `opacity:.4; cursor:not-allowed` |

### 4.2 下拉卡片（.am-menu，复刻 Menu.module.css）

| 属性 | 值 |
|---|---|
| 定位 | `position:fixed; z-index:1100`（面板祖先无 transform，fixed 可逃出裁剪） |
| 外观 | `border:1px solid var(--dsw-alias-border-inverted)`、`border-radius:12px`、`background:var(--dsw-specific-menu)`、`box-shadow:var(--dsw-shadow-lv3)`、内边距 4px |
| 尺寸 | `min-width:164px; max-width:320px` |
| 菜单项 | 高度 34px+，`border-radius:10px`，hover `--dsw-alias-interactive-bg-hover`；选中项右侧 ✓（`--dsw-alias-label-primary`） |
| 交互 | 点击项即选中并关闭；点击外部 / Esc 关闭 |

### 4.3 使用场景

- 「后端」选择（cloudflared / tailscale / frp）
- 「角色」选择（完全控制 / 受限 / 只读）

---

## 5. 文本输入（.am-input / .am-ta）

| 属性 | 值 |
|---|---|
| 高度 | 36px（输入框）/ 多行自适应 |
| 边框 | `1px solid var(--dsw-alias-border-l2)` |
| 背景 | `--dsw-specific-input-major` |
| 圆角 | 10px |
| 聚焦 | 去 outline，`border-color:var(--dsw-alias-brand-text)` |
| 弹性 | `.am-input-flex`：`flex:1; min-width:140px`（与键名 `.am-k` 同行时自动占满） |

---

## 6. 面板内容结构（当前实现）

| 组 | 内容 | 控件 |
|---|---|---|
| 当前访问状态 | 监听 / 公网地址 / 局域网地址 / 刷新 | `infoRow` + 小号次级按钮 |
| 局域网访问 | 状态 / 监听 / 访问地址（只读 URL 列表）/ 固定域名（可选单输入）/ 开关 | 主/次开关按钮 + 输入框 + 小号保存按钮 |
| 远程隧道 | 后端（选择器）、状态、访问地址、自定义域名（仅 frp 显示）、frp 配置、开关、后端可用性提示 | 选择器 + 输入框 + 开关按钮 |
| 多用户与角色 | 用户列表（用户名+角色+删除）、新增行、角色选择器 | 输入框 + 选择器 + 主按钮 |
| 审计日志 | 最近 5 条（时间 / 动作 / 来源 IP） | 只读行 |
| IP 白名单黑名单 | 两个 textarea（每行一个 CIDR） | 多行输入 |

> 组顺序即 tab 顺序；「IP 白名单黑名单」为最后一组。

---

## 7. 交互与状态约定

1. **忙碌态**：任何进行中的操作使相关控件 `disabled`（`opacity:.4`），按钮文案加 `…` / `切换中…`；操作完成后 `refresh()` 重新拉取状态。
2. **错误提示**：操作失败在面板顶部/行内以 `.am-warn` 显示失败原因（如 `失败原因：…`），不清空已输入内容。
3. **显式保存**：输入类配置（自定义域名、自定义地址、frp 参数、CIDR）用**保存按钮**提交，不用 blur 自动保存（避免 blur+点击按钮触发两次提交）。保存时值未变则跳过；失败不清空已输入内容。
4. **外部变化同步**：每次面板打开 / 每次操作后都重新 `GET /access/api/{status,tunnel,users,audit,config}` 刷新，显示真实运行态。
5. **立即切换**：所有按钮 hover/active 无过渡动画，单击即生效。

---

## 8. 主题变量速查（本项目用到的 --dsw-*）

| 变量 | 用途 |
|---|---|
| `--dsw-alias-bg-module-platform` | 次级按钮 / 选择器的**可见底衬** |
| `--dsw-alias-label-primary` | 主要文字 |
| `--dsw-alias-label-tertiary` | 次要文字（说明、键名、脚注） |
| `--dsw-alias-border-l2` | 分组分割线、输入框边框 |
| `--dsw-alias-border-inverted` | 下拉卡片描边 |
| `--dsw-specific-input-major` | 输入框背景 |
| `--dsw-specific-menu` | 下拉卡片背景 |
| `--dsw-alias-interactive-bg-hover` / `-active` | 控件 hover / 按下底衬 |
| `--dsw-alias-interactive-bg-hover-danger` | 危险操作 hover |
| `--dsw-alias-button-primary-fill` / `-hover` | 主按钮常态 / hover |
| `--dsw-alias-label-primary-foreground` | 主按钮文字 |
| `--dsw-alias-state-warn-primary` | 警告 / 错误文字 |
| `--dsw-alias-brand-text` | 链接、聚焦边框 |
| `--dsw-shadow-lv3` | 下拉卡片阴影 |

> 新增任何视觉元素时：先查 `ui-theme` 的 design-platform.css 是否已有对应变量，**禁止**硬编码颜色值；本插件 CSS 必须能同时在明/暗主题下工作。

---

## 9. SelectMenu 组件实现要点（自定义下拉）

DSH 没有导出可直接复用的 Menu 组件，面板里的下拉是**自研 `SelectMenu`**（`lib/client.js` 顶部），仅复刻了 DSH Menu 的**视觉**，交互细节自实现：

| 关注点 | 实现 |
|---|---|
| 触发方式 | 胶囊按钮 `.am-select`（点击展开/收起） |
| 定位 | `position:fixed` + 打开时按 anchor 的 `getBoundingClientRect()` 计算坐标（面板祖先有 `overflow:auto/hidden` 但**无 transform**，fixed 可逃出裁剪） |
| 跟随 | scroll / resize 时重新计算位置（`useLayoutEffect` 监听） |
| 关闭 | 点击菜单项选中并关闭；点击外部 / 按 Esc 关闭 |
| 受控 | `open / onToggle / onClose / onSelect / selectedId / items / label / disabled` 全部由父组件控制，保证与面板其他状态一致刷新 |
| 可用性 | 菜单项是真实 `button`，键盘可达；选中项在菜单内高亮 + 尾部 ✓ |

> 若未来 DSH 导出可复用 Menu，优先换用官方组件；换之前确认视觉 token（`--dsw-specific-menu`、`--dsw-alias-border-inverted`、`--dsw-shadow-lv3`）仍一致。

## 10. 面板数据流（browser ↔ host）

面板是**纯展示 + 动作转发**层，不做本地状态裁决——一切以 host 返回为准：

```
Panel（client.js）
  │  mount / 每次操作后
  ▼
GET  /access/api/status / tunnel / users / audit / config   → 渲染真实状态
POST /access/api/proxy   {enabled}     局域网开关
POST /access/api/tunnel  {enabled|backend|frp*|hostname}   隧道开关/配置
POST /access/api/users   {username,password,role|remove}   用户增删改
POST /access/api/config  {allowCidrs,denyCidrs,lanHosts}   IP 白/黑名单 + 自定义局域网地址
```

- 所有 POST 由 host 端统一做：settings 持久化（schemastery）、子进程状态机、审计、运行中配置变更自动重启
- 面板只关心返回的 `{ok, ...}`：失败时用 `.am-warn` 展示 `error`，**不清空用户输入**
- 输入类配置（自定义域名、frp 参数）**失焦自动保存**；值未变则跳过请求（避免无谓 POST）

## 11. 明/暗主题验证清单

改动样式后至少验证以下项（Playwright `browser_evaluate` 取 computed style）：

1. 次级按钮背景 == `.am-select` 背景（同一变量 `--dsw-alias-bg-module-platform`），**不等于**面板背景
2. 主按钮背景为 `--dsw-alias-button-primary-fill`，文字为 `--dsw-alias-label-primary-foreground`
3. 分割线可见（`--dsw-alias-border-l2` 在浅色 `rgba(0,0,0,.1)` / 暗色 `rgba(255,255,255,.12)`）
4. 下拉菜单卡片有描边 + 阴影，不透明（`--dsw-specific-menu`）
5. 所有文字用 token 色，无黑/白硬编码

---

## 12. 维护规范（给后续改动）

1. 改动样式 → 同步更新本文档对应章节。
2. 新增控件 → 先确认通用设置里有没有同款（选择器/按钮/输入框），有则复刻，没有才新造。
3. 每次改动后按 §11 清单在明/暗两套主题下各目检一次。
4. CSS 一律放进 `lib/client.js` 的 `CSS` 常量，与组件同文件，随客户端 bundle 一起发布（`?rev=<sha1>` 缓存失效）。
5. 面板改结构 → 同步更新 §6 内容结构表与 §10 数据流。
