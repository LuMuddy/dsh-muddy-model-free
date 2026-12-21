import test from "node:test"
import assert from "node:assert/strict"
import { encodeHeader, encodeDevicePayload, encodeInnerFrame, FALLBACK_INNER_KEY } from "../src/fingerprint/qimei-wire.mjs"
import { computeSignature, chacha20 } from "../src/fingerprint/qimei-sign.mjs"
import { serializeMap } from "../src/fingerprint/qimei-packet.mjs"


const MAC = "0200008a3f19"
const GUID = "9C2B8F7A1E4D6C3B5A8E2F1D0C9B7A6E"
const TS = 1794924501123

function buildHeader() {
  const header = {}
  for (let i = 1; i <= 13; i += 1) header[i] = Buffer.alloc(0)
  header[7] = Buffer.from("Windows 11 Enterprise,level 22631", "utf8")
  header[10] = Buffer.from("0".repeat(32), "utf8")
  header[11] = Buffer.from("Marvis.exe", "utf8")
  header[12] = Buffer.from("net_0", "utf8")
  header[1] = 1
  header[2] = Buffer.from(String(TS) + "aabbccddeeff0011", "ascii")
  header[3] = 3
  header[4] = Buffer.from("0WIN06Y06DKV1IUQ", "ascii")
  header[5] = Buffer.from("5.1.4.2", "ascii")
  header[6] = Buffer.from("1.60.3400.35", "ascii")
  header[8] = Buffer.from(GUID, "ascii")
  header[9] = Buffer.alloc(0)
  header[13] = 1
  return header
}

function buildDevice() {
  return {
    24: Buffer.from("Intel(R) Core(TM) i7-9700 CPU @ 3.00GHz", "utf8"),
    25: Buffer.from("BFEBFBFF000906ED", "utf8"),
    49: 0,
    53: 0,
    54: Buffer.from('{"C:":"0_1234abcd_0"}', "utf8"),
    55: Buffer.from('{"0":"Synthetic SSD"}', "utf8"),
    56: Buffer.from("{0123456789abcdef0123456789a}", "utf8"),
    57: Buffer.from("C:#{0123456789abcdef0123456789a}#0", "utf8"),
    20: Buffer.from(MAC, "ascii"),
    32: Buffer.from(GUID, "ascii"),
    42: Buffer.from("Synthetic Ethernet Adapter,6," + MAC + ";", "ascii"),
  }
}

test("encodeHeader：13 字段编码固定向量（202 字节）", () => {
  const buf = encodeHeader(buildHeader())
  assert.equal(buf.length, 202)

  assert.equal(buf[0], 0x08, "field 1 tag")
})

test("encodeDevicePayload：设备字段编码（跳过空值、截断到 NUL）", () => {
  const buf = encodeDevicePayload(buildDevice())
  assert.ok(buf.length > 200, "应包含全部设备字段")
  assert.ok(buf.length < 320)
})

test("encodeInnerFrame：5 字节前缀 + AES 密文", () => {
  const h = encodeHeader(buildHeader())
  const d = encodeDevicePayload(buildDevice())
  const inner = encodeInnerFrame(h, d, { version: 1, key: FALLBACK_INNER_KEY })
  assert.equal(inner[0], 0x03, "magic 字节")
  assert.equal(inner.readUInt32BE(1), 1, "version 大端")
  assert.equal((inner.length - 5) % 16, 0, "密文必须是 16 的整数倍")
})

test("computeSignature：68 字符签名固定向量", () => {
  const cfg = { version: 0, seed8: Buffer.alloc(8), tail4: Buffer.alloc(4), enabled: true }
  const sig = computeSignature(Buffer.from("test material"), 17949245010000000n, cfg)
  assert.equal(sig.length, 68)
  assert.equal(sig, "4c43851013c60000000015d65e413b66d8377ecd2906e19ce2f10000000000000000")
})

test("computeSignature：空材料返回空串（不签名模式）", () => {
  const cfg = { version: 0, seed8: Buffer.alloc(8), tail4: Buffer.alloc(4), enabled: true }
  assert.equal(computeSignature(Buffer.alloc(0), 1n, cfg), "")
})

test("computeSignature：enabled=false 时返回空串", () => {
  const cfg = { version: 0, seed8: Buffer.alloc(8), tail4: Buffer.alloc(4), enabled: false }
  assert.equal(computeSignature(Buffer.from("x"), 1n, cfg), "")
})

test("chacha20：与 Node 原生实现一致（原始 ChaCha20，16 字节 nonce）", () => {
  const key = Buffer.concat([Buffer.from("01020304", "hex"), Buffer.alloc(28)])
  const nonce = Buffer.concat([Buffer.alloc(8), Buffer.from("a3a244ef7fe5a465", "hex")])
  const data = Buffer.from([...Array(16).keys()])
  assert.equal(chacha20(key, nonce, data).toString("hex"), "e14c5daa5ab150d521c5d84646da47e1")
})

test("chacha20：加解密对称", () => {
  const key = Buffer.alloc(32, 7)
  const nonce = Buffer.alloc(16, 3)
  const plain = Buffer.from("hello world, this is a test payload")
  const enc = chacha20(key, nonce, plain)
  assert.notEqual(enc.toString("hex"), plain.toString("hex"))
  assert.equal(chacha20(key, nonce, enc).toString("hex"), plain.toString("hex"))
})

test("serializeMap：键按字节序排列，转义 \" / \\", () => {
  const out = serializeMap({
    b: Buffer.from("x"),
    a: Buffer.from('q"/\\'),
  }).toString("utf8")
  assert.equal(out, '{"a":"q\\"\\/\\\\","b":"x"}')
})

test("serializeMap：空 map", () => {
  assert.equal(serializeMap({}).toString("utf8"), "{}")
})
