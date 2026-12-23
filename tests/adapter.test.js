import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import YAML from "yaml"

import { Config, __testing, apply } from "../index.js"
import { browserCandidates, findBrowser, findBrowsers, resetBrowserCache } from "../src/marvis/browser.mjs"

process.env.DSH_MUDDY_DISABLE_USAGE = "1"

const patch = YAML.parse(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8"))
const marvisPatch = patch[0].insert.find((row) => row.id === "dsh-muddy-model-free")
const providerConfig = marvisPatch.config.providers.marvis

function testContext() {
  const state = {
    adapter: undefined,
    directory: undefined,
    adapters: new Map(),
    directories: new Map(),
    records: new Map(),
    webRoutes: new Map(),
    routes: undefined,
  }
  const credentials = {
    async readRecord(key) { return state.records.get(String(key)) },
    async modifyRecord(key, mutate) {
      const next = await mutate(state.records.get(String(key)))
      if (next !== undefined) state.records.set(String(key), next)
      return state.records.get(String(key))
    },
    async deleteRecord(key) { state.records.delete(String(key)) },
  }
  const base = {
    fiber: { entry: { options: { id: "dsh-muddy-model-free" } } },
    credentials,
    get(name) { return name === "attachments" ? {} : undefined },
    on() { return () => {} },
    llm: {
      registerAdapter(routes, adapter) {
        for (const route of routes) state.adapters.set(route, adapter)
        if (routes.includes("marvis")) {
          state.routes = routes
          state.adapter = adapter
        }
        return () => {}
      },
      registerConfigurableProviders(entries) {
        state.directories.set(entries?.[0]?.provider, entries)
        if (entries?.[0]?.provider === "marvis") state.directory = entries
        return { replace() {}, [Symbol.dispose]() {} }
      },
    },
    inject(names, callback) {
      const scope = {
        effect(fn) { return fn() },
        settings: { configure() {} },
        webServer: {
          register(route) {
            state.webRoutes.set(route.path, route.handler)
            return () => {}
          },
        },
      }
      callback(scope)
    },
  }
  return { ctx: base, state }
}

function request(state, path, { method = "GET", body, headers = {}, remoteAddress = "127.0.0.1" } = {}) {
  const handler = state.webRoutes.get(path)
  assert.ok(handler, `no route registered for ${path}`)
  const req = {
    method,
    url: path,
    headers: { origin: "dsh-app://app", ...headers },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  let status = 0
  let raw = ""
  const res = {
    writeHead(code) { status = code },
    end(chunk) { raw += chunk ?? "" },
  }
  return Promise.resolve(handler(req, res)).then(() => ({
    status,
    body: raw ? JSON.parse(raw) : undefined,
  }))
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await tick(5)
  }
  throw new Error("timed out waiting for condition")
}

test("bundle patch matches the DSH pi-ai config schema", () => {
  assert.equal(marvisPatch.name, "dsh-muddy-model-free")
  assert.equal(marvisPatch.id, "dsh-muddy-model-free")
  const parsed = Config(marvisPatch.config)
  assert.equal(parsed.providers.get().marvis.displayName, "腾讯 Marvis")
  assert.ok(parsed.providers.get().marvis.models.length > 0)
})

test("the generic provider hub exposes the Marvis group without models before login", async () => {
  const { ctx, state } = testContext()
  apply(ctx, { providers: { marvis: providerConfig } })
  await tick()

  assert.deepEqual(state.routes, ["marvis"])
  assert.equal(state.directory[0].provider, "marvis")
  assert.equal(state.directory[0].displayName, "免费模型")
  assert.equal(state.directory[0].settingsNs, "dsh-muddy-model-free")

  const response = await request(state, "/dsh-muddy-model-free/api/state")
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  const provider = response.body.providers.find((entry) => entry.id === "marvis")
  assert.ok(provider)
  assert.equal(provider.title, "腾讯 Marvis")
  assert.equal(provider.phase, "disconnected")
  assert.deepEqual(provider.actions.map((action) => action.id), ["connect-qq", "connect-wechat"])
  assert.equal(provider.accounts.length, 0)
  assert.equal(provider.models, undefined)
  assert.equal(provider.modelConfig, undefined)

  const blocked = await request(state, "/dsh-muddy-model-free/api/state", { headers: { origin: "https://evil.example" } })
  assert.equal(blocked.status, 403)
})

test("the settings page lists every logged-in account and removes one by id", async () => {
  const { ctx, state } = testContext()
  const key = String(__testing.ACCOUNTS_KEY)
  state.records.set(key, {
    kind: "grant",
    payload: {
      version: 1,
      accounts: [
        {
          id: "acct-one",
          openid: "openid-one",
          accessToken: "token-one",
          refreshToken: "refresh-one",
          expiresAt: Date.now() + 60 * 60_000,
          guid: "guid-one",
          loginType: "1",
          nickname: "第一个账号",
        },
        {
          id: "acct-two",
          openid: "openid-two",
          accessToken: "token-two",
          refreshToken: "refresh-two",
          expiresAt: Date.now() + 60 * 60_000,
          guid: "guid-two",
          loginType: "2",
          nickname: "第二个账号",
        },
      ],
    },
  })
  apply(ctx, { providers: { marvis: providerConfig } })
  await tick()

  let response = await request(state, "/dsh-muddy-model-free/api/state")
  let provider = response.body.providers.find((entry) => entry.id === "marvis")
  assert.equal(provider.phase, "connected")
  assert.match(provider.status.zh, /2 个账号/)
  assert.deepEqual(provider.accounts.map((account) => account.key), ["acct-one", "acct-two"])
  assert.equal(provider.accounts[0].actions[0].id, "remove")
  assert.ok(provider.actions.some((action) => action.id === "disconnect-all"))
  assert.equal(provider.accounts[0].label.zh, "QQ·第一个账号")
  assert.equal(provider.accounts[1].label.zh, "微信·第二个账号")
  assert.ok(provider.modelConfig)
  assert.equal(provider.modelConfig.options.length, 11)
  assert.equal(provider.modelConfig.selected.length, 11)
  assert.equal((await state.adapter.listModels("marvis")).length, 11)

  const removed = await request(state, "/dsh-muddy-model-free/api/action", {
    method: "POST",
    body: { provider: "marvis", action: "remove", account: "acct-one" },
  })
  assert.equal(removed.status, 200)
  await waitFor(async () => {
    const next = await request(state, "/dsh-muddy-model-free/api/state")
    return next.body.providers[0].accounts.length === 1
  })
  response = await request(state, "/dsh-muddy-model-free/api/state")
  provider = response.body.providers.find((entry) => entry.id === "marvis")
  assert.deepEqual(provider.accounts.map((account) => account.key), ["acct-two"])
  assert.match(provider.status.zh, /1 个账号/)
})

test("the adapter hides models before login but still exposes capability metadata", async () => {
  const { ctx, state } = testContext()
  apply(ctx, { providers: { marvis: providerConfig } })

  assert.deepEqual(await state.adapter.listModels("marvis"), [])

  const reasoner = await state.adapter.resolveModel("marvis", "deepseek-v4.1-flash-external")
  assert.equal(reasoner.reasoning.defaultEffort, "high")
  assert.deepEqual(reasoner.reasoning.efforts.map((effort) => effort.id), ["low", "high", "max"])
  assert.equal(reasoner.context.contextWindow, 1_000_000)

  const plain = await state.adapter.resolveModel("marvis", "hunyuan-turbos-vision")
  assert.equal(plain.reasoning, undefined)
})

test("saving model selection hides unselected models from the adapter catalog", async () => {
  const { ctx, state } = testContext()
  state.records.set(String(__testing.ACCOUNTS_KEY), {
    kind: "grant",
    payload: {
      version: 1,
      accounts: [{
        id: "acct-one", openid: "openid-one", accessToken: "token-one", refreshToken: "refresh-one",
        expiresAt: Date.now() + 60 * 60_000, guid: "guid-one", loginType: "1", nickname: "one",
      }],
    },
  })
  apply(ctx, { providers: { marvis: providerConfig } })
  await tick()

  const initial = await request(state, "/dsh-muddy-model-free/api/state")
  assert.equal(initial.body.providers[0].modelConfig.selected.length, 11)
  assert.equal(initial.body.providers[0].modelConfig.selectAll.zh, "全选")
  assert.equal(initial.body.providers[0].modelConfig.selectNone.zh, "全不选")
  assert.equal((await state.adapter.listModels("marvis")).length, 11)

  const chosen = ["deepseek-v4.1-flash-external", "hunyuan-turbos-vision"]
  const saved = await request(state, "/dsh-muddy-model-free/api/action", {
    method: "POST",
    body: { provider: "marvis", action: "save-models", models: chosen },
  })
  assert.equal(saved.status, 200)
  const after = await request(state, "/dsh-muddy-model-free/api/state")
  assert.deepEqual(after.body.providers[0].modelConfig.selected, chosen)
  assert.match(after.body.providers[0].modelConfig.summary.zh, /2 \/ 11/)
  assert.deepEqual((await state.adapter.listModels("marvis")).map((model) => model.id), chosen)

  const empty = await request(state, "/dsh-muddy-model-free/api/action", {
    method: "POST",
    body: { provider: "marvis", action: "save-models", models: [] },
  })
  assert.equal(empty.status, 500)
  assert.match(empty.body.message, /至少选择一个模型/)
  assert.deepEqual((await state.adapter.listModels("marvis")).map((model) => model.id), chosen)
})

test("a request without a Marvis login fails as MISSING_CREDENTIAL", async () => {
  const { ctx, state } = testContext()
  apply(ctx, { providers: { marvis: providerConfig } })
  const stream = state.adapter.stream({
    provider: "marvis",
    model: "deepseek-v4.1-flash-external",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  })
  const iterator = stream[Symbol.asyncIterator]()
  await assert.rejects(iterator.next(), (error) => error.code === "MISSING_CREDENTIAL")
})

test("account failure classification keeps content filters out of failover", () => {
  assert.equal(__testing.isAuthFailure("401 sign_in_expired 登录态过期"), true)
  assert.equal(__testing.isRiskFailure("4100404 risk_blocked 风控拦截"), true)
  assert.equal(__testing.isRiskFailure("429 rate limit"), false)
  assert.equal(__testing.isFailoverFailure("429 rate limit"), true)
  assert.equal(__testing.isFailoverFailure("403 content_filtered 非法请求"), false)
  assert.equal(__testing.isFailoverFailure("4100404 risk_blocked 风控拦截"), false)
  assert.equal(__testing.isFailoverFailure("404 model_unavailable"), false)
})

test("account record payloads never carry undefined values", () => {
  const record = __testing.accountsGrant([{ id: "x", lastError: undefined, nickname: undefined, needsLogin: false }])
  assert.deepEqual(record.payload.accounts, [{ id: "x", needsLogin: false }])
  assert.equal(Object.hasOwn(record.payload.accounts[0], "lastError"), false)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(record.payload)))
})

