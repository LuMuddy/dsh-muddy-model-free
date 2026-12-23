// Marvis 文生图 —— A2A 协议（capabilityId = vedas.image）
//
// 两段式：SendStreamingMessage 提交（SSE 里先回 task.id）→ GetTask 轮询到 COMPLETED
// → 带鉴权头下载产物（相对路径 /artifacts/…）。
//
// 协议要点：
//   · 端点是 /marvis-vedas-image/rpc，JSON-RPC 2.0；不走 /v1/chat/completions
//   · 鉴权与模型网关同一套 Ual-Access-* 头（Openid / Access-Token / Login-Type / Guid）
//   · 这条链路不校验 Ual-Access-MarvisExt，不需要现签 uskey
//   · 实测 512×512 约 50 秒出图，尺寸越大越慢
//   · 尺寸只能靠提示词里的文字说明（上游按「尺寸 WxH」出图）
//   · 产物 URL 自带 ?version=N，原样拼上 IMAGE_BASE 下载，不要自己改 version

import { randomBytes, randomUUID } from "node:crypto"
import { BASE, CLIENT } from "../context.mjs"

/** 图像服务基地址（与模型网关同域） */
const IMAGE_BASE = `${BASE}/marvis-vedas-image`
/** JSON-RPC 端点：提交与轮询都打这里 */
const IMAGE_RPC = `${IMAGE_BASE}/rpc`

/**
 * 轮询节奏：首查 2 秒后，之后每 4 秒。
 *
 * 总时长上限 15 分钟：magpie 自己的「图像生成超时」默认 5 分钟（settings.imageTimeout
 * 可设 1~60 分钟），到点它会 abort 这次请求（init.signal → AbortError），我们跟着停就行；
 * 这里留 15 分钟是为了用户把 magpie 的超时调大时我们也跟着等，而不是先自己放弃。
 */
const POLL_FIRST_MS = 2_000
const POLL_EVERY_MS = 4_000
const POLL_DEADLINE_MS = 900_000

/**
 * 文生图失败。`status` 由调用方转成 HTTP 状态：
 *   · 400 / 422 —— 请求本身不对（缺 prompt、尺寸非法）
 *   · 429 —— 额度用完（quota_exhausted），交给宿主换账号
 *   · 403 —— 风控 / 内容过滤（与对话路径口径一致）
 *   · 502 —— 上游任务失败 / 超时 / 网络错，交给宿主重试或换 provider
 */
export class ImageError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {string} [signIn]
   */
  constructor(status, code, message, signIn) {
    super(message)
    this.name = "ImageError"
    this.status = status
    this.code = code
    /** 非空时 loader 会带上 X-Magpie-Sign-In（"expired" 让宿主把这个账号标为登录失效） */
    if (signIn) this.signIn = signIn
  }
}

/**
 * 把上游 HTTP 状态 + 响应文本分成宿主看得懂的信号（与对话路径的错误分流口径一致）。
 *
 *   · 402 / 3000001「token 不足」→ 429 quota_exhausted：宿主换下一个账号。
 *   · 401 / 4100403 → 401 + signIn=expired：宿主只把这个账号标为登录失效。
 *   · 403 + 4100404（风控）→ 403 risk_blocked：fail-fast，不重试（与对话路径一致）。
 *   · 403 + 4100406（非法请求）→ 403 content_filtered 透传。
 *   · 其它 4xx 原样透传；5xx → 502。
 *
 * @param {number} status
 * @param {string} text
 * @returns {ImageError}
 */
