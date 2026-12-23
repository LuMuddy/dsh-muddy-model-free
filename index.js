// Tencent Marvis provider for DeepSeek Harness.
// The Marvis protocol and device fingerprint helpers come from
// @zhuweiyou/magpie-marvis 0.11.0; this file is the DSH glue.

import { createHash, randomUUID } from "node:crypto"
import { LlmError, resolveRetryPolicy } from "@deepseek-ai/dsh-llm"
import { Config, PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai"
import { createProvider } from "@earendil-works/pi-ai"
import * as openAICompletionsApi from "@earendil-works/pi-ai/api/openai-completions"

import {
  BASE,
  BASE_V1,
  FIRST_LINE_OPTION_KEY,
  LOGIN_TYPE,
  PROVIDER,
  REFRESH_LEAD_MS,
  REFRESH_PATH,
  staticModels,
} from "./src/context.mjs"
import { loaderHook } from "./src/hooks/loader.mjs"
import { createProviderHub, migrateLegacyProviderStore, providerStoreKeys } from "./src/hub.js"
import { findBrowsers, openIsolatedLogin } from "./src/marvis/browser.mjs"
import { createDeviceRegistry, newDeviceGuid, stateOfUrl } from "./src/marvis/device.mjs"
import { expiresAtOf, ttlFor } from "./src/marvis/expiry.mjs"
import { authorizeUrl, parseCallback, stateOf } from "./src/marvis/login.mjs"
import { fetchUserProfile } from "./src/marvis/profile.mjs"
import { businessHeaders } from "./src/marvis/protocol.mjs"
import { fetchWallet } from "./src/marvis/wallet.mjs"
import { registerWorkbuddy } from "./src/workbuddy.js"

export { Config }

export const name = "dsh-muddy-model-free"
export const inject = ["llm", "credentials"]

const DISPLAY_NAME = "腾讯 Marvis"
const STORE_KEYS = providerStoreKeys(PROVIDER)
const ACCOUNTS_KEY = STORE_KEYS.accounts
const MODELS_KEY = STORE_KEYS.modelSelection
const SESSION_KEY = STORE_KEYS.sessionAccounts
const CALLBACK = /marvis_client_login\/marvis_oauth\?[^#]*\bcode=/i
const CALLBACK_PATTERN = "*marvis_oauth*"
const REFRESH_FATAL_CODES = new Set([-107, -101])
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
const DEFAULT_MAX_TOKENS = 32_000
const DEFAULT_CONTEXT_WINDOW = 200_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_REQUEST_IMAGES = 50
const DEFAULT_REQUEST_IMAGE_BUDGET_COUNT = 20
const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
// 上游 4100404 不给冷却时间，也没有会到点的状态：magpie-marvis 的
// 做法就是 fail-fast、不自动重试，只提示用户「先停用等待冷却」。
// 这个状态也一样不会自动解除，要用户确认恢复后在设置页手动解除。

// Marvis is OpenAI-compatible but is not OpenAI: keep its role and cap spellings.
const DEFAULT_COMPAT = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
})

const STATIC_MODELS = Object.values(staticModels())
const STATIC_MODELS_BY_ID = new Map(STATIC_MODELS.map((model) => [model.id, model]))
const STATIC_CHAT_MODELS = STATIC_MODELS.filter((model) => model.modalities?.output?.includes("text"))
const pendingDevices = createDeviceRegistry({ ttlMs: 10 * 60_000 })


function firstLineLoaderOptions() {
  const mode = process.env.MARVIS_FIRST_LINE_MODE?.trim().toLowerCase()
  const always = mode !== "blocked" && mode !== "off"
  const fallback = mode !== "off"
  const text = process.env.MARVIS_FIRST_LINE?.trim()
  return {
    input: {
      magpie: {
        option: (_provider, key) => key === "first_line_always" ? always : key === "first_line_fallback" ? fallback : undefined,
      },
    },
    options: {
      ...(text ? { [FIRST_LINE_OPTION_KEY]: text } : {}),
    },
  }
}

function thinkingMap(raw, base) {
  if (raw === false) return undefined
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const map = {}
    for (const level of THINKING_LEVELS) {
      map[level] = typeof raw[level] === "string" && raw[level].length > 0 ? raw[level] : null
    }
    return map
  }
  if (base?.reasoning) {
    const variants = base.variants ?? {}
    const map = {}
    for (const level of THINKING_LEVELS) {
      map[level] = typeof variants[level] === "object" ? level : null
    }
    return map
  }
  return undefined
}

/**
 * Turn the DSH provider-profile models into pi-ai model descriptors.
 * Unknown model ids remain supported: the upstream gateway still decides
 * whether a slot exists.
 */
function modelsFromProfile(source) {
  const configured = Array.isArray(source?.models) && source.models.length > 0
    ? source.models
    : STATIC_CHAT_MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.limit.context,
      maxTokens: model.limit.output,
      input: [...model.modalities.input],
      reasoningEfforts: model.reasoning
        ? Object.fromEntries(Object.keys(model.variants ?? {}).map((level) => [level, level]))
        : false,
    }))
  return configured.map((entry) => {
    const base = STATIC_MODELS_BY_ID.get(entry.id)
    const map = thinkingMap(entry.reasoningEfforts, base)
    const reasoning = map !== undefined
    const input = Array.isArray(entry.input) && entry.input.length > 0
      ? entry.input
      : (base?.modalities.input ?? ["text"])
    const preferred = ["high", "medium", "low", "minimal", "max", "xhigh"].find((level) => typeof map?.[level] === "string")
    return {
      id: entry.id,
      name: entry.name ?? base?.name ?? entry.id,
      api: "openai-completions",
      provider: PROVIDER,
      baseUrl: source?.baseURL ?? BASE_V1,
      input: [...input],
      cost: { ...NO_COST },
      contextWindow: entry.contextWindow ?? base?.limit.context ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: entry.maxTokens ?? base?.limit.output ?? DEFAULT_MAX_TOKENS,
      ...(reasoning ? { reasoning: true, thinkingLevelMap: map } : {}),
      ...(reasoning && preferred ? { defaultReasoningEffort: preferred } : {}),
      compat: { ...DEFAULT_COMPAT, ...(source?.compat ?? {}), ...(entry.compat ?? {}) },
    }
  })
}

function marvisProtocolKeyAuth() {
  // PiAiAdapter supplies the per-request apiKey returned by resolveApiKey; this
  // resolver only exists so pi-ai can describe the provider as API-key capable.
  return {
    name: DISPLAY_NAME,
    resolve: async ({ credential, signal } = {}) => {
      signal?.throwIfAborted?.()
      if (!credential?.key) return undefined
      return { auth: { apiKey: credential.key }, source: "DSH credential" }
    },
  }
}