test("model mapping keeps custom ids and falls back to static capabilities", () => {
  const models = __testing.modelsFromProfile({
    models: [
      { id: "main-auto", contextWindow: 1234, maxTokens: 567, input: ["text", "image"], reasoningEfforts: { low: "low", high: "high" } },
      { id: "my-private-slot", contextWindow: 4096, maxTokens: 1000, input: ["text"], reasoningEfforts: false },
    ],
  })
  assert.equal(models[0].contextWindow, 1234)
  assert.equal(models[0].maxTokens, 567)
  assert.equal(models[0].thinkingLevelMap.off, null)
  assert.equal(models[0].thinkingLevelMap.max, null)
  assert.equal(models[0].defaultReasoningEffort, "high")
  assert.equal(models[1].id, "my-private-slot")
  assert.equal(models[1].reasoning, undefined)
  assert.deepEqual(models[1].input, ["text"])
})

test("marvisView renders an account list rather than a single-account flag", () => {
  const text = __testing.createMarvisUi()
  const view = __testing.marvisView(text, {
    account: {
      accounts: [
        { id: "a", loginType: "1", nickname: "甲", expiresAt: Date.now() + 10_000_000, needsLogin: false },
        { id: "b", loginType: "2", nickname: "乙", expiresAt: 1, needsLogin: true },
      ],
    },
    operation: undefined,
    error: undefined,
  }, [], [])
  assert.equal(view.phase, "connected")
  assert.equal(view.accounts.length, 2)
  assert.equal(view.detail, undefined)
  assert.equal(view.accounts[0].label.zh, "QQ·甲")
  assert.match(view.accounts[0].meta.zh, /有效期至/)
  assert.equal(view.accounts[0].tone, undefined)
  assert.equal(view.accounts[1].meta.zh, "登录已过期，需要重新登录")
  assert.equal(view.accounts[1].tone, "error")
  assert.equal(view.actions.some((action) => action.id === "disconnect-all"), true)
})

