// Generic host half for the "免费模型" settings page. A provider module supplies a
// snapshot for its group and handles the actions the page sends back. The hub
// owns the shared HTTP surface, so adding another 运营商 does not mean adding
// another page or another set of browser routes.

import { credentialKey } from "@deepseek-ai/dsh-credentials"

/** Credential-record scope for this plugin's provider-owned state. */
export const PROVIDER_STORAGE_SCOPE = "dsh-muddy-model-free"

/**
 * Every provider gets the same three per-provider records under this plugin's
 * own credential scope. Future operators call this helper instead of choosing
 * record names themselves.
 */
export function providerStoreKeys(providerId) {
  return {
    accounts: credentialKey(PROVIDER_STORAGE_SCOPE, `${providerId}-accounts`),
    modelSelection: credentialKey(PROVIDER_STORAGE_SCOPE, `${providerId}-model-selection`),
    sessionAccounts: credentialKey(PROVIDER_STORAGE_SCOPE, `${providerId}-session-accounts`),
  }
}

/**
 * One-way move from the pre-namespaced llm-marvis records to the unified
 * provider layout. Existing new records win; old ones are removed only after
 * the copy or when the new record is already present.
 */
export async function migrateLegacyProviderStore(ctx, providerId) {
  const current = providerStoreKeys(providerId)
  const legacy = {
    accounts: credentialKey("llm-marvis", "accounts"),
    modelSelection: credentialKey("llm-marvis", "model-selection"),
    sessionAccounts: credentialKey("llm-marvis", "session-accounts"),
  }
  for (const field of ["accounts", "modelSelection", "sessionAccounts"]) {
    const old = await ctx.credentials.readRecord(legacy[field])
    if (old === undefined) continue
    const existing = await ctx.credentials.readRecord(current[field])
    if (existing === undefined) {
      await ctx.credentials.modifyRecord(current[field], async (now) => now ?? old)
    }
    await ctx.credentials.deleteRecord(legacy[field])
  }
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

function isLocalRequest(req) {
  const address = req.socket?.remoteAddress
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
  if (!loopback) return false
  const origin = req.headers.origin
  if (!origin) {
    return req.headers["sec-fetch-site"] === "same-origin"
      || /(?:^|\s)@deepseek-ai\/dsh-desktop\/\d/.test(req.headers["user-agent"] ?? "")
  }
  if (origin === "dsh-app://app") return true
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname)
  } catch {
    return false
  }
}

async function readBody(req) {
  let raw = ""
  for await (const chunk of req) {
    raw += chunk.toString()
    if (raw.length > 64 * 1024) throw new Error("请求体过大")
  }
  if (!raw.trim()) return {}
  try {
    const value = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch {
    throw new Error("请求参数格式无效")
  }
}

/**
 * Create the shared "免费模型" provider hub.
 *
 * A provider is:
 *   {
 *     id, title, subtitle?,
 *     snapshot(): Promise<{
 *       phase: 'checking'|'disconnected'|'connecting'|'connected'|'error',
 *       status: LocalizedText, detail?, error?,
 *       accounts?: [{ key, label, meta?, badge?, actions?: Button[] }],
 *       actions?: Button[], models?: [{ id, name?, meta? }], modelsNote?
 *     }>,
 *     action(actionId, { account? }): void|Promise<void>,
 *   }
 *
 * Button: { id, label, variant?: 'primary', confirm?: { title, body, label } }
 * LocalizedText: string | { en: string, [locale: string]: string }.
 */
export function createProviderHub(ctx, { route = "/dsh-muddy-model-free/api" } = {}) {
  const providers = new Map()

  const snapshotAll = async () => {
    const result = []
    for (const provider of providers.values()) {
      try {
        const view = await provider.snapshot()
        result.push({
          id: provider.id,
          title: provider.title,
          ...(provider.subtitle === undefined ? {} : { subtitle: provider.subtitle }),
          ...view,
        })
      } catch (error) {
        result.push({
          id: provider.id,
          title: provider.title,
          ...(provider.subtitle === undefined ? {} : { subtitle: provider.subtitle }),
          phase: "error",
          status: { zh: "读取状态失败", en: "Could not read status" },
          error: String(error?.message ?? error),
          accounts: [],
          actions: [],
        })
      }
    }
    return { providers: result }
  }

  const invoke = async (providerId, actionId, input = {}) => {
    const provider = providers.get(providerId)
    if (!provider) throw new Error(`没有注册运营商：${String(providerId)}`)
    if (typeof actionId !== "string" || !actionId) throw new Error("缺少操作名称")
    return await provider.action(actionId, {
      ...input,
      ...(typeof input.account === "string" && input.account ? { account: input.account } : {}),
      ...(Array.isArray(input.models) ? { models: input.models.filter((model) => typeof model === "string") } : {}),
    })
  }

  ctx.inject(["webServer"], (scope) => {
    scope.effect(() => {
      const removeState = scope.webServer.register({
        kind: "exact",
        path: `${route}/state`,
        handler: async (req, res) => {
          if (req.method !== "GET") return json(res, 405, { ok: false, message: "Method not allowed" })
          if (!isLocalRequest(req)) return json(res, 403, { ok: false, message: "只允许本机 DSH 页面读取" })
          try {
            json(res, 200, { ok: true, ...(await snapshotAll()) })
          } catch (error) {
            json(res, 500, { ok: false, message: String(error?.message ?? error) })
          }
        },
      })
      const removeAction = scope.webServer.register({
        kind: "exact",
        path: `${route}/action`,
        handler: async (req, res) => {
          if (req.method !== "POST") return json(res, 405, { ok: false, message: "Method not allowed" })
          if (!isLocalRequest(req)) return json(res, 403, { ok: false, message: "只允许本机 DSH 页面操作" })
          try {
            const body = await readBody(req)
            if (typeof body.provider !== "string" || typeof body.action !== "string") {
              return json(res, 400, { ok: false, message: "缺少 provider 或 action" })
            }
            await invoke(body.provider, body.action, body)
            json(res, 200, { ok: true })
          } catch (error) {
            json(res, 500, { ok: false, message: String(error?.message ?? error) })
          }
        },
      })
      return () => {
        removeAction?.()
        removeState?.()
      }
    }, "dsh-muddy-model-free: 免费模型 provider API")
  })

  return {
    register(provider) {
      if (!provider || typeof provider.id !== "string" || !provider.id) throw new Error("运营商缺少 id")
      if (providers.has(provider.id)) throw new Error(`运营商已注册：${provider.id}`)
      if (typeof provider.snapshot !== "function" || typeof provider.action !== "function") {
        throw new Error(`运营商 ${provider.id} 缺少 snapshot 或 action`)
      }
      providers.set(provider.id, provider)
      return () => {
        if (providers.get(provider.id) === provider) providers.delete(provider.id)
      }
    },
    state: snapshotAll,
    action: invoke,
  }
}
