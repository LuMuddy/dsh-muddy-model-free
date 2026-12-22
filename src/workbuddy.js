// WorkBuddy / WorkBuddy AI —— magpie 的两个 WorkBuddy 渠道，DSH「免费模型」的两个分组。
//
// 账号和请求处理都复用 magpie 已安装的 @magpie-community/opencode-workbuddy-auth：
//   · 账号：从 ~/.config/magpie/plugin-auth.json 的 workbuddy[#N] / workbuddy-ai[#...] 读取，
//     写进本插件自己的 credentials record（<provider>-accounts）；
//   · 请求：用它的 auth.loader(getAuth).fetch 给请求加 WorkBuddy 的头和签名；
//   · 模型：用 magpie 的 WorkBuddy provider 模型列表（没有时退回它的静态模型表）；
//   · 续期：它调用 client.auth.set 时写回 <provider>-accounts。
//
// 这里只做 DSH 接入，不重新实现 WorkBuddy 的协议。

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

import { credentialKey } from "@deepseek-ai/dsh-credentials"
import { LlmError, resolveRetryPolicy } from "@deepseek-ai/dsh-llm"
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai"
import { createProvider } from "@earendil-works/pi-ai"
import * as openAICompletionsApi from "@earendil-works/pi-ai/api/openai-completions"
import { findBrowser } from "./marvis/browser.mjs"

// 不要写死 ../node_modules/...：通过 npm 安装后包在
// <profile>/node_modules/dsh-muddy-model-free，依赖会被提升到
// <profile>/node_modules/@magpie-community/opencode-workbuddy-auth，
// 而不是插件目录里面。用 Node 的解析拿到包根再进 opencode.mjs。
const workbuddyAuthEntry = createRequire(import.meta.url).resolve("@magpie-community/opencode-workbuddy-auth")
const {
  WorkBuddyAIAuthPlugin,
  WorkBuddyAuthPlugin,
} = await import(pathToFileURL(join(dirname(workbuddyAuthEntry), "opencode.mjs")).href)

import { PROVIDER_STORAGE_SCOPE, providerStoreKeys } from "./hub.js"

export const WORKBUDDY_PROVIDER = "workbuddy"

const WORKBUDDY_SITES = [
  {
    id: "workbuddy",
    name: "WorkBuddy",
    baseUrl: "https://copilot.tencent.com/v2",
    accountPattern: /^workbuddy(?:#\d+)?$/,
    plugin: WorkBuddyAuthPlugin,
  },
  {
    id: "workbuddy-ai",
    name: "WorkBuddy AI",
    baseUrl: "https://www.workbuddy.ai/v2",
    accountPattern: /^workbuddy-ai(?:#.+)?$/,
    plugin: WorkBuddyAIAuthPlugin,
  },
]

const DEFAULT_CONTEXT_WINDOW = 200_000
const DEFAULT_MAX_TOKENS = 32_000
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const DEFAULT_COMPAT = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
})

function copyText(zh, en) {
  return { zh, en }
}

function asAccounts(record) {
  const payload = record?.kind === "grant" && record.payload && typeof record.payload === "object"
    ? record.payload
    : undefined
  return Array.isArray(payload?.accounts) ? payload.accounts : []
}

function accountsGrant(accounts) {
  return { kind: "grant", payload: JSON.parse(JSON.stringify({ version: 1, accounts })) }
}

function magpieConfigDir() {
  return join(String(process.env.XDG_CONFIG_HOME || join(homedir(), ".config")), "magpie")
}

function accountsFromMagpie(site) {
  const file = join(magpieConfigDir(), "plugin-auth.json")
  if (!existsSync(file)) return []
  let data
  try {
    data = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return []
  }
  return Object.entries(data ?? {})
    .filter(([key]) => site.accountPattern.test(key))
    .map(([key, auth]) => (auth && typeof auth === "object" ? { ...auth, id: key } : undefined))
    .filter(Boolean)
}

