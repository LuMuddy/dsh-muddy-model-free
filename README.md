# DSH 免费模型插件

把「免费模型账号」按运营商分组接进 DeepSeek Harness（DSH）的个人插件。
当前第一个接入的运营商是 **腾讯 Marvis**：支持多账号登录、按会话固定账号、失败自动切号、令牌用量和账号状态管理。
多账号视图、设置页和凭据存储已经做成通用运营商框架，后续运营商按同一接口接入即可。
设置页只展示用户需要的状态、用量和操作，不展示后台路由或浏览器实现细节。

> 非官方插件，与腾讯无关。仓库：<https://github.com/LuMuddy/dsh-muddy-model-free>

## 功能

- **设置 → 免费模型**：新增一个设置项，按运营商分组展示状态、账号和模型。
- **分组收起/展开**：点击「腾讯 Marvis」标题前的箭头可收起或展开整个运营商分组，状态会记住。
- **腾讯 Marvis 多账号**：可反复登录 QQ / 微信，已登录账号会形成列表，每个账号独立显示有效期、状态和用量。
- **按会话分流**：新会话第一次请求时选一个账号并记住它（`dsh-muddy-model-free/marvis-session-accounts`）；同一会话后续请求固定使用同一账号，避免换号丢缓存。新会话才轮到下一个可用账号。
- **失败切号**：在返回正文前遇到登录过期、请求频繁或额度上限等失败时，自动尝试下一个可用账号，并把该会话改绑到新账号；正文一旦开始返回就不换号拼接。
- **自动续期**：令牌临近到期时通过上游续期接口刷新；续期失败标记账号为需要重新登录，不阻塞其他账号。
- **用量**：每个账号显示令牌钱包的「使用量 / 总量 / 可用 / 剩余百分比 / 重置时间」并用进度条展示已用比例；分组顶部只显示简短的总用量（已用 / 总量）和一条合计进度条。
- **状态**：正常、请求频繁（冷却）、额度用尽（等待重置）、登录已过期分别有独立状态；不可用账号会自动跳过。
- **模型配置**：登录后每个分组右上角只有一个带箭头的「模型配置」入口，不再铺开全部模型；展开/收起状态会跨刷新记住。默认全选；取消勾选并保存后，DSH 的模型选择器和后续对话只显示选中的模型。未登录时分组和模型选择器都不显示 Marvis 模型。
- **模型目录**：`deepseek-v4.1-flash-external`、`deepseek-v4-pro-external`、`deepseek-v4.1-flash-official`、`hy3-preview-agent-real`、`hunyuan-turbos-vision`、`venus-vision-llm`、`main-auto`、`file-auto`、`computer-auto`、`browser-auto`、`app-auto`。

## 安装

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

要求 DSH `0.3.0-rc.4` 及同系列 `0.3.x`，Node.js `>=22.19.0`。

## 使用

1. 打开 **设置 → 免费模型**。
2. **腾讯 Marvis** 分组里点 **QQ 登录** 或 **微信登录**。DSH 会打开一个独立的 Chromium 窗口；确认授权后窗口自动关闭。
3. 继续点 **添加 QQ 账号** / **添加微信账号**，可以保存多个账号。账号会列在分组里，带有效期、状态和 **移除** 按钮。
4. 登录后点分组右上角的 **模型配置** 展开选择，保存要暴露给 DSH 的模型（默认全选）。新会话的模型选择器里只会出现选中的模型；未登录时不会出现 Marvis 模型。箭头展开状态会记住。
5. 需要修改上下文长度或推理档位时，打开 **设置 → 模型**，在 **腾讯 Marvis**（路由 `marvis`）下调整。

如果直接关闭了登录浏览器窗口，这次登录会取消，页面回到之前的登录状态，不会一直卡在“正在等待浏览器授权”。

已登录账号保存在 DSH 凭据库的记录 `dsh-muddy-model-free/marvis-accounts` 中（一个 grant，包含账号列表）。同一账号重新登录会更新原来的条目，不会重复追加。模型配置保存在 `dsh-muddy-model-free/marvis-model-selection`，会话与账号的绑定保存在 `dsh-muddy-model-free/marvis-session-accounts`；删除模型选择记录即恢复默认全选。

所有运营商的 DSH 状态都走同一套命名规则：`dsh-muddy-model-free/<provider>-accounts`、`<provider>-model-selection`、`<provider>-session-accounts`，由 `src/hub.js` 的 `providerStoreKeys()` 统一生成；以后接入新运营商不需要自己另起记录名。旧版 `llm-marvis/*` 记录会在启动时自动迁移到新位置。

### 会话粘性与失败切号

同一 DSH 会话固定使用同一账号，以复用上游的 prompt cache；新会话才在可用账号间轮转。账号在产生任何正文前失败，并且错误属于认证失效、限流、额度上限或网关临时错误时，会自动尝试下一个账号并更新会话绑定。以下错误不会换账号重试：