test("session routing stays on its account and new sessions rotate", () => {
  const accounts = [{ id: "a" }, { id: "b" }]
  const bindings = new Map()
  let cursor = 0
  const rotate = (list) => {
    const start = cursor++ % list.length
    return [...list.slice(start), ...list.slice(0, start)]
  }
  const first = __testing.chooseSessionOrder(accounts, "session-one", bindings, rotate)
  assert.equal(first.newBinding, "a")
  assert.deepEqual(first.ordered.map((item) => item.id), ["a", "b"])
  bindings.set("session-one", "a")

  const second = __testing.chooseSessionOrder(accounts, "session-one", bindings, rotate)
  assert.equal(second.newBinding, undefined)
  assert.deepEqual(second.ordered.map((item) => item.id), ["a", "b"])

  const nextSession = __testing.chooseSessionOrder(accounts, "session-two", bindings, rotate)
  assert.equal(nextSession.newBinding, "b")
})

test("quota formatting shows remaining, total, percent, reset and group totals", () => {
  const quota = { data: { used: 2_500_000, total: 10_000_000, available: 7_500_000, frozen: 0 } }
  const usage = __testing.quotaUsageText(quota)
  assert.match(usage.zh, /剩余量 7,500,000 \/ 总量 10,000,000 token/)
  assert.match(usage.zh, /剩余 75\.0%/)
  assert.match(usage.zh, /小时后重置/)
  const accounts = [{ id: "a" }, { id: "b" }]
  const summary = __testing.quotaSummaryText(accounts, new Map([["a", quota], ["b", quota]]))
  assert.match(summary.zh, /总剩余：15,000,000 \/ 总量 20,000,000 token/)
  assert.equal(__testing.isQuotaFailure("额度已用尽"), true)
  assert.equal(__testing.isRateLimitFailure("429 too many requests"), true)
})