function createMarvisProvider(models, source, api) {
  return createProvider({
    id: PROVIDER,
    name: DISPLAY_NAME,
    baseUrl: source?.baseURL ?? BASE_V1,
    auth: { apiKey: marvisProtocolKeyAuth() },
    models,
    api,
  })
}

function resolvedProfile(source, api) {
  const models = modelsFromProfile(source)
  const piProvider = createMarvisProvider(models, source, api)
  const maxRequestImages = source.maxRequestImages ?? DEFAULT_MAX_REQUEST_IMAGES
  return {
    ...source,
    provider: PROVIDER,
    displayName: source.displayName ?? DISPLAY_NAME,
    modelErrors: new Map(),
    retryPolicy: resolveRetryPolicy(source.retryPolicy, `${name}: provider "${PROVIDER}" retryPolicy`),
    configuredMaxTokens: new Map((source.models ?? []).flatMap((model) =>
      Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? [[model.id, model.maxTokens]] : [])),
    streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    maxRequestImageBytes: source.maxRequestImageBytes ?? DEFAULT_MAX_REQUEST_IMAGE_BYTES,
    maxRequestImages,
    imageOffloadCountQuantum: source.imageOffloadCountQuantum ?? Math.min(10, maxRequestImages),
    requestImageBudgetCount: source.requestImageBudgetCount ?? DEFAULT_REQUEST_IMAGE_BUDGET_COUNT,
    requestImagePixelBudget: source.requestImagePixelBudget ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    ...(source.maxImageBytes === undefined ? {} : { maxImageBytes: source.maxImageBytes }),
    piProvider,
  }
}

function providerSettings(config) {
  return typeof config?.providers?.get === "function" ? config.providers.get() : config?.providers ?? {}
}

function recordPayload(record) {
  return record?.kind === "grant" && record.payload && typeof record.payload === "object"
    ? record.payload
    : undefined
}

function authFromPayload(payload) {
  return {
    access: payload.accessToken,
    refresh: payload.refreshToken ?? "",
    uid: payload.openid,
    metadata: {
      openid: payload.openid,
      guid: payload.guid ?? "",
      loginType: payload.loginType ?? "1",
      nickname: payload.nickname ?? "",
    },
  }
}

function accountsOf(record) {
  const payload = recordPayload(record)
  return Array.isArray(payload?.accounts) ? payload.accounts : []
}

function accountsGrant(accounts) {
  // credentials-local deliberately rejects undefined (unlike JSON.stringify,
  // which drops it). Normalising here keeps the store write exact and valid.
  return { kind: "grant", payload: JSON.parse(JSON.stringify({ version: 1, accounts })) }
}

function accountIdOf(openid) {
  return `acct-${createHash("sha256").update(String(openid)).digest("hex").slice(0, 16)}`
}

async function refreshPayload(payload) {
  const body = JSON.stringify({
    userInfo: {
      openId: payload.openid,
      refreshToken: payload.refreshToken,
      accessToken: payload.accessToken,
      loginType: "Marvis",
    },
  })
  let response
  try {
    response = await fetch(`${BASE}${REFRESH_PATH}`, {
      method: "POST",
      headers: businessHeaders(
        { openid: payload.openid, accessToken: payload.accessToken, guid: payload.guid, loginType: payload.loginType },
        { query: body, method: "POST" },
      ),
      body,
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    throw new Error(`腾讯 Marvis 登录续期请求失败：${error?.message ?? error}`)
  }
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`腾讯 Marvis 登录续期返回非 JSON（HTTP ${response.status}）：${text.slice(0, 160)}`)
  }
  const info = json?.user_info ?? json?.data ?? null
  const biz = Number(json?.code ?? 0)
  const accessToken = String(info?.access_token ?? info?.accessToken ?? "")
  if (!accessToken || biz !== 0) {
    const error = new Error(`腾讯 Marvis 登录续期失败（code=${json?.code ?? "?"}）：${json?.msg ?? text.slice(0, 160)}`)
    if (REFRESH_FATAL_CODES.has(biz)) error.signIn = "expired"
    throw error
  }
  const nextRefresh = String(info?.refresh_token || info?.refreshToken || "") || payload.refreshToken
  return {
    ...payload,
    accessToken,
    refreshToken: nextRefresh,
    expiresAt: expiresAtOf(info, { fallbackMs: ttlFor(payload.loginType) }),
  }
}

function copyText(zh, en) {
  return { zh, en }
}

function createMarvisUi() {
  return {
    checking: copyText("正在检查登录状态", "Checking sign-in"),
    disconnected: copyText("未连接", "Not connected"),
    expired: copyText("登录已失效，请重新登录", "Sign-in expired; connect again"),
    connecting: copyText("正在等待浏览器授权", "Waiting for browser authorization"),
    removing: copyText("正在移除账号", "Removing account"),
    signingOut: copyText("正在退出全部账号", "Signing out all accounts"),
    badgeChecking: copyText("检查中", "Checking"),
    badgeConnected: copyText("已连接", "Connected"),
    badgeDisconnected: copyText("未连接", "Not connected"),
    badgeBusy: copyText("进行中", "Working"),
    badgeExpired: copyText("登录已过期", "Sign-in expired"),
    signInQq: copyText("QQ 登录", "Sign in with QQ"),
    signInWechat: copyText("微信登录", "Sign in with WeChat"),
    addQq: copyText("添加 QQ 账号", "Add QQ account"),
    addWechat: copyText("添加微信账号", "Add WeChat account"),
    disconnectAll: copyText("退出全部账号", "Sign out all accounts"),
    remove: copyText("移除", "Remove"),
    cancel: copyText("取消", "Cancel"),
    needsRelogin: copyText("登录已过期，需要重新登录", "sign-in expired; sign in again"),
    clearRisk: copyText("已确认恢复，解除风控", "Recovered; clear risk block"),
    clearRiskConfirm: copyText(
      "确认你在腾讯 Marvis 官方客户端里已经恢复了吗？解除后这个账号会重新参与选号；如果仍在风控，请求会再次收到 4100404。",
      "Have you confirmed recovery in the official Tencent Marvis client? The account will join account selection again; if it is still blocked the request will get 4100404 again.",
    ),
    modelsNote: copyText(
      "模型的上下文长度和推理档位可在 设置 → 模型 → 腾讯 Marvis 中修改。",
      "Edit model context lengths and reasoning levels in Settings → Models → Tencent Marvis.",
    ),
  }
}