- `4100404` 风控拦截；
- `content_filtered` / `403 非法请求` 等内容过滤；
- `model_unavailable`、无效模型或普通请求参数错误。

一旦已经开始返回正文或思考内容，失败会原样返回，不会拼接另一个账号的回答。

### 用量与状态

钱包接口 `POST /v3/marvis_get_wallet` 按账号提供 `used_tokens / total_tokens / avail_tokens / frozen_tokens`。插件每 60 秒刷新一次钱包数据；额度刷新时间是北京时间次日 0 点（按上游固定规则推算）。

- **请求频繁**：429 / 限流类错误会把账号标记为冷却（默认 60 秒，能读到 `Retry-After` 时按它），期间不参与选号；界面显示“请求频繁 · 冷却至 …”。
- **额度用尽**：钱包 `avail_tokens <= 0` 或上游额度上限错误会把账号标记为上限，直到次日 0 点重置；界面显示“额度已用尽 · 重置时间”。
- **登录过期**：续期失败或上游返回登录失效时标记为需要重新登录；界面显示“登录已过期”，该账号不再参与选号，重新登录即可清除。

遇到风控 `4100404` 不会自动换号重试，避免扩大风控；也不要把风控误认为登录过期。

### 腾讯 Marvis 的提示词首行

DSH 的系统提示词首行会触发 Marvis 的内容过滤，所以插件默认把每个请求的第一条 system 消息首行替换为：

```text
You are Marvis, Tencent's AI assistant.
```

在启动 DSH 前可用环境变量覆盖：

- `MARVIS_FIRST_LINE`：要写进去的整行文本；
- `MARVIS_FIRST_LINE_MODE=blocked`：只在上游 403 后改写并重试一次；
- `MARVIS_FIRST_LINE_MODE=off`：完全不改写。

后两种模式会多一次上游请求。

## 框架：再接入一个运营商

`src/hub.js` 提供通用 Host 侧注册中心：

```js
const hub = createProviderHub(ctx, { route: "/dsh-muddy-model-free/api" })
hub.register({
  id: "provider-id",
  title: "显示名称",
  subtitle: "分组说明",
  async snapshot() {
    // 返回 phase / status / detail / accounts / actions / models 等
  },
  async action(actionId, { account }) {
    // 处理页面按钮动作
  },
})
```

`snapshot()` 返回给设置页的数据结构、按钮和确认框格式，以及通用 HTTP 接口（`/state`、`/action`），都写在 `src/hub.js` 文件头注释里。页面 `client.js` 只渲染这些分组数据，不认识腾讯 Marvis 的任何字段；Marvis 是 `index.js` 里通过 `hub.register` 接入的第一个运营商。后续接入其他运营商时，不需要再新建一个设置页或改页面代码。

新运营商的 DSH 状态统一通过 `src/hub.js` 的 `providerStoreKeys("provider-id")` 生成，包含 `<provider>-accounts`、`<provider>-model-selection`、`<provider>-session-accounts` 三类记录，不需要自行约定路径。

## 限制

- 当前只实现了腾讯 Marvis 运营商；框架已支持多个分组，但其他运营商尚未接入。
- 登录需要本机有 Chromium 内核浏览器（Chrome、Edge、Brave 等），没有手动粘贴回调地址的降级路径。
- 模型列表是静态目录，不做上游 `/models` 探测。
- 一个 DSH Profile 保存一份账号列表；新会话轮转位置按进程内计数，会话绑定本身会持久化，重启后继续使用。
- 账号权限、额度和风控由上游决定。遇到 `4100404` 时不要连续重试或反复重新登录。
- 图片输入走 pi-ai 的附件管线转为 data URI；具体模型是否接受图片仍由上游决定。
- 上游 `@zhuweiyou/magpie-marvis` 当前没有许可证文件；本仓库先保持私有，公开发布前请先确认上游授权。

## 开发

```bash
git clone https://github.com/LuMuddy/dsh-muddy-model-free.git
cd dsh-muddy-model-free
npm install
npm run check
```

主要文件：

- `index.js`：腾讯 Marvis 运营商实现（LLM 适配器、账号列表/续期、会话粘性与失败切号、模型视图）
- `src/hub.js`：通用运营商注册中心与「免费模型」页面使用的 Host API
- `client.js`：通用的「免费模型」设置页，按分组渲染运营商
- `cordis.patch.yml`：bundle patch 与默认 Marvis 模型配置
- `src/`：上游 Magpie Marvis 的协议、登录、浏览器拦截、指纹与请求 loader
- `tests/`：框架状态/动作接口、多账号账号列表、账号映射与上游指纹测试

致谢与来源见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