test("account state labels cover rate limit, quota cap, and expiration", () => {
  const text = __testing.createMarvisUi()
  const now = Date.now()
  const quotas = new Map([["q", { data: { used: 10, total: 10, available: 0, frozen: 0 } }]])
  const view = __testing.marvisView(text, {
    account: {
      accounts: [
        { id: "r", nickname: "r", loginType: "1", expiresAt: now + 60_000, needsLogin: false, rateLimitedUntil: now + 60_000, quotaExhaustedUntil: 0 },
        { id: "q", nickname: "q", loginType: "1", expiresAt: now + 60_000, needsLogin: false, rateLimitedUntil: 0, quotaExhaustedUntil: now + 60_000 },
        { id: "e", nickname: "e", loginType: "1", expiresAt: now - 1, needsLogin: true, rateLimitedUntil: 0, quotaExhaustedUntil: 0 },
        { id: "w", nickname: "w", loginType: "1", expiresAt: now + 60_000, needsLogin: false, riskBlocked: true, rateLimitedUntil: 0, quotaExhaustedUntil: 0 },
      ],
    },
    operation: undefined,
    error: undefined,
  }, [], [], quotas)
  assert.match(view.accounts[0].meta.zh, /请求频繁/)
  assert.match(view.accounts[1].meta.zh, /额度已用尽/)
  assert.match(view.accounts[2].meta.zh, /登录已过期/)
  assert.match(view.accounts[3].meta.zh, /风控拦截/)
  assert.equal(view.accounts[3].tone, "error")
  assert.equal(view.status.zh, "账号被上游风控拦截，等待冷却")
  assert.equal(view.modelConfig, undefined)
  assert.equal(view.phase, "disconnected")
})

test("a risk-blocked account is shown in red and is not offered to the model picker", () => {
  const text = __testing.createMarvisUi()
  const now = Date.now()
  const view = __testing.marvisView(text, {
    account: {
      accounts: [
        { id: "w", nickname: "w", loginType: "1", expiresAt: now + 60_000, needsLogin: false, riskBlocked: true },
      ],
    },
    operation: undefined,
    error: undefined,
  }, [], [])
  assert.equal(view.phase, "disconnected")
  assert.match(view.status.zh, /风控拦截/)
  assert.match(view.accounts[0].meta.zh, /风控拦截/)
  assert.equal(view.accounts[0].tone, "error")
  assert.equal(view.modelConfig, undefined)
})