function dateLabel(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function thinkingEfforts(variants) {
  if (!variants || typeof variants !== "object") return undefined
  const map = {}
  for (const [level, value] of Object.entries(variants)) {
    const name = level === "none" ? "off" : level
    map[name] = typeof value?.reasoningEffort === "string" ? value.reasoningEffort : level
  }
  return Object.keys(map).length > 0 ? map : undefined
}

function modelsFromWorkbuddyConfig(configModels, site) {
  const models = []
  for (const [id, entry] of Object.entries(configModels ?? {})) {
    if (!entry || typeof entry !== "object") continue
    // Speech models are not chat models for the picker.
    if (Array.isArray(entry.modalities?.output) && !entry.modalities.output.includes("text")) continue
    const thinking = thinkingEfforts(entry.variants)
    const preferred = ["high", "medium", "low", "max", "xhigh", "minimal", "off"].find((level) => typeof thinking?.[level] === "string")
    models.push({
      id,
      name: entry.name ?? id,
      api: "openai-completions",
      provider: site.id,
      baseUrl: site.baseUrl,
      input: Array.isArray(entry.modalities?.input) ? [...entry.modalities.input] : ["text"],
      cost: { ...NO_COST },
      contextWindow: Number(entry.limit?.context) > 0 ? Number(entry.limit.context) : DEFAULT_CONTEXT_WINDOW,
      maxTokens: Number(entry.limit?.output) > 0 ? Number(entry.limit.output) : DEFAULT_MAX_TOKENS,
      ...(thinking ? { reasoning: true, thinkingLevelMap: thinking } : {}),
      ...(thinking && preferred ? { defaultReasoningEffort: preferred } : {}),
      compat: { ...DEFAULT_COMPAT },
    })
  }
  return models
}

function magpieProviderModels(site) {
  try {
    const data = JSON.parse(readFileSync(join(magpieConfigDir(), "plugin-providers.json"), "utf8"))
    const entry = Array.isArray(data) ? data.find((item) => item?.id === site.id) : undefined
    return Array.isArray(entry?.models) ? entry.models : []
  } catch {
    return []
  }
}

function modelsFromMagpieSnapshot(list, site) {
  return list
    .filter((entry) => entry && typeof entry === "object" && Array.isArray(entry.outputs) && entry.outputs.includes("text"))
    .map((entry) => {
      const variants = Array.isArray(entry.variants) ? entry.variants : []
      const thinking = variants.length
        ? Object.fromEntries(variants.map((level) => [level === "none" ? "off" : level, level]))
        : undefined
      const effortLevels = variants.map((level) => level === "none" ? "off" : level)
      return {
        id: entry.id,
        name: entry.name ?? entry.id,
        api: "openai-completions",
        provider: site.id,
        baseUrl: site.baseUrl,
        input: Array.isArray(entry.inputs) ? [...entry.inputs] : ["text"],
        cost: { ...NO_COST },
        contextWindow: Number(entry.context) > 0 ? Number(entry.context) : DEFAULT_CONTEXT_WINDOW,
        maxTokens: Number(entry.output) > 0 ? Number(entry.output) : DEFAULT_MAX_TOKENS,
        ...(thinking ? { reasoning: true, thinkingLevelMap: thinking } : {}),
        ...(thinking ? { defaultReasoningEffort: ["high", "medium", "low", "max", "xhigh", "minimal"].find((level) => effortLevels.includes(level)) ?? effortLevels[0] } : {}),
        compat: { ...DEFAULT_COMPAT },
      }
    })
}

function workbuddyOption() {
  return undefined
}

async function workbuddyHooks(site, client) {
  return site.plugin({ client, magpie: { option: workbuddyOption } })
}

function openExternalUrl(url) {
  // 先走 Marvis 登录同一套 Chromium 探测（Windows 的注册表 App Paths：
  // Chrome / 国产 Chromium / Edge）。不能只用 `cmd /c start`：URL 里的 `&`
  // 会被 cmd 当成命令分隔符，浏览器打不开。
  const browser = findBrowser()
  if (browser?.path) {
    try {
      const child = spawn(browser.path, ["--new-window", url], { detached: true, stdio: "ignore" })
      child.on("error", () => {})
      child.unref()
      return true
    } catch {}
  }
  const [command, args] = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]]
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

