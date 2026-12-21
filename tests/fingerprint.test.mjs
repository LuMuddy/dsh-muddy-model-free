import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getUskey, qimei36Of } from "../src/marvis/fingerprint.mjs"

test("getUskey：走内置纯 JS 设备指纹（qimei 缓存命中）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-marvis-fingerprint-test-"))
  const cache = join(dir, "marvis-qimei-cache.json")
  const openid = "test-openid"
  const qimei = "a0958967138a7a6a2cc662d830001001ac12"
  writeFileSync(cache, JSON.stringify({ [openid]: { qimei36: qimei, at: new Date().toISOString() } }))
  const old = process.env.MARVIS_QIMEI_CACHE
  try {
    process.env.MARVIS_QIMEI_CACHE = cache
    const bus = "marvisAgentTag=main&marvisConversationID=conv_test&marvisResponseID=resp_test&marvisScene=chat&model=deepseek-v4.1-flash-external&nonce=11111111-1111-1111-1111-111111111111&originOpenID=" + openid
    const ticket = await getUskey(bus, "1.60.3700.78", { login_openid: openid, guid: "test-guid" })
    assert.equal(ticket.length, 504)
    assert.equal(qimei36Of(openid), qimei)
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI_CACHE
    else process.env.MARVIS_QIMEI_CACHE = old
    rmSync(dir, { recursive: true, force: true })
  }
})

test("qimei36Of：MARVIS_QIMEI36 环境变量优先", () => {
  const old = process.env.MARVIS_QIMEI36
  try {
    process.env.MARVIS_QIMEI36 = "ABCDEF0123456789ABCDEF0123456789ABCD"
    assert.equal(qimei36Of("any-openid"), "abcdef0123456789abcdef0123456789abcd")
  } finally {
    if (old === undefined) delete process.env.MARVIS_QIMEI36
    else process.env.MARVIS_QIMEI36 = old
  }
})
