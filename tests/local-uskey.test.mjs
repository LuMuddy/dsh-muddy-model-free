import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"

import { mintUskey, selftest, buildTlv, buildStream, buildPayload } from "../src/fingerprint/local-uskey.mjs"

const QIMEI = "ae4d11adae8bf584ed1aed8730001911ac06"
const BUS = "marvisAgentTag=main&marvisConversationID=11111111-1111-1111-1111-111111111111&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222&marvisScene=agent_chat&model=main-auto&nonce=33333333-3333-3333-3333-333333333333&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1"

test("selftest：固定输入的 uskey（504 字符）", () => {
  const uskey = selftest()
  assert.equal(uskey.length, 504)
  assert.equal(createHash("sha256").update(uskey).digest("hex"), "4e5ebeef6e609065ed780585b9d6718f0d79b38e10310740608d30635c675eee")
})

test("mintUskey：同一组输入确定（同 opts）且对 busInfo 敏感", () => {
  const opts = {
    nowMs: 1794924501000,
    anchorSec: 1794924501,
    dev18: Buffer.from("00112233445566778899aabbccddeeff0011", "hex"),
    rnd8: Buffer.from("0102030405060708", "hex"),
    blob: Buffer.from("179492450109739ef1cc1bc86f3100", "hex").subarray(0, 15),
  }
  const a = mintUskey(QIMEI, BUS, opts)
  const b = mintUskey(QIMEI, BUS, opts)
  const c = mintUskey(QIMEI, BUS.replace("main-auto", "deepseek-v4.1-flash-external"), opts)
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(a.length, 504)
})

test("buildTlv：320 字节 + 长度字段 + 两处 qimei36", () => {
  const qb = Buffer.from(QIMEI, "hex")
  const tlv = buildTlv(BUS, QIMEI, { nowMs: 1794924501000, anchorSec: 1794924501 })
  assert.equal(tlv.length, 320)
  assert.equal(tlv.readUInt16BE(0), 318)
  assert.ok(tlv.indexOf(qb) > 0)
  assert.ok(tlv.indexOf(qb, tlv.indexOf(qb) + 1) > 0)
})

test("buildStream/buildPayload：stream 336 字节，payload 与 stream 等长", () => {
  const tlv = buildTlv(BUS, QIMEI, { nowMs: 1794924501000, anchorSec: 1794924501 })
  const stream = buildStream(tlv, { head8: Buffer.alloc(8), flag: 0x5a })
  assert.equal(stream.length, 336)
  const payload = buildPayload(stream, Buffer.alloc(18, 7))
  assert.equal(payload.length, 336)
})