function accountVisibleLabel(account) {
  const wechat = String(account.loginType ?? "") === "2"
  const nickname = String(account.nickname ?? "").trim()
  return copyText(
    nickname ? `${wechat ? "微信" : "QQ"}·${nickname}` : `${wechat ? "微信" : "QQ"} 账号`,
    nickname ? `${wechat ? "WeChat" : "QQ"} · ${nickname}` : `${wechat ? "WeChat" : "QQ"} account`,
  )
}

function expiryLabel(expiresAt) {
  const value = Number(expiresAt)
  if (!Number.isFinite(value) || value <= 0) return ""
  const date = new Date(value)
  const pad = (part) => String(part).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function contextSizeLabel(contextWindow) {
  if (!Number.isFinite(contextWindow)) return ""
  if (contextWindow >= 1_000_000) return `${Number((contextWindow / 1_000_000).toFixed(2))}M`
  if (contextWindow >= 1000) return `${Math.round(contextWindow / 1000)}K`
  return String(contextWindow)
}

function marvisModelsView(models, text) {
  return (models ?? []).map((model) => {
    const size = contextSizeLabel(model.contextWindow)
    const efforts = model.reasoning
      ? Object.entries(model.thinkingLevelMap ?? {}).filter(([, value]) => value !== null).map(([level]) => level)
      : []
    const meta = copyText(
      [size ? `${size} 上下文` : "", efforts.length > 0 ? `推理 ${efforts.join(" / ")}` : ""].filter(Boolean).join(" · "),
      [size ? `${size} context` : "", efforts.length > 0 ? `reasoning ${efforts.join(" / ")}` : ""].filter(Boolean).join(" · "),
    )
    return { id: model.id, name: model.name, meta }
  })
}

function marvisSignInButtons(text, hasAccounts) {
  return [
    {
      id: "connect-qq",
      label: hasAccounts ? text.addQq : text.signInQq,
      ...(hasAccounts ? {} : { variant: "primary" }),
    },
    { id: "connect-wechat", label: hasAccounts ? text.addWechat : text.signInWechat },
  ]
}

function disconnectAllButton(text) {
  return {
    id: "disconnect-all",
    label: text.disconnectAll,
    confirm: {
      title: text.disconnectAll,
      body: copyText("删除保存的全部腾讯 Marvis 登录令牌？", "Delete all stored Tencent Marvis sign-in grants?"),
      label: copyText("全部退出", "Sign out all"),
    },
  }
}

function marvisAccountActions(text, account) {
  const label = accountVisibleLabel(account)
  const actions = [{
    id: "remove",
    label: text.remove,
    confirm: {
      title: copyText(`移除 ${label.zh}？`, `Remove ${label.en}?`),
      body: copyText(
        "移除后，这个账号的登录令牌会从本机 DSH 凭据库中删除，模型请求不再使用它。",
        "The saved login grant for this account will be deleted from the local DSH credential store and requests will stop using it.",
      ),
      label: text.remove,
    },
  }]
  if (account.riskBlocked) {
    actions.unshift({
      id: "clear-risk",
      label: text.clearRisk,
      confirm: { title: text.clearRisk, body: text.clearRiskConfirm, label: text.clearRisk },
    })
  }
  return actions
}

function modelConfigView(models, selectedIds, text) {
  return {
    saveAction: "save-models",
    title: copyText("模型配置", "Model configuration"),
    summary: copyText(`已选 ${selectedIds.length} / ${models.length}`, `${selectedIds.length} of ${models.length} selected`),
    description: copyText(
      "默认全选。取消勾选并保存后，设置 → 模型 里的选择器和对话只会显示选中的模型。",
      "All are selected by default. After you save a subset, the Models picker and conversations only show the selected models.",
    ),
    selectAll: copyText("全选", "Select all"),
    selectNone: copyText("全不选", "Select none"),
    save: copyText("保存", "Save"),
    cancel: copyText("取消", "Cancel"),
    empty: copyText("至少选择一个模型。", "Select at least one model."),
    options: marvisModelsView(models, text),
    selected: selectedIds,
  }
}

function formatAmount(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString("en-US") : "0"
}

function nextMarvisResetAt(now = Date.now()) {
  const offset = 8 * 60 * 60_000
  const cn = new Date(now + offset)
  return Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate() + 1) - offset
}

function resetText(now = Date.now()) {
  const hours = Math.max(1, Math.ceil((nextMarvisResetAt(now) - now) / 3_600_000))
  return copyText(`约 ${hours} 小时后重置`, `resets in about ${hours}h`)
}

function remainingPercent(available, total) {
  const pct = total > 0 ? Math.max(0, Math.min(100, (available / total) * 100)) : 0
  return `${pct.toFixed(1)}%`
}

function quotaRemainingPercent(quota) {
  if (!quota?.data || !(quota.data.total > 0)) return undefined
  const available = Number(quota.data.available ?? quota.data.total - quota.data.used)
  return Math.round(Math.max(0, Math.min(100, (available / quota.data.total) * 100)) * 10) / 10
}

function quotaUsageText(quota) {
  if (!quota) return undefined
  if (quota.data) {
    const { total, available, frozen } = quota.data
    const left = remainingPercent(available, total)
    const reset = resetText()
    return copyText(
      `剩余量 ${formatAmount(available)} / 总量 ${formatAmount(total)} token · 剩余 ${left}${frozen > 0 ? ` · 冻结 ${formatAmount(frozen)}` : ""} · ${reset.zh}`,
      `remaining ${formatAmount(available)} / total ${formatAmount(total)} tokens · ${left} left${frozen > 0 ? ` · frozen ${formatAmount(frozen)}` : ""} · ${reset.en}`,
    )
  }
  if (quota.error) {
    return copyText(
      `用量读取失败：${String(quota.error).slice(0, 220)}`,
      `Could not read usage: ${String(quota.error).slice(0, 220)}`,
    )
  }
  if (quota.loading) return copyText("正在读取用量…", "Loading usage…")
  return undefined
}

function quotaSummaryText(accounts, quotas) {
  const rows = accounts.map((account) => quotas?.get(account.id)?.data).filter(Boolean)
  if (rows.length === 0) return undefined
  const sum = (field) => rows.reduce((total, row) => total + Number(row[field] ?? 0), 0)
  const available = sum("available")
  const total = sum("total")
  return copyText(
    `总剩余：${formatAmount(available)} / 总量 ${formatAmount(total)} token`,
    `Total remaining: ${formatAmount(available)} / ${formatAmount(total)} tokens`,
  )
}

