// Marvis 上游协议 —— 请求头与签名
//
// ⚠ 本文件的请求形状按 2026-12 直打上游的实测版本固定：
//     · Marvis-Scene = agent_chat（实测 chat 会被上游路由到 deepseek-v4-flash-volcengine）
//     · Ual-Access-Login-Type = 6（客户端登录态；账号自己的 loginType 可覆盖）
//     · Ual-Access-MarvisExt 只放 8 个键，字母序、紧凑 JSON：
//         clientPlatformVersion / clientVersion / guid / nonce / originOpenID /
//         qimei36 / reqScene / uskey
//     · busInfo 七段，model= 用槽位名；uskey 由 Beacon SDK 按这份 busInfo 现签
//     · UA 用 Marvis agent 自己的 AsyncOpenAI/Python 2.32.0
//
// 两个上游，两套鉴权，**不要混**：
//   /v1/chat/completions  模型网关 → Ual-Access-* + Ual-Access-MarvisExt（uskey）。**不要签名**。
//   /v3/*                 业务接口 → 要 md5(query + timestamp + accessKey + nonce) 签名。
//
// 把 UAL 签名头加到模型网关上是**错**的：会从 403 风控变成 401 登录态过期（实测）。

import { createHash, randomUUID } from "node:crypto"
import { ACCESS_KEY, BUSINESS_ID, CLIENT, BROWSER_UA, DEFAULT_MODEL } from "../context.mjs"
import { getUskey, qimei36Of, clientVersion } from "./fingerprint.mjs"

/** 2026-12-19 实测：agent_chat 不会降级；chat 会回 deepseek-v4-flash-volcengine */
const SCENE = "agent_chat"
const AGENT_TAG = "main"
/** 客户端登录态的类型码。QQ/微信 OAuth 账号会在 metadata 里带 1/2，由调用方覆盖 */
const CLIENT_LOGIN_TYPE = "6"

function hex32() {
  return randomUUID().replace(/-/g, "")
}

/**
 * 本次请求的 Marvis 上下文。
 *
 * 每次调用都生成新的 conv / resp / nonce；同一请求内 busInfo 与 Marvis-* 头共用这一份，
 * 不能中途再生成第二套，否则 uskey 与头对不上。
 *
 * @param {{ openid?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string, responseId?: string, nonce?: string, loginType?: string }} [opts]
 * @returns {{ agentTag: string, scene: string, model: string, conversationId: string, responseId: string, nonce: string, loginType: string, busInfo: string }}
 */
export function requestIdentity(acct, opts = {}) {
  const agentTag = opts.agentTag || process.env.MARVIS_AGENT_TAG || AGENT_TAG
  const scene = opts.scene || process.env.MARVIS_SCENE || SCENE
  const model = opts.model || DEFAULT_MODEL
  const conversationId = opts.conversationId || `conv_${hex32()}`
  const responseId = opts.responseId || `resp_${hex32()}`
  const nonce = opts.nonce || randomUUID()
  const loginType = String(opts.loginType || process.env.MARVIS_LOGIN_TYPE || CLIENT_LOGIN_TYPE)
  const busInfo = [
    `marvisAgentTag=${agentTag}`,
    `marvisConversationID=${conversationId}`,
    `marvisResponseID=${responseId}`,
    `marvisScene=${scene}`,
    `model=${model}`,
    `nonce=${nonce}`,
    `originOpenID=${acct?.openid ?? ""}`,
  ].join("&")
  return { agentTag, scene, model, conversationId, responseId, nonce, loginType, busInfo }
}

/**
 * `Ual-Access-MarvisExt` —— single 实测可用的 8 段形状。
 *
 * ⚠ 不要加 osVersion / taskType / clientPlatform / isIoa / subScene：
 *   single 用 8 段能过，fix 0.2.58 用 11 段失败 —— 字段集本身就是被校验的形状。
 * ⚠ JSON 必须紧凑（不能有空格），键按字母序；服务端按原文字符串校验。
 *
 * @param {{ guid?: string, openid?: string }} acct
 * @param {{ busInfo: string, nonce: string, loginType?: string }} identity
 * @returns {Promise<string>}
 */
export async function marvisExt(acct, identity) {
  const version = clientVersion()
  const uskey = await getUskey(identity.busInfo, version, {
    guid: acct?.guid ?? "",
    login_openid: acct?.openid ?? "",
    login_type: identity.loginType ?? "6",
  })
  return JSON.stringify({
    clientPlatformVersion: version,
    clientVersion: version,
    guid: acct?.guid ?? "",
    nonce: identity.nonce,
    originOpenID: acct?.openid ?? "",
    qimei36: qimei36Of(acct?.openid ?? ""),
    reqScene: 1,
    uskey,
  })
}

/**
 * 模型网关的完整请求头（字段集与 single 的 marvisHeaders 一致）。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ scene?: string, agentTag?: string, model?: string, conversationId?: string, responseId?: string, nonce?: string, loginType?: string }} [opts]
 * @returns {Promise<Record<string, string>>}
 */
export async function llmHeaders(acct, opts = {}) {
  const identity = requestIdentity(acct, opts)
  const ext = await marvisExt(acct, identity)
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLIENT,
    "X-Stainless-Lang": "python",
    "X-Stainless-Package-Version": "2.32.0",
    "X-Stainless-OS": "Windows",
    "X-Stainless-Arch": "other:amd64",
    "X-Stainless-Runtime": "CPython",
    "X-Stainless-Runtime-Version": "3.11.9",
    "X-Stainless-Async": "async:asyncio",
    "X-Stainless-Retry-Count": "0",
    Authorization: "Bearer placeholder",
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": identity.loginType,
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Requestid": identity.responseId,
    "Marvis-AgentTag": identity.agentTag,
    "Marvis-Conversation-ID": identity.conversationId,
    "Marvis-Response-ID": identity.responseId,
    "Marvis-Scene": identity.scene,
    "Marvis-Model-Level": "1",
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
}

/**
 * `/v3/*` 业务接口的签名。
 *
 * 逆向自 Marvis 主进程：`md5(query + timestamp + accessKey + nonce)`，
 * accessKey 硬编码在渲染层（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`）。
 *
 * @param {string} query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 * @param {string} timestamp 毫秒时间戳
 * @param {string} nonce 4 位随机数
 * @returns {string} 32 位小写 hex
 */
export function ualSignature(query, timestamp, nonce) {
  return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex")
}

/**
 * `/v3/*` 业务接口的完整请求头。
 *
 * @param {{ openid: string, accessToken: string, guid: string, loginType?: string }} acct
 * @param {{ query: string, method?: string }} opts
 * @returns {Record<string, string>}
 */
export function businessHeaders(acct, { query, method = "GET" }) {
  const timestamp = String(Date.now())
  const nonce = String(1000 + Math.floor(Math.random() * 9000))
  return {
    Accept: "*/*",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": BROWSER_UA,
    "Ual-Access-Businessid": BUSINESS_ID,
    "Ual-Access-Timestamp": timestamp,
    "Ual-Access-Nonce": nonce,
    "Ual-Access-Signature": ualSignature(query, timestamp, nonce),
    "Ual-Access-Guid": acct.guid ?? "",
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": acct.loginType ?? CLIENT_LOGIN_TYPE,
    "Ual-Access-Openid": acct.openid,
  }
}
