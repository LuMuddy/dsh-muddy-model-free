// 设备指纹 —— uskey 与 qimei36
//
// 2026-11-17 之后，/v1/chat/completions 会校验 MarvisExt.uskey 是否由官方
// Beacon SDK 按**本次请求的 busInfo** 现算；随机串必 4100404。
//
// 本版固定走内置的纯 JS 算法（src/fingerprint/）：
//   · 纯 JS mintUskey + qimei36 申请，不依赖 native
//   · MARVIS_ALLOW_RANDOM_USKEY=1 时的开发兜底（正式环境会 4100404，默认关闭）

import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const IS_MAC = process.platform === "darwin"
const FINGERPRINT_MODULE = new URL("../fingerprint/index.mjs", import.meta.url).href
const USKEY_BYTES = 376

let fingerprint = null
let fingerprintTried = false
let fingerprintError = ""
let lastQimei36 = ""
/** openid → qimei36（纯 JS 设备指纹按账号隔离） */
const qimeiByOpenid = new Map()
let qimeiCacheLoaded = false

function openidOfBusInfo(busInfo) {
  const m = /(?:^|&)originOpenID=([^&\s]+)/.exec(String(busInfo || ""))
  return m ? m[1] : ""
}

async function loadFingerprint() {
  if (fingerprintTried) return fingerprint
  fingerprintTried = true
  try {
    fingerprint = await import(FINGERPRINT_MODULE)
    return fingerprint
  } catch (err) {
    fingerprintError = `设备指纹模块加载失败：${err?.name ?? "Error"}: ${err?.message ?? err}`
    return null
  }
}

/** qimei36 缓存文件：跟着 magpie 配置目录走 */
function qimeiCacheFile() {
  if (process.env.MARVIS_QIMEI_CACHE) return String(process.env.MARVIS_QIMEI_CACHE)
  const base =
    String(process.env.MAGPIE_CONFIG || "").trim() ||
    (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : "") ||
    join(homedir(), ".config", "magpie")
  return join(base, "marvis-qimei-cache.json")
}

function loadQimeiCache() {
  if (qimeiCacheLoaded) return
  qimeiCacheLoaded = true
  try {
    const data = JSON.parse(readFileSync(qimeiCacheFile(), "utf8"))
    for (const [openid, rec] of Object.entries(data || {})) {
      const q = rec && typeof rec === "object" ? rec.qimei36 : rec
      if (typeof q === "string" && /^[0-9a-f]{36}$/i.test(q)) qimeiByOpenid.set(openid, q.toLowerCase())
    }
  } catch {
    /* 没有缓存文件是正常情况 */
  }
}

function saveQimeiCache() {
  try {
    const data = {}
    for (const [openid, q] of qimeiByOpenid) data[openid] = { qimei36: q, at: new Date().toISOString() }
    const file = qimeiCacheFile()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    /* 写不进去就算了 */
  }
}

/**
 * 纯 JS 出票：openid 派生固定 MAC → 申请 qimei36（按 openid 缓存）→ mintUskey。
 * 第一次 600ms 左右，之后 1ms；qimei36 落盘，重启不重申请。
 *
 * @param {string} busInfo
 * @param {{ login_openid?: string }} account
 * @returns {Promise<string>} 失败返回空串；具体错误在 fingerprintError 里
 */
async function fingerprintUskey(busInfo, account = {}) {
  const mod = await loadFingerprint()
  if (!mod) return ""
  const openid = String(account.login_openid ?? "").trim() || openidOfBusInfo(busInfo)
  if (!openid) {
    fingerprintError = "纯 JS 出票失败：没有 originOpenID"
    return ""
  }

  loadQimeiCache()
  let qimei36 = qimeiByOpenid.get(openid) || ""
  if (!qimei36) {
    const config = typeof mod.qimeiConfig === "function" ? mod.qimeiConfig() : null
    if (!config) throw new Error("qimei-default.json 读取失败")
    const generated = await mod.generateQimei(mod.macForOpenid(openid), config)
    qimei36 = String(generated?.qimei36 ?? "").trim().toLowerCase()
    if (!/^[0-9a-f]{36}$/.test(qimei36)) throw new Error(`qimei36 不合法：${qimei36}`)
    qimeiByOpenid.set(openid, qimei36)
    saveQimeiCache()
  }

  const ticket = String(mod.mintUskey(qimei36, busInfo) ?? "").trim()
  if (!ticket) throw new Error("mintUskey 返回空")
  lastQimei36 = qimei36
  fingerprintError = ""
  return ticket
}

function warn(message) {
  try {
    console.warn(`[marvis-fingerprint] ${message}`)
  } catch {
    /* 日志失败不影响请求 */
  }
}

/**
 * 按请求上下文出票。
 *
 * @param {string} busInfo
 * @param {string} appVersion
 * @param {{ guid?: string, login_openid?: string, login_type?: string }} [account]
 * @returns {Promise<string>}
 */
export async function getUskey(busInfo, appVersion, account = {}) {
  if (!busInfo) throw new Error("getUskey 需要 busInfo")

  try {
    const ticket = await fingerprintUskey(busInfo, account)
    if (ticket) return ticket
  } catch (err) {
    fingerprintError = `纯 JS 算法出票失败：${err?.message ?? err}`
    warn(fingerprintError)
  }

  if (process.env.MARVIS_ALLOW_RANDOM_USKEY === "1") {
    warn(`纯 JS 算法出票失败，使用随机 uskey；上游会 4100404。`)
    return localUskey()
  }

  throw new Error(`Marvis 设备指纹出票失败（纯 JS 算法）：${fingerprintError || "未知原因"}。`)
}

/** 设备 qimei36：MARVIS_QIMEI36 → 纯 JS 缓存 */
export function qimei36Of(openid = "") {
  const env = String(process.env.MARVIS_QIMEI36 || "").trim()
  if (/^[0-9a-f]{36,40}$/i.test(env)) return env.toLowerCase()
  loadQimeiCache()
  if (openid) {
    const cached = qimeiByOpenid.get(String(openid))
    if (cached) return cached
  }
  if (lastQimei36) return lastQimei36
  return ""
}

/** 客户端版本（写进 MarvisExt 的 clientVersion / clientPlatformVersion） */
export function clientVersion() {
  const env = String(process.env.MARVIS_CLIENT_VERSION || "").trim()
  if (env) return env
  return IS_MAC ? "1.60.3111" : "1.60.3700.78"
}

/** 本地随机 uskey —— 只用于开发兜底（正式环境必 4100404） */
export function localUskey() {
  return randomBytes(USKEY_BYTES).toString("base64")
}