test("the wallet populates account and group usage in the provider view", async () => {
  const { ctx, state } = testContext()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ data: { total_tokens: "10000000", used_tokens: "2500000", frozen_tokens: "0", avail_tokens: "7500000" } })
    },
  })
  try {
    state.records.set(String(__testing.ACCOUNTS_KEY), {
      kind: "grant",
      payload: {
        version: 1,
        accounts: [
          { id: "acct-one", openid: "openid-one", accessToken: "token-one", refreshToken: "refresh-one", expiresAt: Date.now() + 60_000, guid: "guid-one", loginType: "1", nickname: "one" },
          { id: "acct-two", openid: "openid-two", accessToken: "token-two", refreshToken: "refresh-two", expiresAt: Date.now() + 60_000, guid: "guid-two", loginType: "2", nickname: "two" },
        ],
      },
    })
    apply(ctx, { providers: { marvis: providerConfig } })
    await waitFor(async () => {
      const response = await request(state, "/dsh-muddy-model-free/api/state")
      return Boolean(response.body.providers[0]?.accounts?.[0]?.usage)
    })
    const response = await request(state, "/dsh-muddy-model-free/api/state")
    const provider = response.body.providers[0]
    assert.match(provider.accounts[0].usage.zh, /剩余量 7,500,000 \/ 总量 10,000,000 token/)
    assert.match(provider.usageSummary.zh, /总剩余：15,000,000 \/ 总量 20,000,000 token/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("provider state uses the package scope and per-provider record names", () => {
  assert.equal(String(__testing.ACCOUNTS_KEY), "dsh-muddy-model-free/marvis-accounts")
  assert.equal(String(__testing.MODELS_KEY), "dsh-muddy-model-free/marvis-model-selection")
  assert.equal(String(__testing.SESSION_KEY), "dsh-muddy-model-free/marvis-session-accounts")
})

test("legacy llm-marvis records migrate to the unified provider keys", async () => {
  const { ctx, state } = testContext()
  state.records.set("llm-marvis/accounts", {
    kind: "grant",
    payload: {
      version: 1,
      accounts: [{ id: "acct-old", openid: "old", accessToken: "old-token", needsLogin: true }],
    },
  })
  state.records.set("llm-marvis/model-selection", {
    kind: "grant",
    payload: { version: 1, providers: { marvis: ["main-auto"] } },
  })
  state.records.set("llm-marvis/session-accounts", {
    kind: "grant",
    payload: { version: 1, bindings: { "session-old": "acct-old" } },
  })

  apply(ctx, { providers: { marvis: providerConfig } })
  await waitFor(() =>
    !state.records.has("llm-marvis/accounts")
    && state.records.has(String(__testing.ACCOUNTS_KEY))
    && state.records.has(String(__testing.SESSION_KEY)))

  assert.equal(state.records.get(String(__testing.ACCOUNTS_KEY)).payload.accounts[0].id, "acct-old")
  assert.deepEqual(state.records.get(String(__testing.MODELS_KEY)).payload.providers.marvis, ["main-auto"])
  assert.equal(state.records.get(String(__testing.SESSION_KEY)).payload.bindings["session-old"], "acct-old")
  assert.equal(state.records.has("llm-marvis/model-selection"), false)
})


test("browser candidates cover extra Chromium browsers and accept DSH_LOGIN_BROWSER", () => {
  const mac = browserCandidates({ platform: "darwin", env: { HOME: "/Users/tester" }, lookup: () => "" })
  assert.ok(mac.some((item) => item.name === "Arc" && item.path.endsWith("/Arc.app/Contents/MacOS/Arc")))
  assert.ok(mac.some((item) => item.name === "Chrome Beta"))
  assert.ok(mac.some((item) => item.path.includes("/Users/tester/Applications/Google Chrome.app")))

  const win = browserCandidates({
    platform: "win32",
    env: {
      PROGRAMFILES: "/pf",
      "PROGRAMFILES(X86)": "/pf86",
      LOCALAPPDATA: "/local",
      APPDATA: "/roam",
      DSH_LOGIN_BROWSER: "/custom/edge.exe",
    },
    lookup: () => "",
  })
  assert.equal(win[0].path, "/custom/edge.exe")
  assert.ok(win.some((item) => item.path.endsWith("/Google/Chrome/Application/chrome.exe")))
  assert.ok(win.some((item) => item.path.endsWith("/Microsoft/Edge/Application/msedge.exe")))
})

test("findBrowser does not cache a miss when no browser was found", () => {
  resetBrowserCache()
  const env = { HOME: "/Users/tester" }
  assert.equal(findBrowser({ platform: "darwin", env, exists: () => false, lookup: () => "" }), null)
  const found = findBrowser({ platform: "darwin", env, exists: (path) => path.endsWith("/Arc"), lookup: () => "" })
  assert.equal(found?.name, "Arc")
  resetBrowserCache()
})


test("findBrowsers keeps Chrome and Edge ahead of less predictable Chromium builds", () => {
  const exists = (path) => path.endsWith("/Google/Chrome/Application/chrome.exe")
    || path.endsWith("/Microsoft/Edge/Application/msedge.exe")
    || path.endsWith("/360ChromeX/Chrome/Application/360ChromeX.exe")
  const found = findBrowsers({
    platform: "win32",
    env: { PROGRAMFILES: "/pf", "PROGRAMFILES(X86)": "/pf86", LOCALAPPDATA: "/local", APPDATA: "/roam" },
    exists,
    lookup: () => "",
  })
  assert.equal(found[0].name, "Chrome")
  assert.ok(found.findIndex((item) => item.name === "Edge") < found.findIndex((item) => item.name === "360极速浏览器X"))
})

test("WorkBuddy provider group is registered from its own account record", async () => {
  const { ctx, state } = testContext()
  state.records.set("dsh-muddy-model-free/workbuddy-accounts", {
    kind: "grant",
    payload: {
      version: 1,
      accounts: [{
        id: "workbuddy",
        type: "oauth",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 86_400_000,
        accountId: "Muddy",
        uid: "test-uid",
      }],
    },
  })
  state.records.set("dsh-muddy-model-free/workbuddy-ai-accounts", {
    kind: "grant",
    payload: {
      version: 1,
      accounts: [{
        id: "workbuddy-ai",
        type: "oauth",
        access: "test-access-ai",
        refresh: "test-refresh-ai",
        expires: Date.now() + 86_400_000,
        accountId: "lumuddy",
        uid: "test-uid-ai",
      }],
    },
  })
  apply(ctx, { providers: { marvis: providerConfig } })
  await waitFor(() => state.adapters.has("workbuddy"))
  await waitFor(() => state.adapters.has("workbuddy-ai"))

  const response = await request(state, "/dsh-muddy-model-free/api/state")
  const provider = response.body.providers.find((entry) => entry.id === "workbuddy")
  assert.ok(provider)
  assert.equal(provider.phase, "connected")
  assert.equal(provider.accounts.length, 1)
  assert.equal(provider.accounts[0].label.zh, "Muddy")
  assert.ok(provider.modelConfig.options.length > 0)
  assert.equal(provider.modelConfig.selectAll.zh, "全选")
  assert.equal(provider.modelConfig.selectNone.zh, "全不选")
  assert.ok(provider.actions.some((action) => action.id === "login-browser"))
  assert.ok(provider.actions.some((action) => action.id === "login-desktop"))
  assert.ok(provider.accounts[0].actions.some((action) => action.id === "remove"))
  assert.equal(provider.checkin.enabled, true)
  assert.equal(provider.checkin.time, "09:00")

  const saved = await request(state, "/dsh-muddy-model-free/api/action", {
    method: "POST",
    body: { provider: "workbuddy", action: "save-checkin", checkinEnabled: false, checkinTime: "08:30" },
  })
  assert.equal(saved.status, 200)
  const afterCheckin = await request(state, "/dsh-muddy-model-free/api/state")
  const wbAfter = afterCheckin.body.providers.find((entry) => entry.id === "workbuddy")
  assert.equal(wbAfter.checkin.enabled, false)
  assert.equal(wbAfter.checkin.time, "08:30")

  const models = await state.adapters.get("workbuddy").listModels("workbuddy")
  assert.ok(models.length > 0)
  assert.ok(models.some((model) => model.id === "deepseek-v4.1-flash"))

  const ai = response.body.providers.find((entry) => entry.id === "workbuddy-ai")
  assert.ok(ai)
  assert.equal(ai.phase, "connected")
  assert.equal(ai.accounts.length, 1)
  assert.equal(ai.accounts[0].label.zh, "lumuddy")
})