function quotaSummaryPercent(accounts, quotas) {
  const rows = accounts.map((account) => quotas?.get(account.id)?.data).filter(Boolean)
  const available = rows.reduce((total, row) => total + Number(row.available ?? row.total - row.used ?? 0), 0)
  const total = rows.reduce((total, row) => total + Number(row.total ?? 0), 0)
  if (!(total > 0)) return undefined
  return Math.round(Math.max(0, Math.min(100, (available / total) * 100)) * 10) / 10
}

function marvisView(text, state, models, selectedIds, quotas) {
  const accounts = state.account?.accounts ?? []
  const now = Date.now()
  const usable = accounts.filter((account) =>
    !account.needsLogin
    && !account.riskBlocked
    && Number(account.rateLimitedUntil ?? 0) <= now
    && Number(account.quotaExhaustedUntil ?? 0) <= now
    && (quotas?.get(account.id)?.data?.available ?? 1) > 0)
  const usageSummary = quotaSummaryText(accounts, quotas)
  const usageSummaryPercent = quotaSummaryPercent(accounts, quotas)
  const views = accounts.map((account) => {
    const expiryAt = Number(account.expiresAt ?? 0)
    const expiry = expiryLabel(expiryAt)
    const wallet = quotas?.get(account.id)?.data
    let meta
    let tone
    if (account.needsLogin) {
      meta = text.needsRelogin
      tone = "error"
    } else if (account.riskBlocked) {
      meta = copyText(
        "风控拦截 · 等待冷却（数分钟到数小时，严重时 1–3 天）",
        "risk blocked · wait for cooldown (minutes to hours, 1–3 days in bad cases)",
      )
      tone = "error"
    } else if (Number(account.quotaExhaustedUntil ?? 0) > now) {
      meta = copyText(
        `额度已用尽 · ${expiryLabel(account.quotaExhaustedUntil)} 重置`,
        `quota exhausted · resets ${expiryLabel(account.quotaExhaustedUntil)}`,
      )
      tone = "error"
    } else if (Number(account.rateLimitedUntil ?? 0) > now) {
      meta = copyText(
        `请求频繁 · 冷却至 ${expiryLabel(account.rateLimitedUntil)}`,
        `rate limited · cools down ${expiryLabel(account.rateLimitedUntil)}`,
      )
      tone = "error"
    } else if (wallet && wallet.available <= 0) {
      meta = copyText(
        `额度已用尽 · ${resetText(now).zh}`,
        `quota exhausted · ${resetText(now).en}`,
      )
      tone = "error"
    } else if (Number.isFinite(expiryAt) && expiryAt > 0 && expiryAt <= now) {
      meta = copyText("登录令牌已过期 · 使用时会自动续期", "sign-in expired · refreshes on use")
      tone = "warn"
    } else {
      meta = expiry
        ? copyText(`有效期至 ${expiry}`, `valid until ${expiry}`)
        : copyText("正常", "Active")
    }
    return {
      key: account.id,
      label: accountVisibleLabel(account),
      meta,
      ...(tone === undefined ? {} : { tone }),
      ...(account.needsLogin ? {} : {
        usage: quotaUsageText(quotas?.get(account.id)),
        ...(quotaRemainingPercent(quotas?.get(account.id)) === undefined ? {} : { usagePercent: quotaRemainingPercent(quotas?.get(account.id)) }),
      }),
      actions: state.operation ? [] : marvisAccountActions(text, account),
    }
  })

  if (state.account === undefined) {
    return {
      phase: "checking",
      status: text.checking,
      badge: text.badgeChecking,
      accounts: [],
      actions: [],
    }
  }

  if (state.operation) {
    const kind = state.operation.kind
    return {
      phase: "connecting",
      status: kind.startsWith("remove:") ? text.removing : kind === "disconnect-all" ? text.signingOut : text.connecting,
      badge: text.badgeBusy,
      accounts: views,
      ...(usageSummary ? { usageSummary } : {}),
      ...(usageSummaryPercent === undefined ? {} : { usageSummaryPercent }),
      actions: state.operation.cancellable ? [{ id: "cancel", label: text.cancel }] : [],
      ...(usable.length > 0 ? { modelConfig: modelConfigView(models, selectedIds, text) } : {}),
    }
  }

  if (accounts.length === 0) {
    return {
      phase: "disconnected",
      status: text.disconnected,
      badge: text.badgeDisconnected,
      ...(state.error ? { error: String(state.error).slice(0, 800) } : {}),
      accounts: [],
      ...(usageSummary ? { usageSummary } : {}),
      ...(usageSummaryPercent === undefined ? {} : { usageSummaryPercent }),
      actions: marvisSignInButtons(text, false),
    }
  }

  const allExpired = usable.length === 0
  const allSignedOut = accounts.every((account) => account.needsLogin)
  const anyRisk = accounts.some((account) => account.riskBlocked)
  const anyQuota = accounts.some((account) =>
    Number(account.quotaExhaustedUntil ?? 0) > now || (quotas?.get(account.id)?.data?.available ?? 1) <= 0)
  const anyRate = accounts.some((account) => Number(account.rateLimitedUntil ?? 0) > now)
  return {
    phase: allExpired ? "disconnected" : "connected",
    status: allExpired
      ? allSignedOut
        ? text.expired
        : anyRisk
          ? copyText("账号被上游风控拦截，等待冷却", "Accounts blocked by upstream risk control; waiting for cooldown")
          : anyQuota
            ? copyText("账号额度已用尽，等待重置", "Account quota exhausted; waiting for reset")
            : anyRate
              ? copyText("账号请求频繁，稍后会自动恢复", "Accounts rate limited; retrying after cooldown")
              : copyText("暂时没有可用账号", "No account is currently available")
      : copyText(`已登录 ${accounts.length} 个账号`, `${accounts.length} accounts`),
    badge: allExpired ? (allSignedOut ? text.badgeExpired : copyText("暂不可用", "Unavailable")) : text.badgeConnected,
    ...(state.error ? { error: String(state.error).slice(0, 800) } : {}),
    accounts: views,
    ...(usageSummary ? { usageSummary } : {}),
    ...(usageSummaryPercent === undefined ? {} : { usageSummaryPercent }),
    actions: [...marvisSignInButtons(text, true), disconnectAllButton(text)],
    ...(usable.length > 0 ? { modelConfig: modelConfigView(models, selectedIds, text) } : {}),
  }
}

function failureMessageOf(error) {
  return String(error?.errorMessage ?? error?.message ?? error ?? "")
}

function isAuthFailure(message) {
  return /sign_in_expired|登录态过期|未登录|\b401\b|unauthorized|invalid.?token|access.?token.*(?:expired|invalid)/i.test(message)
}

function isRiskFailure(message) {
  return /4100404|risk_blocked|风控拦截/i.test(message)
}