async function registerWorkbuddySite(ctx, hub, site) {
  const STORE = providerStoreKeys(site.id)
  const ACCOUNT_KEY = STORE.accounts
  const SELECTION_KEY = STORE.modelSelection
  const CHECKIN_KEY = credentialKey(PROVIDER_STORAGE_SCOPE, `${site.id}-checkin`)
  const CHECKIN_CONFIG_KEY = credentialKey(PROVIDER_STORAGE_SCOPE, `${site.id}-checkin-config`)
  const USAGE_TTL_MS = 60_000
  const usageCache = new Map()
  const usageInflight = new Set()
  let checkinState = { at: 0, results: {} }
  let checkinConfig = { enabled: true, time: "09:00" }
  let loginState = { pending: false, message: "" }
  let checkinTimer

  const load = async () => asAccounts(await ctx.credentials.readRecord(ACCOUNT_KEY))

  async function importFromMagpie() {
    const existing = await load()
    if (existing.length > 0) return existing
    const imported = accountsFromMagpie(site)
    if (imported.length === 0) return []
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, async () => accountsGrant(imported))
    return imported
  }

  let accounts = await importFromMagpie()

  try {
    const savedCheckin = await ctx.credentials.readRecord(CHECKIN_KEY)
    const payload = savedCheckin?.kind === "grant" ? savedCheckin.payload : undefined
    if (payload && typeof payload === "object") checkinState = payload
  } catch {}

  try {
    const savedConfig = await ctx.credentials.readRecord(CHECKIN_CONFIG_KEY)
    const payload = savedConfig?.kind === "grant" ? savedConfig.payload : undefined
    if (payload && typeof payload === "object") {
      const time = normalizeCheckinTime(payload.time)
      checkinConfig = {
        enabled: payload.enabled !== false,
        time: time ?? "09:00",
      }
    }
  } catch {}

  async function readAccount(id) {
    return accounts.find((account) => account.id === id)
  }

  async function writeAccount(id, patch) {
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, async (current) => {
      const list = asAccounts(current).map((account) => ({ ...account }))
      const index = list.findIndex((account) => account.id === id)
      if (index < 0) return undefined
      list[index] = { ...list[index], ...patch, id }
      accounts = list
      return accountsGrant(list)
    })
  }

  function clientFor(id) {
    return {
      auth: {
        async lock(_path, callback) {
          return callback(await readAccount(id))
        },
        async set({ body }) {
          await writeAccount(id, body)
        },
      },
      app: { async log() {} },
    }
  }

  function normalizeCheckinTime(value) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim())
    if (!match) return undefined
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return undefined
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`
  }

  function mainUsageWindow(data) {
    const windows = Array.isArray(data?.windows) ? data.windows : []
    return windows.find((w) => w?.name === "Total credits")
      ?? windows.find((w) => w?.name === "Credits")
      ?? windows.find((w) => Number(w?.limit) > 0)
      ?? windows[0]
  }

  function usageTextOf(entry) {
    if (entry === undefined) return undefined
    const data = entry.data
    if (data?.error) return copyText(`用量读取失败：${data.error}`, `Could not read usage: ${data.error}`)
    const main = mainUsageWindow(data)
    // 刷新时 usageCache 会保留上一轮 data 并标 loading：有旧数据就先显示旧数据，
    // 等新数据回来再替换，不要把「正在读取用量…」盖在旧数据上。
    if (!main) {
      if (entry.error) return copyText(`用量读取失败：${entry.error}`, `Could not read usage: ${entry.error}`)
      return undefined
    }
    const usedPercent = Number.isFinite(Number(main.used)) ? Number(main.used) : 0
    const left = Math.max(0, 100 - usedPercent).toFixed(1)
    const amount = Number(main.amount ?? 0)
    const limit = Number(main.limit ?? 0)
    const remaining = Math.max(0, limit - amount).toLocaleString("en-US")
    const reset = main.resetsAt ? dateLabel(Date.parse(main.resetsAt)) : ""
    const tokenWindow = (data?.windows ?? []).find((w) => /token/i.test(String(w?.name ?? "")))
    const token = tokenWindow && Number.isFinite(Number(tokenWindow.used))
      ? ` · ${tokenWindow.name} ${Number(tokenWindow.used)}%`
      : ""
    return copyText(
      `${data?.plan ? `${data.plan} · ` : ""}剩余量 ${remaining} / ${limit.toLocaleString("en-US")} ${main.unit ?? "credits"} · 剩余 ${left}%${reset ? ` · ${reset} 重置` : ""}${token}`,
      `${data?.plan ? `${data.plan} · ` : ""}remaining ${remaining} / ${limit.toLocaleString("en-US")} ${main.unit ?? "credits"} · ${left}% left${reset ? ` · resets ${reset}` : ""}${token}`,
    )
  }

  function usageSummaryOf() {
    let usedAmount = 0
    let limit = 0
    for (const account of accounts) {
      const main = mainUsageWindow(usageCache.get(account.id)?.data)
      if (!main) continue
      usedAmount += Number(main.amount ?? 0)
      limit += Number(main.limit ?? 0)
    }
    if (!(limit > 0)) return undefined
    const fmt = (n) => Number(n).toLocaleString("en-US")
    const remaining = Math.max(0, limit - usedAmount)
    return {
      text: copyText(`总剩余：${fmt(remaining)} / 总量 ${fmt(limit)} credits`, `Total remaining: ${fmt(remaining)} / ${fmt(limit)} credits`),
      percent: Math.round(Math.max(0, Math.min(100, (remaining / limit) * 100)) * 10) / 10,
    }
  }

  function ensureUsage() {
    if (process.env.DSH_MUDDY_DISABLE_USAGE === "1") return Promise.resolve([])
    const jobs = []
    for (const account of accounts) {
      const hit = usageCache.get(account.id)
      if (hit && Number.isFinite(hit.at) && Date.now() - hit.at < USAGE_TTL_MS) continue
      if (usageInflight.has(account.id)) continue
      usageInflight.add(account.id)
      usageCache.set(account.id, { ...(hit ?? {}), loading: true })
      jobs.push((async () => {
        try {
          const hooks = await workbuddyHooks(site, clientFor(account.id))
          const data = await hooks.auth.usage(async () => await readAccount(account.id))
          usageCache.set(account.id, { data, at: Date.now(), loading: false })
        } catch (error) {
          usageCache.set(account.id, {
            ...(hit ?? {}),
            error: String(error?.message ?? error).slice(0, 240),
            at: Date.now(),
            loading: false,
          })
        } finally {
          usageInflight.delete(account.id)
        }
      })())
    }
    return Promise.allSettled(jobs)
  }

  function checkinOutcomeText(result) {
    const credit = Number(result?.credit)
    const creditText = Number.isFinite(credit) && credit > 0 ? `（+${credit}）` : ""
    switch (result?.outcome) {
      case "claimed": return copyText(`签到成功${creditText}`, `Checked in${creditText}`)
      case "done": return copyText(`今日已签到${creditText}`, `Already checked in today${creditText}`)
      case "ineligible": return copyText(`不可签到：${result?.message ?? ""}`, `Not eligible: ${result?.message ?? ""}`)
      case "inactive": return copyText("签到未启用", "Check-in is inactive")
      case "failed": return copyText(`签到失败：${result?.message ?? ""}`, `Check-in failed: ${result?.message ?? ""}`)
      default: return copyText(String(result?.outcome ?? "签到完成"), String(result?.outcome ?? "checked in"))
    }
  }

  function checkinSummaryText() {
    const rows = Object.entries(checkinState?.results ?? {})
    const runAt = Number(checkinState?.at ?? 0)
    const prefix = checkinConfig.enabled
      ? `每天 ${checkinConfig.time} 自动签到`
      : `自动签到已关闭（时间 ${checkinConfig.time}）`
    if (!runAt || rows.length === 0) return copyText(prefix, `Daily check-in at ${checkinConfig.time}`)
    const details = rows.map(([id, result]) => {
      const account = accounts.find((item) => item.id === id)
      const label = account?.accountId || account?.uid || id
      return `${label} ${checkinOutcomeText(result).zh}`
    }).join("；")
    return copyText(
      `${prefix} · 上次 ${dateLabel(runAt)}：${details}`,
      `Daily check-in at ${checkinConfig.time} · last ${dateLabel(runAt)}: ${details}`,
    )
  }

  function checkinLogRows() {
    return Object.entries(checkinState?.results ?? {}).map(([id, result]) => {
      const account = accounts.find((item) => item.id === id)
      return {
        key: id,
        label: copyText(account?.accountId || account?.uid || id, account?.accountId || account?.uid || id),
        text: checkinOutcomeText(result),
        time: dateLabel(Number(result?.at ?? checkinState?.at ?? 0)),
      }
    })
  }

  async function runCheckin() {
    const results = { ...(checkinState?.results ?? {}) }
    for (const account of accounts) {
      try {
        const hooks = await workbuddyHooks(site, clientFor(account.id))
        const result = await hooks.auth.checkin(async () => await readAccount(account.id))
        results[account.id] = { ...(result ?? {}), at: Date.now() }
      } catch (error) {
        results[account.id] = { outcome: "failed", message: String(error?.message ?? error), at: Date.now() }
      }
    }
    checkinState = { at: Date.now(), results }
    try {
      await ctx.credentials.modifyRecord(CHECKIN_KEY, async () => ({
        kind: "grant",
        payload: JSON.parse(JSON.stringify(checkinState)),
      }))
    } catch {}
    return checkinState
  }

  function checkinDelayMs(now = new Date()) {
    const [hours, minutes] = checkinConfig.time.split(":").map(Number)
    const next = new Date(now)
    next.setHours(hours, minutes, 0, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    return next.getTime() - now.getTime()
  }

  function armCheckinTimer() {
    if (checkinTimer) clearTimeout(checkinTimer)
    checkinTimer = undefined
    if (!checkinConfig.enabled || accounts.length === 0) return
    checkinTimer = setTimeout(async () => {
      try {
        await runCheckin()
      } catch {}
      armCheckinTimer()
    }, Math.max(1000, Math.min(checkinDelayMs(), 2_147_000_000)))
    checkinTimer.unref?.()
  }

  // WorkBuddy's own plugin config() gives its static model table. This is a
  // pure function over the installed package; no network.
  const configHooks = await workbuddyHooks(site, undefined)
  const emptyConfig = {}
  configHooks.config(emptyConfig)
  const modelEntries = emptyConfig.provider?.[site.id]?.models ?? {}
  const snapshotDescriptors = modelsFromMagpieSnapshot(magpieProviderModels(site), site)
  const descriptors = snapshotDescriptors.length > 0
    ? snapshotDescriptors
    : modelsFromWorkbuddyConfig(modelEntries, site)
  const descriptorById = new Map(descriptors.map((model) => [model.id, model]))

  const workbuddyProtocol = {
    stream: (model, context, options) => wrapWorkbuddy(openAICompletionsApi, model, context, options, false),
    streamSimple: (model, context, options) => wrapWorkbuddy(openAICompletionsApi, model, context, options, true),
  }

  const piProvider = createProvider({
    id: site.id,
    name: site.name,
    baseUrl: site.baseUrl,
    auth: {
      apiKey: {
        name: site.name,
        resolve: async ({ credential }) => credential?.key
          ? { auth: { apiKey: credential.key }, source: "DSH credential" }
          : undefined,
      },
    },
    models: descriptors,
    api: workbuddyProtocol,
  })

  const profile = {
    provider: site.id,
    displayName: site.name,
    modelErrors: new Map(),
    retryPolicy: resolveRetryPolicy(undefined, `${site.id}: provider ${site.id} retryPolicy`),
    configuredMaxTokens: new Map(),
    streamIdleTimeoutMs: 300_000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    requestImageBudgetCount: 20,
    requestImagePixelBudget: 2048 * 2048,
    piProvider,
  }
  const profileMap = new Map([[site.id, profile]])

  let nextIndex = 0
  const sessionAccount = new Map()
  const accountCooldown = new Map()

  function accountHasAuth(account) {
    return Boolean(account.access || account.key || account.source === "desktop")
  }

  function candidateAccounts(options) {
    const now = Date.now()
    const all = accounts.filter((account) =>
      accountHasAuth(account)
      && !account.needsLogin
      && Number(account.rateLimitedUntil ?? 0) <= now
      && Number(account.quotaExhaustedUntil ?? 0) <= now
      && (accountCooldown.get(account.id) ?? 0) <= now)
    if (all.length === 0) return []
    const sid = options?.sessionId === undefined || options?.sessionId === null ? "" : String(options.sessionId)
    if (sid && sessionAccount.has(sid)) {
      const bound = all.find((account) => account.id === sessionAccount.get(sid))
      if (bound) return [bound, ...all.filter((account) => account.id !== bound.id)]
    }
    const start = nextIndex % all.length
    nextIndex += 1
    const ordered = [...all.slice(start), ...all.slice(0, start)]
    if (sid) sessionAccount.set(sid, ordered[0].id)
    return ordered
  }

  function failureMessageOf(error) {
    return String(error?.errorMessage ?? error?.message ?? error ?? "")
  }

  function isFailoverFailure(message) {
    return classifyWorkbuddyFailure(message) !== "invalid"
  }

  function classifyWorkbuddyFailure(message) {
    if (/11133|invalid_parameter|invalid_request|content_filtered|非法请求|model_unavailable|4130001|context_length|maximum context|invalid_image|unsupported/i.test(message)) return "invalid"
    if (/\b401\b|unauthorized|登录.*(?:过期|失效)|未登录|sign.?in.*(?:expired|required)|invalid.?token|token.*(?:expired|invalid)/i.test(message)) return "auth"
    if (/\b429\b|rate.?limit|too many requests|frequency limit|频率限制|请求频繁|使用量.*(?:超出|上限)|throttl/i.test(message)) return "rate"
    if (/quota|额度|balance|credit.*(?:exhaust|不足)|exhausted|14018|insufficient/i.test(message)) return "quota"
    if (/\b5\d\d\b|timeout|timed out|ECONN|ENOTFOUND|fetch failed|network|connection|terminated|socket/i.test(message)) return "server"
    return "unknown"
  }

  function resetAtOf(message) {
    const match = /"resetAt"\s*:\s*(\d+)/.exec(message)
    if (!match) return undefined
    let value = Number(match[1])
    if (value < 1e12) value *= 1000
    return value > Date.now() ? value : undefined
  }

  function nextMidnight() {
    const d = new Date()
    d.setHours(24, 0, 0, 0)
    return d.getTime()
  }

  async function startLogin(kind) {
    if (loginState.pending) return
    const hooks = await workbuddyHooks(site, undefined)
    const methods = hooks.auth?.methods ?? []
    const method = kind === "desktop"
      ? methods.find((item) => /desktop/i.test(String(item.label ?? "")))
      : methods.find((item) => /browser/i.test(String(item.label ?? "")))
    if (!method) throw new Error(`${site.name} 没有可用的登录方式`)
    const flow = await method.authorize()
    const opened = flow?.url ? openExternalUrl(flow.url) : false
    loginState = {
      pending: true,
      message: `${kind === "desktop"
        ? `请使用 ${site.name} 桌面版完成登录，完成后会自动继续。`
        : `请在浏览器中完成 ${site.name} 登录，完成后会自动继续。`}${opened ? "" : `\n请手动在浏览器打开：${flow?.url ?? ""}`}`,
    }
    void (async () => {
      try {
        const result = await flow.callback(undefined, {})
        if (result?.type !== "success") {
          loginState = { pending: false, message: `登录失败：${result?.error ?? result?.message ?? "未知错误"}` }
          return
        }
        const existing = await load()
        const company = result.enterpriseId ?? ""
        const index = existing.findIndex((account) =>
          (account.uid ?? "") === (result.uid ?? "") && (account.enterpriseId ?? "") === company)
        const id = index >= 0 ? existing[index].id : `${site.id}#${Date.now().toString(36)}`
        const { type: _type, ...auth } = result
        const saved = {
          ...(index >= 0 ? existing[index] : {}),
          ...auth,
          id,
          type: "oauth",
          needsLogin: false,
          rateLimitedUntil: 0,
          quotaExhaustedUntil: 0,
          lastError: undefined,
        }
        await ctx.credentials.modifyRecord(ACCOUNT_KEY, async (current) => {
          const list = asAccounts(current).map((account) => ({ ...account }))
          if (index >= 0) list[index] = saved
          else list.push(saved)
          accounts = list
          return accountsGrant(list)
        })
        loginState = { pending: false, message: `登录成功：${result.accountId ?? result.uid ?? ""}` }
      } catch (error) {
        loginState = { pending: false, message: `登录失败：${error?.message ?? error}` }
      }
    })()
  }

  async function noteAccountFailure(account, message) {
    const kind = classifyWorkbuddyFailure(message)
    if (kind === "invalid") return kind
    const now = Date.now()
    if (kind === "rate") {
      await writeAccount(account.id, {
        rateLimitedUntil: resetAtOf(message) ?? now + 60_000,
        lastError: String(message).slice(0, 800),
      }).catch(() => {})
    } else if (kind === "quota") {
      await writeAccount(account.id, {
        quotaExhaustedUntil: resetAtOf(message) ?? nextMidnight(),
        lastError: String(message).slice(0, 800),
      }).catch(() => {})
    } else if (kind === "auth") {
      await writeAccount(account.id, { needsLogin: true, lastError: String(message).slice(0, 800) }).catch(() => {})
    } else {
      accountCooldown.set(account.id, now + 60_000)
    }
    return kind
  }

  async function loaderFor(account) {
    const hooks = await workbuddyHooks(site, clientFor(account.id))
    return hooks.auth.loader(async () => await readAccount(account.id))
  }

  function wrapWorkbuddy(base, model, context, options, simple) {
    return (async function* () {
      const ordered = candidateAccounts(options)
      if (ordered.length === 0) throw new LlmError(
        `没有可用的 ${site.name} 账号（可能在频率限制/冷却中）。请稍后再试。`,
        "MISSING_CREDENTIAL",
      )
      const sid = options?.sessionId === undefined || options?.sessionId === null ? "" : String(options.sessionId)
      for (let index = 0; index < ordered.length; index += 1) {
        const account = ordered[index]
        if (sid && index > 0) sessionAccount.set(sid, account.id)
        let committed = false
        let retry = false
        try {
          const loader = await loaderFor(account)
          const events = simple
            ? base.streamSimple(model, context, { ...options, fetch: loader.fetch })
            : base.stream(model, context, { ...options, fetch: loader.fetch })
          for await (const event of events) {
            if (event?.type === "start") continue
            if (event?.type === "error") {
              const message = failureMessageOf(event.error ?? event)
              await noteAccountFailure(account, message).catch(() => {})
              if (!committed && isFailoverFailure(message) && index < ordered.length - 1) {
                retry = true
                break
              }
              yield event
              return
            }
            committed = true
            yield event
          }
          if (retry) continue
          return
        } catch (error) {
          const message = failureMessageOf(error)
          if (!committed) await noteAccountFailure(account, message).catch(() => {})
          if (!committed && isFailoverFailure(message) && index < ordered.length - 1) continue
          throw error
        }
      }
      throw new LlmError(`${site.name} 没有可用的账号来完成这次请求。`, "RATE_LIMIT")
    })()
  }

  const adapter = new PiAiAdapter({
    profiles: () => profileMap,
    resolveApiKey: async (provider) => {
      if (provider !== site.id) return undefined
      if (!accounts.some(accountHasAuth)) {
        throw new LlmError(`还没有从 magpie 导入 ${site.name} 账号。请先在 magpie 里登录 ${site.name}。`, "MISSING_CREDENTIAL")
      }
      return "placeholder"
    },
    auth: {},
    resolveAttachments: () => ctx.get("attachments"),
  })

  const baseListModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (provider) => {
    if (provider !== site.id) return baseListModels(provider)
    const records = await load()
    if (!records.some(accountHasAuth)) return []
    const selected = await selectedModeIds()
    return descriptors.filter((model) => selected.has(model.id)).map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: [...model.input],
    }))
  }

  const resolveModel = adapter.resolveModel.bind(adapter)
  adapter.resolveModel = async (provider, model, signal) => {
    const resolved = await resolveModel(provider, model, signal)
    if (provider !== site.id || !resolved.reasoning) return resolved
    const descriptor = descriptorById.get(model)
    const effort = descriptor?.defaultReasoningEffort
    if (!effort || !resolved.reasoning.efforts.some((entry) => entry.id === effort)) return resolved
    return { ...resolved, reasoning: { ...resolved.reasoning, defaultEffort: effort } }
  }

  ctx.llm.registerAdapter([site.id], adapter)
  ctx.llm.registerConfigurableProviders([{
    provider: site.id,
    displayName: site.name,
    settingsNs: ctx.fiber?.entry?.options?.id ?? "dsh-muddy-model-free",
    settingsPath: ["providers", site.id],
    declared: true,
    defaultBaseURL: site.baseUrl,
  }])

  async function selectedModeIds() {
    try {
      const record = await ctx.credentials.readRecord(SELECTION_KEY)
      const payload = record?.kind === "grant" ? record.payload : undefined
      const chosen = payload?.providers?.[site.id]
      if (Array.isArray(chosen)) return new Set(chosen)
    } catch {}
    return new Set(descriptors.map((model) => model.id))
  }

  function modelConfigView(selected) {
    return {
      saveAction: "save-models",
      title: copyText("模型配置", "Model configuration"),
      summary: copyText(`已选 ${selected.size} / ${descriptors.length}`, `${selected.size} of ${descriptors.length} selected`),
      description: copyText("默认全选。取消勾选并保存后，设置 → 模型里的选择器和对话只会显示选中的模型。", "All are selected by default. After you save a subset, the Models picker and conversations only show the selected models."),
      selectAll: copyText("全选", "Select all"),
      selectNone: copyText("全不选", "Select none"),
      save: copyText("保存", "Save"),
      cancel: copyText("取消", "Cancel"),
      empty: copyText("至少选择一个模型。", "Select at least one model."),
      options: descriptors.map((model) => ({
        id: model.id,
        name: model.name,
        meta: copyText(`${Math.round(model.contextWindow / 1000)}K 上下文`, `${Math.round(model.contextWindow / 1000)}K context`),
      })),
      selected: [...selected],
    }
  }

  function view(selected) {
    const now = Date.now()
    const accountViews = accounts.map((account) => {
      const usageEntry = usageCache.get(account.id)
      const usageText = usageTextOf(usageEntry)
      const usedPercent = Number(mainUsageWindow(usageEntry?.data)?.used)
      const remainingPercent = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, 100 - usedPercent)) : undefined
      let meta
      let tone
      if (account.needsLogin) {
        meta = copyText("登录已过期，需要重新登录", "sign-in expired; sign in again")
        tone = "error"
      } else if (Number(account.rateLimitedUntil ?? 0) > now) {
        meta = copyText(`请求频繁 · 冷却至 ${dateLabel(account.rateLimitedUntil)}`, `rate limited · cools down ${dateLabel(account.rateLimitedUntil)}`)
        tone = "error"
      } else if (Number(account.quotaExhaustedUntil ?? 0) > now) {
        meta = copyText(`额度已用尽 · ${dateLabel(account.quotaExhaustedUntil)} 重置`, `quota exhausted · resets ${dateLabel(account.quotaExhaustedUntil)}`)
        tone = "error"
      } else if (account.expires) {
        meta = copyText(`有效期至 ${dateLabel(account.expires)}`, `valid until ${dateLabel(account.expires)}`)
      } else {
        meta = copyText("正常", "Active")
      }
      const accountName = account.accountId || account.uid || account.id
      return {
        key: account.id,
        label: copyText(accountName, accountName),
        meta,
        ...(tone === undefined ? {} : { tone }),
        ...(usageText === undefined ? {} : { usage: usageText }),
        ...(remainingPercent === undefined ? {} : { usagePercent: remainingPercent }),
        actions: [{
          id: "remove",
          label: copyText("删除", "Remove"),
          confirm: {
            title: copyText(`删除账号 ${accountName}？`, `Remove account ${accountName}?`),
            body: copyText(
              "删除后，这个账号的登录令牌会从本机 DSH 凭据库中删除，模型请求不再使用它。",
              "The saved login grant for this account will be deleted from the local DSH credential store and requests will stop using it.",
            ),
            label: copyText("删除", "Remove"),
          },
        }],
      }
    })
    const usageSummary = usageSummaryOf()
    const connected = accountViews.length > 0
    const available = accounts.filter((account) =>
      accountHasAuth(account)
      && !account.needsLogin
      && Number(account.rateLimitedUntil ?? 0) <= now
      && Number(account.quotaExhaustedUntil ?? 0) <= now
      && (accountCooldown.get(account.id) ?? 0) <= now).length
    const anyRate = accounts.some((account) => Number(account.rateLimitedUntil ?? 0) > now)
    const anyQuota = accounts.some((account) => Number(account.quotaExhaustedUntil ?? 0) > now)
    const anyLogin = accounts.some((account) => account.needsLogin)
    return {
      phase: connected ? "connected" : "disconnected",
      status: connected
        ? available > 0
          ? copyText(`已登录 ${accountViews.length} 个账号`, `${accountViews.length} accounts`)
          : anyRate
            ? copyText("账号请求频繁，等待冷却", "Accounts rate limited; waiting for cooldown")
            : anyQuota
              ? copyText("账号额度已用尽，等待重置", "Account quota exhausted; waiting for reset")
              : anyLogin
                ? copyText("账号登录已过期，需要重新登录", "Accounts signed out; sign in again")
                : copyText("暂时没有可用账号", "No account is currently available")
        : copyText("未连接", "Not connected"),
      badge: connected ? copyText("已连接", "Connected") : copyText("未连接", "Not connected"),
      accounts: accountViews,
      actions: [
        { id: "login-browser", label: copyText("浏览器登录", "Sign in in browser") },
        { id: "login-desktop", label: copyText("使用桌面版登录", "Use desktop sign-in") },
      ],
      ...(loginState.message === "" ? {} : { detail: loginState.message }),
      ...(usageSummary === undefined ? {} : { usageSummary: usageSummary.text, usageSummaryPercent: usageSummary.percent }),
      ...(connected ? { modelConfig: modelConfigView(selected) } : {}),
      ...(connected ? {
        checkin: {
          enabled: checkinConfig.enabled,
          time: checkinConfig.time,
          text: checkinSummaryText(),
          logs: checkinLogRows(),
          saveAction: "save-checkin",
          save: copyText("保存", "Save"),
          action: { id: "checkin", label: copyText("立即签到", "Check in now") },
        },
      } : {}),
    }
  }

  hub.register({
    id: site.id,
    title: site.name,
    subtitle: copyText("多账号 · 用量与状态", "Accounts · usage & status"),
    async snapshot() {
      // 用量查询要走网络，不能阻塞整页第一次打开；先返回已有/加载中的状态，
      // 前端 1.2s 轮询会很快拿到结果。
      void ensureUsage()
      return view(await selectedModeIds())
    },
    async action(actionId, input) {
      if (actionId === "remove") {
        const accountId = String(input.account ?? "")
        if (!accountId) throw new Error("缺少要删除的账号")
        if (!accounts.some((account) => account.id === accountId)) {
          throw new Error(`没有找到该 ${site.name} 账号`)
        }
        await ctx.credentials.modifyRecord(ACCOUNT_KEY, async (current) => {
          const list = asAccounts(current).filter((account) => account.id !== accountId)
          accounts = list
          return accountsGrant(list)
        })
        for (const [sid, bound] of sessionAccount) {
          if (bound === accountId) sessionAccount.delete(sid)
        }
        return
      }
      if (actionId === "login-browser") {
        await startLogin("browser")
        return
      }
      if (actionId === "login-desktop") {
        await startLogin("desktop")
        return
      }
      if (actionId === "checkin") {
        await runCheckin()
        return
      }
      if (actionId === "save-checkin") {
        const time = normalizeCheckinTime(input.checkinTime)
        if (time === undefined) throw new Error("签到时间格式无效，请用 HH:MM")
        const enabled = input.checkinEnabled !== false
        await ctx.credentials.modifyRecord(CHECKIN_CONFIG_KEY, async () => ({
          kind: "grant",
          payload: { version: 1, enabled, time },
        }))
        checkinConfig = { enabled, time }
        armCheckinTimer()
        return
      }
      if (actionId === "save-models") {
        const chosen = [...new Set((input.models ?? []).filter((id) => descriptorById.has(id)))]
        if (chosen.length === 0) throw new Error("至少选择一个模型")
        await ctx.credentials.modifyRecord(SELECTION_KEY, async (current) => {
          const payload = current?.kind === "grant" ? current.payload : undefined
          const providers = { ...(payload?.providers ?? {}), [site.id]: chosen }
          return { kind: "grant", payload: { version: 1, providers } }
        })
        return
      }
      throw new Error(`未知的 ${site.name} 操作：${actionId}`)
    },
  })

  if (typeof ctx.effect === "function") {
    ctx.effect(() => {
      armCheckinTimer()
      return () => {
        if (checkinTimer) clearTimeout(checkinTimer)
      }
    })
  } else {
    armCheckinTimer()
  }
}

export async function registerWorkbuddy(ctx, hub) {
  for (const site of WORKBUDDY_SITES) await registerWorkbuddySite(ctx, hub, site)
}
