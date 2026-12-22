# DSH 免费模型插件

把「免费模型账号」按运营商分组接进 DeepSeek Harness（DSH）的个人插件。当前已接入腾讯 Marvis、WorkBuddy、WorkBuddy AI 三个分组，支持多账号登录、按会话固定账号、失败自动切号、令牌用量和账号状态管理。多账号视图、设置页和凭据存储为通用运营商框架，后续运营商按同一接口接入即可。

**WorkBuddy** 和 **WorkBuddy AI** 两个分组支持浏览器登录、使用 WorkBuddy 桌面版登录，也会从 magpie 的 `plugin-auth.json` 导入已登录的 `workbuddy` / `workbuddy-ai` 账号（写入 `dsh-muddy-model-free/<provider>-accounts`），模型列表取 magpie 对应的 provider 配置，请求复用 `@magpie-community/opencode-workbuddy-auth` 的 loader。

设置页只展示用户需要的状态、用量和操作，不展示后台路由或浏览器实现细节。

> 非官方插件。仓库：<https://github.com/LuMuddy/dsh-muddy-model-free>

## 功能

- **设置 → 免费模型**：按运营商分组展示状态、账号、用量和模型配置。
- **分组收起/展开**：点击运营商标题前的箭头可收起或展开整个分组，状态会记住。
- **多账号**：可反复登录 QQ / 微信，已登录账号会形成列表，每个账号独立显示有效期、状态和用量。
- **按会话分流**：新会话第一次请求时选一个账号并记住它（`dsh-muddy-model-free/<provider>-session-accounts`）；同一会话后续请求固定使用同一账号，避免换号丢缓存。新会话才轮到下一个可用账号。
- **失败切号**：在返回正文前遇到登录过期、请求频繁或额度上限等失败时，自动尝试下一个可用账号，并把该会话改绑到新账号；正文一旦开始返回就不换号拼接。
- **自动续期**：令牌临近到期时通过上游续期接口刷新；续期失败标记账号为需要重新登录，不阻塞其他账号。
- **用量**：每个账号显示令牌钱包的「使用量 / 总量 / 可用 / 剩余百分比 / 重置时间」并用进度条展示已用比例；分组顶部只显示简短的总用量（已用 / 总量）和一条合计进度条。
- **WorkBuddy 用量与签到**：WorkBuddy / WorkBuddy AI 分组显示账号的积分用量和总用量；「免费模型」页面右上角的「签到」按钮点开后显示所有渠道的签到配置，可勾选要签到的项目、设一个统一的签到时间（默认每天 09:00），支持立即签到。
- **状态**：正常、请求频繁（冷却）、额度用尽（等待重置）、登录已过期分别有独立状态；不可用账号会自动跳过。
- **模型配置**：登录后每个分组右上角只有一个「模型配置」入口，点开是和签到一样的居中弹窗（固定大小，只有中间的模型列表滚动）。默认全选；取消勾选并保存后，DSH 的模型选择器和后续对话只显示选中的模型。未登录时分组和模型选择器都不显示该运营商的模型。
- **模型目录**：运营商提供的模型写在 `cordis.patch.yml` 中，可在模型配置里勾选；实际列表以配置文件为准。

## 安装

### 从仓库安装

```bash
git clone https://github.com/LuMuddy/dsh-muddy-model-free.git
cd dsh-muddy-model-free
npm install
```

然后在 DSH 中：**设置 → 插件 → 添加插件**，填入 clone 后目录的绝对路径。  
也可以命令行注册（在仓库目录执行）：

```bash
dsh plugin --profile desktop add "$(pwd)"
```

### 从分发包安装

```bash
npm pack
# 生成 dsh-muddy-model-free-<version>.tgz
```