function isFailoverFailure(message) {
  if (isRiskFailure(message)) return false
  if (/content_filtered|非法请求|model_unavailable|模型.*不可用|4130001|context_length|maximum context|invalid_request|invalid_image|unsupported|header_unavailable/i.test(message)) return false
  return isAuthFailure(message) || /\b429\b|rate.?limit|too many requests|quota|额度|overloaded|\b50[0234]\b|timeout|timed out|ECONN|ENOTFOUND|fetch failed/i.test(message)
}

function isQuotaFailure(message) {
  if (/4100404|risk_blocked|风控拦截|content_filtered/i.test(message)) return false
  return /insufficient.?quota|quota.?exceed|usage.?limit|token.?limit|额度.*(用尽|用完|不足|上限)|余额不足|已用尽|账户.*上限|out of tokens/i.test(message)
}

function isRateLimitFailure(message) {
  if (/4100404|risk_blocked|风控拦截|content_filtered/i.test(message)) return false
  return /\b429\b|rate.?limit|too many requests|频繁|限流|请求过快|throttl/i.test(message)
}

function retryAfterMs(message) {
  const match = /retry[-_ ]?after[^0-9]{0,12}(\d+)/i.exec(message)
    ?? /(?:等待|再过|try again in)\s*(\d+)\s*(?:秒|s|seconds?)?/i.exec(message)
  const seconds = match ? Number(match[1]) : 0
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 30 * 60_000) : 60_000
}

function chooseSessionOrder(eligible, sessionId, bindings, rotate) {
  if (!sessionId) return { ordered: rotate(eligible) }
  const boundId = bindings.get(sessionId)
  const bound = boundId === undefined ? undefined : eligible.find((account) => account.id === boundId)
  if (bound) {
    return { ordered: [bound, ...eligible.filter((account) => account.id !== bound.id)] }
  }
  const ordered = rotate(eligible)
  return { ordered, newBinding: ordered[0]?.id }
}

