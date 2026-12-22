import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { loaderHook } from "../src/hooks/loader.mjs"

const OPENID = "openid-loader-status-test"

async function loaderFor() {
  process.env.MARVIS_QIMEI_CACHE = join(mkdtempSync(join(tmpdir(), "dsh-loader-qimei-")), "cache.json")
  writeFileSync(process.env.MARVIS_QIMEI_CACHE, JSON.stringify({
    [OPENID]: { qimei36: "a".repeat(36) },
  }))
  const transport = await loaderHook({ magpie: { option: () => false } }, {})(
    async () => ({ access: "tok", uid: OPENID, metadata: { openid: OPENID, guid: "guid", loginType: "1" } }),
  )
  return transport
}

function requestBody() {
  return JSON.stringify({
    model: "main-auto",
    messages: [
      { role: "system", content: "You are an AI agent, powered by DeepSeek Harness." },
      { role: "user", content: "hi" },
    ],
  })
}

async function callLoader(transport, status, body) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => String(url).includes("/chat/completions")
    ? new Response(body, { status, headers: { "content-type": "application/json" } })
    : originalFetch(url, init)
  try {
    const response = await transport.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      body: requestBody(),
      headers: {},
    })
    return { status: response.status, json: await response.json() }
  } finally {
    globalThis.fetch = originalFetch
  }
}

// DSH 的 dsh-llm-pi-ai 会把任何 401/403 归为 AUTH，聊天界面显示固定文案
// 「API 密钥无效」并清空 message。插件自己造的错误因此必须避开 401/403。
const cases = [
  ["4100404 风控 → 400 risk_blocked", 403, JSON.stringify({ code: 4100404, msg: "请求被风控拦截" }), "risk_blocked"],
  ["403 非法请求 → 400 content_filtered", 403, JSON.stringify({ msg: "非法请求" }), "content_filtered"],
  ["其它 403 → 400 upstream_forbidden", 403, JSON.stringify({ msg: "unexpected" }), "upstream_forbidden"],
  ["登录态过期 → 400 sign_in_expired", 401, JSON.stringify({ code: 4100403, msg: "登录态过期" }), "sign_in_expired"],
]

for (const [name, status, body, expectedCode] of cases) {
  test(`loader: ${name}`, async () => {
    const transport = await loaderFor()
    const result = await callLoader(transport, status, body)
    assert.equal(result.status, 400)
    assert.equal(result.json.error.code, expectedCode)
  })
}

test("loader: text-only content blocks are flattened to a string like magpie", async () => {
  const transport = await loaderFor()
  const originalFetch = globalThis.fetch
  let seen
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      seen = JSON.parse(init.body)
      return new Response(JSON.stringify({ code: 4100403, msg: "x" }), { status: 401, headers: { "content-type": "application/json" } })
    }
    return originalFetch(url, init)
  }
  try {
    await transport.fetch("https://yybadaccess.3g.qq.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "main-auto",
        messages: [{ role: "user", content: [{ type: "text", text: "你" }, { type: "text", text: "好" }] }],
      }),
      headers: {},
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(seen.messages[0].content, "你\n好")
})