export function classifyImageFailure(status, text) {
  const body = String(text ?? "")
  if (status === 402 || /3000001|token\s*不足|额度不足/i.test(body)) {
    return new ImageError(429, "quota_exhausted", "这个 Marvis 账号今天的令牌额度已用完（上游 402 / 3000001），交给宿主换下一个账号。")
  }
  if (status === 401 || /4100403|登录态过期/.test(body)) {
    return new ImageError(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", "expired")
  }
  if (status === 403 && /4100404|风控/.test(body)) {
    return new ImageError(403, "risk_blocked", "上游风控拦截（4100404）：这是 Marvis 按设备指纹 / 出口 / 账号累计判定的风控，已按 fail-fast 处理，不自动重试。请先停用并等待冷却。")
  }
  if (status === 403 && /非法请求|permission_error|4100406/i.test(body)) {
    return new ImageError(403, "content_filtered", `上游判定内容违规（4100406）：${body.slice(0, 200)}`)
  }
  if (status >= 400 && status < 500) {
    return new ImageError(status, "image_submit_failed", `提交生图任务失败（HTTP ${status}）：${body.slice(0, 200)}`)
  }
  return new ImageError(502, "image_submit_failed", `提交生图任务失败（HTTP ${status}）：${body.slice(0, 200)}`)
}

/**
 * 把 OpenAI 的 size 写成「1024x768」这种上游能读的文本。
 * 非正方形成立；"auto"/空 → 不给尺寸，让上游自己定。
 *
 * @param {unknown} size
 * @returns {{ text: string, width?: number, height?: number }}
 */
export function parseImageSize(size) {
  const raw = String(size ?? "").trim().toLowerCase().replace(/[×*]/g, "x").replace(/\s+/g, "")
  if (!raw || raw === "auto") return { text: "" }
  const m = /^(\d{2,4})x(\d{2,4})$/.exec(raw)
  if (!m) return { text: "" }
  const width = Number(m[1])
  const height = Number(m[2])
  if (!width || !height) return { text: "" }
  return { text: `${width}x${height}`, width, height }
}

/**
 * 拼最后发给上游的文字：用户提示词原样放前面 + 一行「输出要求」。
 * 实测把 width/height 塞 metadata 不起作用，上游只认文字里出现的「尺寸 WxH」。
 *
 * @param {string} prompt
 * @param {unknown} size
 * @param {number} [count]
 * @returns {string}
 */
export function buildImagePrompt(prompt, size, count = 1) {
  const text = String(prompt ?? "").trim()
  const dims = parseImageSize(size)
  const lines = [text]
  const ask = []
  if (dims.text) ask.push(`尺寸 ${dims.text}`)
  ask.push(`只生成 ${Math.max(1, count)} 张`)
  ask.push("格式 PNG")
  lines.push("", "输出要求：" + ask.join("，") + "。")
  return lines.join("\n")
}

/**
 * 这一组请求的头（提交用 SSE；轮询用 JSON；下载用通配 Accept）。
 *
 * @param {{ openid: string, accessToken: string, guid?: string, loginType?: string }} acct
 * @param {string} conversationId
 * @param {"sse"|"json"|"raw"} mode
 */
function imageHeaders(acct, conversationId, mode) {
  const loginType =
    acct.loginType === "WX" ? "2" : acct.loginType === "QC" ? "1" : String(acct.loginType || "1")
  const headers = {
    "A2A-Version": "1.0",
    "User-Agent": CLIENT,
    "Ual-Access-Openid": acct.openid,
    "Ual-Access-Access-Token": acct.accessToken,
    "Ual-Access-Login-Type": loginType,
    "Ual-Access-Guid": acct.guid ?? "",
    "Marvis-AgentTag": "file-agent",
    "Marvis-Conversation-ID": conversationId,
    "Marvis-Scene": "tool:dispatch_task",
    "Marvis-Protocol-Version": "1000",
    "Ual-Access-Requestid": "resp_" + randomBytes(16).toString("hex"),
  }
  if (mode === "sse") {
    headers.Accept = "text/event-stream"
    headers["Content-Type"] = "application/json"
  } else if (mode === "json") {
    headers.Accept = "application/json"
    headers["Content-Type"] = "application/json"
  } else {
    headers.Accept = "*/*"
  }
  return headers
}

/** 新会话 id（提交与轮询共用同一个值） */
function newConversationId() {
  return "conv_" + randomBytes(16).toString("hex")
}

/**
 * 从 SSE 响应体里读任务 id。
 * 只解析 `data:` 行；流里出现 task.id 就立刻停 —— 后面的状态更新对提交阶段没用。
 *
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readTaskIdFromSse(response) {
  if (!response.body) throw new ImageError(502, "image_upstream_error", "上游响应没有 body")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let taskId = ""
  try {
    while (!taskId) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let cut = buffer.indexOf("\n")
      while (cut >= 0) {
        const line = buffer.slice(0, cut).trim()
        buffer = buffer.slice(cut + 1)
        cut = buffer.indexOf("\n")
        if (!line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") continue
        let frame = null
        try {
          frame = JSON.parse(payload)
        } catch {
          continue
        }
        const id = frame?.result?.task?.id
        if (typeof id === "string" && id) {
          taskId = id
          break
        }
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 取消失败不影响结果 */
    }
  }
  if (!taskId) throw new ImageError(502, "image_submit_failed", "上游 SSE 里没有任务 id")
  return taskId
}

/** 提交一次生图任务，返回 taskId */
async function submitTask(acct, conversationId, promptText, signal) {
  const body = {
    jsonrpc: "2.0",
    id: randomUUID(),
    method: "SendStreamingMessage",
    params: {
      message: {
        messageId: "msg_" + randomBytes(6).toString("hex") + "_" + randomBytes(6).toString("hex"),
        contextId: "sa_" + randomBytes(6).toString("hex") + "_" + randomBytes(5).toString("hex"),
        role: "ROLE_USER",
        parts: [{ text: promptText }],
      },
      configuration: {},
      metadata: { capabilityId: "vedas.image" },
    },
  }
  let response
  try {
    response = await fetch(IMAGE_RPC, {
      method: "POST",
      headers: imageHeaders(acct, conversationId, "sse"),
      body: JSON.stringify(body),
      signal,
    })
  } catch (err) {
    if (err?.name === "AbortError") throw err
    throw new ImageError(502, "image_submit_failed", `连不上文生图服务：${err?.message ?? err}`)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw classifyImageFailure(response.status, text)
  }
  return readTaskIdFromSse(response)
}