export function apply(ctx, config) {
  const settingsNs = ctx.fiber?.entry?.options?.id ?? name
  const profileSettings = () => providerSettings(config)
  let cachedRaw = profileSettings()
  let cachedProfiles
  let nextAccountIndex = 0
  const transports = new Map()
  const state = { account: undefined, operation: undefined, error: undefined, loadError: undefined }
  let rawAccounts = []
  const quotas = new Map()
  const quotaInflight = new Set()
  const QUOTA_TTL_MS = 60_000
  let pendingOperation
  const text = createMarvisUi()
  const hub = createProviderHub(ctx, { route: "/dsh-muddy-model-free/api" })
  void registerWorkbuddy(ctx, hub).catch((error) => {
    console.warn("[dsh-muddy-model-free] WorkBuddy provider failed to register:", error?.message ?? error)
  })
  const storageReady = migrateLegacyProviderStore(ctx, PROVIDER).catch(() => {})

  async function readAccounts() {
    await storageReady
    return accountsOf(await ctx.credentials.readRecord(ACCOUNTS_KEY))
  }

  async function selectedModelIds(models) {
    await storageReady
    let providers
    try {
      providers = recordPayload(await ctx.credentials.readRecord(MODELS_KEY))?.providers
    } catch {
      return models.map((model) => model.id)
    }
    const chosen = providers?.[PROVIDER]
    if (!Array.isArray(chosen)) return models.map((model) => model.id)
    const wanted = new Set(chosen)
    return models.filter((model) => wanted.has(model.id)).map((model) => model.id)
  }

  async function updateAccounts(mutate) {
    await storageReady
    const updated = await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const next = await mutate(accounts)
      if (next === undefined) return undefined
      return accountsGrant(next)
    })
    return accountsOf(updated)
  }

  function safeAccounts(accounts) {
    return accounts.map((item) => ({
      id: item.id,
      nickname: item.nickname ?? "",
      loginType: String(item.loginType ?? "1"),
      expiresAt: Number(item.expiresAt ?? 0),
      needsLogin: Boolean(item.needsLogin),
      riskBlocked: Boolean(item.riskBlocked || Number(item.riskBlockedUntil ?? 0) > Date.now()),
      rateLimitedUntil: Number(item.rateLimitedUntil ?? 0),
      quotaExhaustedUntil: Number(item.quotaExhaustedUntil ?? 0),
    }))
  }

  async function loadAccount() {
    let accounts
    try {
      accounts = await readAccounts()
    } catch (error) {
      rawAccounts = []
      Object.assign(state, { account: { accounts: [] }, loadError: String(error?.message ?? error) })
      return
    }
    rawAccounts = accounts
    ensureQuotas(accounts)
    Object.assign(state, { account: { accounts: safeAccounts(accounts) }, loadError: undefined })
  }

  async function refreshQuota(account) {
    if (quotaInflight.has(account.id)) return
    quotaInflight.add(account.id)
    const previous = quotas.get(account.id)
    quotas.set(account.id, { ...(previous ?? {}), loading: true })
    try {
      quotas.set(account.id, { data: await fetchWallet(account), at: Date.now(), loading: false })
    } catch (error) {
      quotas.set(account.id, {
        ...(previous?.data ? { data: previous.data } : {}),
        at: Date.now(),
        loading: false,
        error: String(error?.message ?? error).slice(0, 240),
      })
    } finally {
      quotaInflight.delete(account.id)
    }
  }

  function ensureQuotas(accounts) {
    const live = new Set(accounts.map((account) => account.id))
    for (const id of quotas.keys()) {
      if (!live.has(id)) quotas.delete(id)
    }
    for (const account of accounts) {
      if (!account.id || account.needsLogin || quotaInflight.has(account.id)) continue
      const hit = quotas.get(account.id)
      if (hit && Number.isFinite(hit.at) && Date.now() - hit.at < QUOTA_TTL_MS) continue
      void refreshQuota(account)
    }
  }

  function isUsableAccount(account) {
    if (!account?.id || !account.accessToken || account.needsLogin) return false
    const now = Date.now()
    if (account.riskBlocked) return false
    if (Number(account.rateLimitedUntil ?? 0) > now) return false
    if (Number(account.quotaExhaustedUntil ?? 0) > now) return false
    const wallet = quotas.get(account.id)?.data
    if (wallet && wallet.available <= 0) return false
    return true
  }

  function accountUnavailableError(accounts) {
    if (accounts.length === 0) return new LlmError(
      "还没有登录腾讯 Marvis。请打开 DSH 的 设置 → 免费模型，用 QQ 或微信登录。",
      "MISSING_CREDENTIAL",
    )
    const now = Date.now()
    const risk = accounts.some((account) => account.riskBlocked)
    const quota = accounts.some((account) =>
      Number(account.quotaExhaustedUntil ?? 0) > now || (quotas.get(account.id)?.data?.available ?? 1) <= 0)
    const rate = accounts.some((account) => Number(account.rateLimitedUntil ?? 0) > now)
    const login = accounts.some((account) => account.needsLogin)
    const code = risk ? "PI_AI_ERROR" : quota ? "QUOTA" : rate ? "RATE_LIMIT" : login ? "AUTH" : "MISSING_CREDENTIAL"
    const reason = risk
      ? "账号被上游风控拦截，请先停用并等待冷却，不要连续重试"
      : quota
      ? "账号额度已用完或到达上限，请等待重置"
      : rate
        ? "账号请求过于频繁，正在冷却"
        : login
          ? "账号登录已过期，请到 设置 → 免费模型 重新登录"
          : "请到 设置 → 免费模型 检查账号"
    return new LlmError(`腾讯 Marvis 当前没有可用账号：${reason}。`, code)
  }

  async function refreshAccount(accountId, force) {
    await storageReady
    let failure
    const updated = await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      const currentAccount = accounts[index]
      if (currentAccount.needsLogin) return undefined
      if (!force && Number.isFinite(Number(currentAccount.expiresAt))
        && Number(currentAccount.expiresAt) - Date.now() > REFRESH_LEAD_MS) return undefined
      try {
        const next = await refreshPayload(currentAccount)
        accounts[index] = { ...next, id: currentAccount.id, needsLogin: false, lastError: undefined, refreshedAt: Date.now() }
      } catch (error) {
        failure = error
        accounts[index] = error?.signIn === "expired"
          ? { ...currentAccount, needsLogin: true, lastError: String(error?.message ?? error) }
          : { ...currentAccount, lastError: String(error?.message ?? error) }
      }
      return accountsGrant(accounts)
    })
    if (failure) throw failure
    return accountsOf(updated).find((item) => item.id === accountId)
  }

  async function getAuthForAccount(accountId) {
    let accounts = await readAccounts()
    let item = accounts.find((candidate) => candidate.id === accountId)
    if (!item || item.needsLogin) return undefined
    const expiresAt = Number(item.expiresAt ?? 0)
    if (!Number.isFinite(expiresAt) || expiresAt - Date.now() <= REFRESH_LEAD_MS) {
      item = await refreshAccount(accountId, false)
      if (!item || item.needsLogin) return undefined
    }
    return authFromPayload(item)
  }

  async function markNeedsLogin(accountId, message, expectedAccessToken) {
    await storageReady
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      const currentAccount = accounts[index]
      if (currentAccount.needsLogin) return undefined
      if (expectedAccessToken && currentAccount.accessToken !== expectedAccessToken) return undefined
      accounts[index] = { ...currentAccount, needsLogin: true, lastError: String(message).slice(0, 800) }
      return accountsGrant(accounts)
    })
  }

  async function markRateLimited(accountId, message, expectedAccessToken) {
    await storageReady
    const until = Date.now() + retryAfterMs(message)
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      const currentAccount = accounts[index]
      if (expectedAccessToken && currentAccount.accessToken !== expectedAccessToken) return undefined
      accounts[index] = {
        ...currentAccount,
        rateLimitedUntil: until,
        lastError: String(message).slice(0, 800),
      }
      return accountsGrant(accounts)
    })
  }

  async function markRiskBlocked(accountId, message, expectedAccessToken) {
    await storageReady
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      const currentAccount = accounts[index]
      if (expectedAccessToken && currentAccount.accessToken !== expectedAccessToken) return undefined
      accounts[index] = {
        ...currentAccount,
        riskBlocked: true,
        riskBlockedUntil: 0,
        lastError: String(message).slice(0, 800),
      }
      return accountsGrant(accounts)
    })
  }

  async function clearRiskBlocked(accountId) {
    await storageReady
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      accounts[index] = {
        ...accounts[index],
        riskBlocked: false,
        riskBlockedUntil: 0,
        lastError: undefined,
      }
      return accountsGrant(accounts)
    })
  }

  async function markQuotaExhausted(accountId, message, expectedAccessToken) {
    await storageReady
    const until = nextMarvisResetAt()
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const index = accounts.findIndex((item) => item.id === accountId)
      if (index < 0) return undefined
      const currentAccount = accounts[index]
      if (expectedAccessToken && currentAccount.accessToken !== expectedAccessToken) return undefined
      accounts[index] = {
        ...currentAccount,
        quotaExhaustedUntil: until,
        lastError: String(message).slice(0, 800),
      }
      return accountsGrant(accounts)
    })
  }

  const sessionBindings = new Map()
  let sessionBindingsLoading

  function ensureSessionBindings() {
    if (!sessionBindingsLoading) {
      sessionBindingsLoading = (async () => {
        await storageReady
        try {
          const payload = recordPayload(await ctx.credentials.readRecord(SESSION_KEY))
          for (const [sessionId, accountId] of Object.entries(payload?.bindings ?? {})) {
            if (typeof accountId === "string") sessionBindings.set(sessionId, accountId)
          }
        } catch {
          /* A missing session-binding record is the normal first-run state. */
        }
      })()
    }
    return sessionBindingsLoading
  }

  async function saveSessionBinding(sessionId, accountId) {
    await storageReady
    sessionBindings.set(sessionId, accountId)
    try {
      await ctx.credentials.modifyRecord(SESSION_KEY, async (current) => {
        const bindings = { ...(recordPayload(current)?.bindings ?? {}) }
        if (bindings[sessionId] === accountId) return undefined
        bindings[sessionId] = accountId
        return { kind: "grant", payload: JSON.parse(JSON.stringify({ version: 1, bindings })) }
      })
    } catch {
      /* An in-memory binding still keeps this process's conversation sticky. */
    }
  }

  async function noteAccountFailure(account, message, error) {
    if (isRiskFailure(message)) {
      await markRiskBlocked(account.id, message, account.accessToken).catch(() => {})
      return "risk"
    }
    if (error?.signIn === "expired" || isAuthFailure(message)) {
      await markNeedsLogin(account.id, message, account.accessToken).catch(() => {})
      return "expired"
    }
    if (isQuotaFailure(message)) {
      await markQuotaExhausted(account.id, message, account.accessToken).catch(() => {})
      return "quota"
    }
    if (isRateLimitFailure(message)) {
      await markRateLimited(account.id, message, account.accessToken).catch(() => {})
      return "rate-limit"
    }
    return undefined
  }

  function ensureTransport(accountId) {
    if (transports.has(accountId)) return transports.get(accountId)
    const getAuth = () => getAuthForAccount(accountId)
    const promise = (async () => {
      const initial = await getAuth()
      if (!initial?.access) throw new LlmError(
        "腾讯 Marvis 的这个账号当前不可用，请到 DSH 的 设置 → 免费模型 重新登录。",
        "MISSING_CREDENTIAL",
      )
      const firstLine = firstLineLoaderOptions()
      const transport = await loaderHook(firstLine.input, firstLine.options)(getAuth)
      if (!transport.fetch) throw new LlmError("无法创建腾讯 Marvis 请求通道。", "INVALID_CONFIG")
      return transport
    })().catch((error) => {
      transports.delete(accountId)
      throw error
    })
    transports.set(accountId, promise)
    return promise
  }

  function rotateAccounts(accounts) {
    if (accounts.length === 0) return []
    const start = nextAccountIndex % accounts.length
    nextAccountIndex = (start + 1) % accounts.length
    return [...accounts.slice(start), ...accounts.slice(0, start)]
  }

  function wrapTransport(base, model, context, options, simple) {
    return (async function* () {
      const sessionId = options?.sessionId === undefined || options?.sessionId === null
        ? undefined
        : String(options.sessionId)
      if (sessionId) await ensureSessionBindings()
      const allAccounts = await readAccounts()
      ensureQuotas(allAccounts)
      const eligible = allAccounts.filter(isUsableAccount)
      if (eligible.length === 0) throw accountUnavailableError(allAccounts)

      const choice = chooseSessionOrder(eligible, sessionId, sessionBindings, rotateAccounts)
      const ordered = choice.ordered
      if (sessionId && choice.newBinding) await saveSessionBinding(sessionId, choice.newBinding)

      for (let index = 0; index < ordered.length; index += 1) {
        const chosen = ordered[index]
        let committed = false
        let retry = false
        try {
          if (sessionId && index > 0) await saveSessionBinding(sessionId, chosen.id)
          const transport = await ensureTransport(chosen.id)
          const events = simple
            ? base.streamSimple(model, context, { ...options, fetch: transport.fetch })
            : base.stream(model, context, { ...options, fetch: transport.fetch })
          for await (const event of events) {
            // PiAiAdapter's event translator ignores pi-ai's leading `start` event.
            // Withholding it lets a pre-content failure fall through to the next account.
            if (event?.type === "start") continue
            if (event?.type === "error") {
              const message = failureMessageOf(event.error ?? event)
              await noteAccountFailure(chosen, message, event.error)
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
          if (!committed) await noteAccountFailure(chosen, failureMessageOf(error), error)
          if (!committed && index < ordered.length - 1) continue
          throw error
        }
      }
      throw new LlmError("腾讯 Marvis 没有可用的账号来完成这次请求。", "RATE_LIMIT")
    })()
  }

  const marvisProtocol = {
    stream: (model, context, options) => wrapTransport(openAICompletionsApi, model, context, options, false),
    streamSimple: (model, context, options) => wrapTransport(openAICompletionsApi, model, context, options, true),
  }

  const profiles = () => {
    const current = profileSettings()
    if (current === cachedRaw && cachedProfiles !== undefined) return cachedProfiles
    const source = current?.marvis ?? {}
    const next = new Map([[PROVIDER, resolvedProfile(source, marvisProtocol)]])
    cachedRaw = current
    cachedProfiles = next
    return next
  }

  const resolveApiKey = async (provider) => {
    if (provider !== PROVIDER) return undefined
    let accounts
    try {
      accounts = await readAccounts()
    } catch (error) {
      throw new LlmError(`无法读取腾讯 Marvis 登录态：${error?.message ?? error}`, "MISSING_CREDENTIAL", { cause: error })
    }
    if (!accounts.some(isUsableAccount)) throw accountUnavailableError(accounts)
    return "placeholder"
  }

  const adapter = new PiAiAdapter({
    profiles,
    resolveApiKey,
    auth: {},
    resolveAttachments: () => ctx.get("attachments"),
  })

  const listModels = adapter.listModels.bind(adapter)
  adapter.listModels = async (provider) => {
    if (provider !== PROVIDER) return listModels(provider)
    const current = profiles().get(PROVIDER)
    if (!current?.piProvider) return []
    const accounts = await readAccounts()
    if (!accounts.some(isUsableAccount)) return []
    const all = current.piProvider.getModels()
    const selected = new Set(await selectedModelIds(all))
    return all.filter((model) => selected.has(model.id)).map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: [...model.input],
    }))
  }

  const resolveModel = adapter.resolveModel.bind(adapter)
  adapter.resolveModel = async (provider, model, signal) => {
    const resolved = await resolveModel(provider, model, signal)
    if (provider !== PROVIDER || !resolved.reasoning) return resolved
    const descriptor = profiles().get(PROVIDER)?.piProvider?.getModels().find((entry) => entry.id === model)
    const effort = descriptor?.defaultReasoningEffort
    if (!effort || !resolved.reasoning.efforts.some((entry) => entry.id === effort)) return resolved
    return { ...resolved, reasoning: { ...resolved.reasoning, defaultEffort: effort } }
  }

  ctx.llm.registerAdapter([PROVIDER], adapter)
  ctx.llm.registerConfigurableProviders([{
    provider: PROVIDER,
    displayName: "免费模型",
    settingsNs,
    settingsPath: ["providers", PROVIDER],
    declared: true,
    defaultBaseURL: BASE_V1,
    nativeAuth: { env: [], oauth: true },
  }])

  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  async function runConnect(kind, controller) {
    const loginType = kind === "connect-wechat" ? "WX" : "QC"
    const guid = newDeviceGuid()
    const authorizationUrl = authorizeUrl(loginType, guid)
    pendingDevices.remember(stateOfUrl(authorizationUrl) || guid, guid)
    const browsers = findBrowsers()
    if (browsers.length === 0) throw new Error(
      "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / Brave / Arc 等）。请先安装一个，再重新点击登录；" +
        "如果已经安装，可设置环境变量 DSH_LOGIN_BROWSER 指向浏览器可执行文件的绝对路径。",
    )
    let result
    for (let index = 0; index < browsers.length; index += 1) {
      const browser = browsers[index]
      try {
        result = await openIsolatedLogin({
          browser,
          url: authorizationUrl,
          match: CALLBACK,
          pattern: CALLBACK_PATTERN,
          timeoutMs: 5 * 60_000,
          signal: controller.signal,
        })
        break
      } catch (error) {
        // A browser that cannot expose a CDP port (common with some Chinese
        // Chromium builds) should not block trying Chrome / Edge next.
        if (!controller.signal.aborted && error?.code === "BROWSER_UNAVAILABLE" && index < browsers.length - 1) continue
        throw error
      }
    }
    if (!result) throw new Error("没有浏览器成功打开登录页面。")
    if (controller.signal.aborted) throw new Error("登录已取消")
    const callbackState = stateOf(result.url)
    const actualGuid = pendingDevices.take(callbackState) || (loginType === "WX" ? callbackState : "")
    if (!actualGuid) throw new Error("登录流程已失效（找不到本次登录的设备标识）。请重新点击登录。")
    let acct = await parseCallback(result.url, result.body, { loginType, guid: actualGuid })
    try {
      const profile = await fetchUserProfile({ ...acct, guid: actualGuid }, { loginType })
      if (profile) acct = { ...acct, ...profile }
    } catch {
      /* A missing nickname never blocks the login. */
    }
    acct = { ...acct, guid: actualGuid, loginType: acct.loginType || LOGIN_TYPE[loginType] || "1" }
    const accountId = accountIdOf(acct.openid)
    await storageReady
    await ctx.credentials.modifyRecord(ACCOUNTS_KEY, async (current) => {
      const accounts = accountsOf(current).map((item) => ({ ...item }))
      const existingIndex = accounts.findIndex((item) => item.id === accountId || item.openid === acct.openid)
      const existing = existingIndex >= 0 ? accounts[existingIndex] : undefined
      const next = {
        ...(existing ?? {}),
        ...acct,
        id: accountId,
        addedAt: existing?.addedAt ?? Date.now(),
        needsLogin: false,
        riskBlocked: false,
        riskBlockedUntil: 0,
        lastError: undefined,
      }
      if (existingIndex >= 0) accounts[existingIndex] = next
      else accounts.push(next)
      return accountsGrant(accounts)
    })
    await loadAccount()
  }

  async function runRemoveAccount(accountId) {
    await updateAccounts((accounts) => accounts.filter((item) => item.id !== accountId))
    await loadAccount()
  }

  async function runDisconnectAll() {
    await updateAccounts(() => [])
    await loadAccount()
  }

  function settleOperation(id, kind, outcome, error) {
    if (state.operation?.id !== id) return
    pendingOperation = undefined
    Object.assign(state, {
      operation: undefined,
      ...(outcome === "failed" ? { error: String(error?.message ?? error) } : {}),
    })
  }

  async function cancelOperation() {
    if (!state.operation?.cancellable) return
    pendingOperation?.controller.abort()
    await pendingOperation?.done
  }

  function startOperation(kind) {
    if (state.operation) throw new Error("已有腾讯 Marvis 连接操作正在进行，请稍候。")
    const id = randomUUID()
    const connecting = kind === "connect-qq" || kind === "connect-wechat"
    const removing = typeof kind === "string" && kind.startsWith("remove:")
    const disconnecting = kind === "disconnect-all"
    if (!connecting && !removing && !disconnecting) throw new Error(`未知的腾讯 Marvis 操作：${kind}`)
    const controller = new AbortController()
    Object.assign(state, {
      operation: {
        id,
        kind,
        phase: connecting ? "waiting-browser" : removing ? "removing" : "signing-out",
        cancellable: connecting,
      },
      error: undefined,
    })
    const done = (async () => {
      try {
        if (connecting) await runConnect(kind, controller)
        else if (removing) await runRemoveAccount(kind.slice("remove:".length))
        else await runDisconnectAll()
        if (controller.signal.aborted) throw new Error("登录已取消")
        settleOperation(id, kind, "succeeded")
      } catch (error) {
        if (controller.signal.aborted || /登录浏览器已关闭|登录已取消/.test(String(error?.message ?? error))) {
          settleOperation(id, kind, "cancelled")
        }
        else settleOperation(id, kind, "failed", error)
      }
    })()
    pendingOperation = { id, controller, done }
    void done.finally(() => { void loadAccount() })
    return id
  }

  hub.register({
    id: PROVIDER,
    title: DISPLAY_NAME,
    subtitle: copyText("多账号 · 用量与状态", "Accounts · usage & status"),
    async snapshot() {
      ensureQuotas(rawAccounts)
      const models = profiles().get(PROVIDER)?.piProvider?.getModels() ?? []
      return marvisView(
        text,
        { ...state, error: state.error ?? state.loadError },
        models,
        await selectedModelIds(models),
        quotas,
      )
    },
    async action(actionId, input) {
      if (actionId === "save-models") {
        const available = profiles().get(PROVIDER)?.piProvider?.getModels()?.map((model) => model.id) ?? []
        const chosen = [...new Set((input.models ?? []).filter((model) => available.includes(model)))]
        if (chosen.length === 0) throw new Error("至少选择一个模型")
        await storageReady
        await ctx.credentials.modifyRecord(MODELS_KEY, async (current) => {
          const providers = { ...(recordPayload(current)?.providers ?? {}), [PROVIDER]: chosen }
          return { kind: "grant", payload: { version: 1, providers } }
        })
        return
      }
      if (actionId === "cancel") {
        await cancelOperation()
        return
      }
      if (actionId === "remove") {
        if (!input.account) throw new Error("缺少要移除的账号")
        if (!(state.account?.accounts ?? []).some((item) => item.id === input.account)) {
          throw new Error("没有找到该腾讯 Marvis 账号")
        }
        startOperation(`remove:${input.account}`)
        return
      }
      if (actionId === "clear-risk") {
        if (!input.account) throw new Error("缺少要解除风控的账号")
        if (!(state.account?.accounts ?? []).some((item) => item.id === input.account)) {
          throw new Error("没有找到该腾讯 Marvis 账号")
        }
        await clearRiskBlocked(input.account)
        await loadAccount()
        return
      }
      if (actionId === "connect-qq" || actionId === "connect-wechat" || actionId === "disconnect-all") {
        startOperation(actionId)
        return
      }
      throw new Error(`未知的腾讯 Marvis 操作：${actionId}`)
    },
  })

  ctx.on("credentials/record-updated", (key) => {
    if (String(key) === String(ACCOUNTS_KEY)) void loadAccount()
  })

  // The first snapshot should say "checking", never "not connected", while the
  // credential record is still being read.
  void loadAccount()
}

export const __testing = Object.freeze({
  modelsFromProfile,
  resolvedProfile,
  marvisView,
  createMarvisUi,
  accountIdOf,
  accountsOf,
  accountsGrant,
  isFailoverFailure,
  isAuthFailure,
  isRiskFailure,
  isQuotaFailure,
  isRateLimitFailure,
  quotaUsageText,
  quotaSummaryText,
  chooseSessionOrder,
  DEFAULT_COMPAT,
  ACCOUNTS_KEY,
  MODELS_KEY,
  SESSION_KEY,
})
