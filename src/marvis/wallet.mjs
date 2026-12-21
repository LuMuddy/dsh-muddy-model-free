// Marvis token wallet: per-account consumed / total / available / frozen.
// The request shape matches @zhuweiyou/magpie-marvis's usage hook.

import { BASE } from "../context.mjs"
import { businessHeaders } from "./protocol.mjs"

const WALLET_URL = `${BASE}/v3/marvis_get_wallet`

export async function fetchWallet(account, { signal } = {}) {
  const body = "{}"
  const headers = businessHeaders(
    {
      openid: String(account.openid ?? ""),
      accessToken: String(account.accessToken ?? ""),
      guid: String(account.guid ?? ""),
      loginType: String(account.loginType ?? "1"),
    },
    { query: body, method: "POST" },
  )
  const response = await fetch(WALLET_URL, {
    method: "POST",
    headers,
    body,
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}：${text.slice(0, 160)}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`返回的不是 JSON：${text.slice(0, 160)}`)
  }
  const wallet = json?.data
  if (!wallet) throw new Error(`返回体没有 data：${text.slice(0, 160)}`)
  const total = Number(wallet.total_tokens ?? 0)
  const used = Number(wallet.used_tokens ?? 0)
  const available = Number(wallet.avail_tokens ?? Math.max(0, total - used))
  const frozen = Number(wallet.frozen_tokens ?? 0)
  if (![total, used, available, frozen].every(Number.isFinite)) {
    throw new Error("令牌钱包字段不是有效数字")
  }
  return { total, used, available, frozen }
}