/** 可被 AbortSignal 取消的等待 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

/**
 * 轮询 GetTask，直到 COMPLETED / FAILED / 超时。
 * 返回产物 URL（相对路径，形如 /artifacts/xxx?version=N）。
 *
 * @returns {Promise<string[]>}
 */
async function waitForArtifacts(acct, conversationId, taskId, signal) {
  const started = Date.now()
  let wait = POLL_FIRST_MS
  for (;;) {
    await sleep(wait, signal)
    wait = POLL_EVERY_MS
    const response = await fetch(IMAGE_RPC, {
      method: "POST",
      headers: imageHeaders(acct, conversationId, "json"),
      body: JSON.stringify({ jsonrpc: "2.0", id: "poll", method: "GetTask", params: { id: taskId } }),
      signal,
    }).catch((err) => {
      if (err?.name === "AbortError") throw err
      return null
    })
    if (response && !response.ok) {
      const text = await response.text().catch(() => "")
      if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429) {
        throw classifyImageFailure(response.status, text)
      }
    }
    if (response && response.ok) {
      const frame = await response.json().catch(() => null)
      const state = String(frame?.result?.status?.state ?? "").toUpperCase()
      if (state.includes("COMPLETED")) {
        const urls = (frame?.result?.artifacts ?? [])
          .flatMap((artifact) => (artifact.parts ?? []).map((part) => part.url))
          .filter((url) => typeof url === "string" && url)
        if (urls.length) return urls
        throw new ImageError(502, "image_empty_result", "上游说完成了，但产物里没有图片地址")
      }
      if (state.includes("FAILED") || state.includes("CANCEL")) {
        const detail =
          (frame?.result?.status?.message?.parts ?? []).map((part) => part.text).filter(Boolean).join(" ") ||
          state
        // 任务 FAILED 的说明里偶尔也带着额度/风控的字样：能认出来就按那套分流，
        // 认不出来就是普通的上游失败（502，不是账号问题）
        if (/3000001|token\s*不足|额度不足/.test(detail)) {
          throw new ImageError(429, "quota_exhausted", `这个 Marvis 账号今天的令牌额度已用完：${detail.slice(0, 200)}`)
        }
        if (/4100404|风控/.test(detail)) {
          throw new ImageError(403, "risk_blocked", `文生图被上游风控（4100404）：${detail.slice(0, 200)}`)
        }
        throw new ImageError(502, "image_task_failed", `上游生图任务失败：${detail.slice(0, 200)}`)
      }
    }
    if (Date.now() - started > POLL_DEADLINE_MS) {
      throw new ImageError(504, "image_timeout", `等待生图超时（${Math.round(POLL_DEADLINE_MS / 1000)} 秒）`)
    }
  }
}

/** 下载产物 → base64 字符串 */
async function downloadArtifact(acct, conversationId, url, signal) {
  const absolute = url.startsWith("http") ? url : IMAGE_BASE + url
  const response = await fetch(absolute, {
    headers: imageHeaders(acct, conversationId, "raw"),
    signal,
  }).catch((err) => {
    if (err?.name === "AbortError") throw err
    throw new ImageError(502, "image_download_failed", `下载生图结果失败：${err?.message ?? err}`)
  })
  if (!response.ok) {
    throw new ImageError(502, "image_download_failed", `下载生图结果失败（HTTP ${response.status}）`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (!buffer.length) throw new ImageError(502, "image_download_failed", "下载到的是空文件")
  return { base64: buffer.toString("base64"), bytes: buffer.length }
}

/**
 * 生成图片（OpenAI /v1/images/generations 的语义：prompt / size / n）。
 * 返回 `[{ b64_json, bytes }]`；失败抛 {@link ImageError}。
 *
 * @param {{ openid: string, accessToken: string, guid?: string, loginType?: string }} acct
 * @param {{ prompt: string, size?: unknown, n?: number, signal?: AbortSignal }} options
 */
export async function generateImages(acct, { prompt, size, n = 1, signal }) {
  const text = String(prompt ?? "").trim()
  if (!text) throw new ImageError(400, "missing_prompt", "缺少 prompt")
  const count = Math.min(Math.max(Number.parseInt(String(n ?? 1), 10) || 1, 1), 4)
  const results = []
  for (let i = 0; i < count; i += 1) {
    const conversationId = newConversationId()
    const taskId = await submitTask(acct, conversationId, buildImagePrompt(text, size, 1), signal)
    const urls = await waitForArtifacts(acct, conversationId, taskId, signal)
    const image = await downloadArtifact(acct, conversationId, urls[0], signal)
    results.push(image)
  }
  return results
}