把生成的 `.tgz` 发给对方。对方在 DSH 的 **设置 → 插件 → 添加插件** 中填入 `.tgz` 的绝对路径，或者执行：

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-muddy-model-free-<version>.tgz
```

要求 DSH `0.3.0-rc.4` 及同系列 `0.3.x`，Node.js `>=22.19.0`。

## 使用

1. 打开 **设置 → 免费模型**。
2. 在运营商分组里点 **QQ 登录** 或 **微信登录**，在弹出的窗口中完成授权。
3. 继续点 **添加 QQ 账号** / **添加微信账号**，可以保存多个账号。账号会列在分组里，带有效期、状态和 **移除** 按钮。
4. 登录后点分组右上角的 **模型配置** 展开选择，保存要暴露给 DSH 的模型（默认全选）。新会话的模型选择器里只会出现选中的模型；未登录时不会出现模型。箭头展开状态会记住。
5. 需要修改上下文长度或推理档位时，打开 **设置 → 模型**，在对应运营商下调整。
6. 如果直接关闭了登录浏览器窗口，这次登录会取消，页面回到之前的登录状态，不会一直卡在“正在等待浏览器授权”。

### Windows 登录浏览器打不开时

把 `scripts` 目录一起发给对方，双击 `scripts\diagnose-windows.cmd`（或在 PowerShell 中执行 `diagnose-windows.ps1`）。脚本会：

- 列出插件探测到的浏览器路径，以及哪些实际存在；
- 逐个短暂启动浏览器，测试远程调试端口是否能打开；
- 检查登录域名的 DNS、443 端口和 HTTPS 是否可达；
- 在脚本目录生成 `dsh-browser-diagnose-*.txt` 日志。

新版会优先尝试 Chrome / Edge；如果候选浏览器没有打开远程调试端口，会自动回退到下一个可用浏览器。如果浏览器装在非标准位置，可设置环境变量 `DSH_LOGIN_BROWSER` 为 `chrome.exe` / `msedge.exe` 的绝对路径后重试。

### 存储与迁移

所有运营商的 DSH 状态走同一套命名规则：

- `dsh-muddy-model-free/<provider>-accounts`
- `dsh-muddy-model-free/<provider>-model-selection`
- `dsh-muddy-model-free/<provider>-session-accounts`

记录名由 `src/hub.js` 的 `providerStoreKeys()` 统一生成；以后接入新运营商不需要自己另起记录名。旧版记录会在启动时自动迁移到新位置。同一账号重新登录会更新原来的条目，不会重复追加；删除模型选择记录即恢复默认全选。

### 会话粘性与失败切号

同一 DSH 会话固定使用同一账号，以复用上游的 prompt cache；新会话才在可用账号间轮转。账号在产生任何正文前失败，并且错误属于认证失效、限流、额度上限或网关临时错误时，会自动尝试下一个账号并更新会话绑定。以下错误不会换账号重试：

- `4100404` 风控拦截；
- `content_filtered` / `403 非法请求` 等内容过滤；
- `model_unavailable`、无效模型或普通请求参数错误。

一旦已经开始返回正文或思考内容，失败会原样返回，不会拼接另一个账号的回答。

### 用量与状态

令牌钱包接口按账号提供 `used_tokens / total_tokens / avail_tokens / frozen_tokens`。插件每 60 秒刷新一次钱包数据；额度刷新时间是北京时间次日 0 点（按运营商固定规则推算）。

- **请求频繁**：429 / 限流类错误会把账号标记为冷却（默认 60 秒，能读到 `Retry-After` 时按它），期间不参与选号；界面显示“请求频繁 · 冷却至 …”。
- **额度用尽**：钱包 `avail_tokens <= 0` 或上游额度上限错误会把账号标记为上限，直到次日 0 点重置；界面显示“额度已用尽 · 重置时间”。
- **登录过期**：续期失败或上游返回登录失效时标记为需要重新登录；界面显示“登录已过期”，该账号不再参与选号，重新登录即可清除。
- **风控拦截**：上游 `4100404` / `risk_blocked` 会把账号标记为风控拦截，期间不参与选号；界面显示“风控拦截 · 等待冷却（数分钟到数小时，严重时 1–3 天）”。和原插件一样，不设自动冷却时间、不自动重试，确认恢复后在账号行点“已确认恢复，解除风控”。

异常状态（登录过期、风控拦截、额度用尽、请求频繁）在账号行用红字显示；正常账号显示“有效期至 …”。

遇到风控 `4100404` 不会自动换号重试，避免扩大风控；也不要把风控误认为登录过期。

## 框架：再接入一个运营商

`src/hub.js` 提供通用 Host 侧注册中心：

```js
const hub = createProviderHub(ctx, { route: "/dsh-muddy-model-free/api" })
hub.register({
  id: "provider-id",
  title: "显示名称",
  subtitle: "分组说明",
  async snapshot() {
    // 返回 phase / status / accounts / actions / modelConfig 等
  },
  async action(actionId, { account }) {
    // 处理页面按钮动作
  },
})
```

`snapshot()` 返回给设置页的数据结构、按钮和确认框格式，以及通用 HTTP 接口（`/state`、`/action`），都写在 `src/hub.js` 文件头注释里。页面 `client.js` 只渲染这些分组数据，不认识具体运营商的字段；每个运营商通过 `hub.register` 接入。后续接入其他运营商时，不需要再新建一个设置页或改页面代码。

新运营商的 DSH 状态统一通过 `src/hub.js` 的 `providerStoreKeys("provider-id")` 生成，包含 `<provider>-accounts`、`<provider>-model-selection`、`<provider>-session-accounts` 三类记录，不需要自行约定路径。

## 限制

- WorkBuddy 支持浏览器登录 / 使用桌面版登录，也会从 magpie 的已登录账号导入。
- 登录需要本机有 Chromium 内核浏览器（Chrome、Edge、Brave 等），没有手动粘贴回调地址的降级路径。
- 模型列表是静态目录，不做上游 `/models` 探测。
- 一个 DSH Profile 保存一份账号列表；新会话轮转位置按进程内计数，会话绑定本身会持久化，重启后继续使用。
- 账号权限、额度和风控由上游决定。遇到 `4100404` 时不要连续重试或反复重新登录。
- 图片输入走 pi-ai 的附件管线转为 data URI；具体模型是否接受图片仍由上游决定。
- 部分上游代码当前没有许可证文件；本仓库先保持私有，公开发布前请先确认上游授权。

## 开发

```bash
git clone https://github.com/LuMuddy/dsh-muddy-model-free.git
cd dsh-muddy-model-free
npm install
npm run check
```

主要文件：

- `index.js`：已接入运营商实现（LLM 适配器、账号列表/续期、会话粘性与失败切号、模型视图）
- `src/workbuddy.js`：WorkBuddy 与 WorkBuddy AI（magpie 的 workbuddy / workbuddy-ai）运营商接入、账号导入与请求 loader
- `src/hub.js`：通用运营商注册中心、Host API 与统一凭据命名
- `client.js`：通用的「免费模型」设置页，按分组渲染运营商
- `cordis.patch.yml`：bundle patch 与默认模型配置
- `src/`：上游的协议、登录、浏览器拦截、指纹与请求 loader
- `tests/`：框架、账号、用量、状态、会话粘性与指纹测试

致谢与来源见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
