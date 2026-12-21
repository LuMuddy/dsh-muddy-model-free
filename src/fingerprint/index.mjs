import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export { mintUskey, buildTlv, buildStream, buildPayload, selftest } from "./local-uskey.mjs"
export { generateQimei } from "./qimei-client.mjs"

export function macForOpenid(openid) {
  const digest = createHash("sha256").update("marvis-local-mac:" + openid).digest()
  const mac = Buffer.from(digest.subarray(0, 6))
  mac[0] = (mac[0] & 0xfe) | 0x02
  return mac.toString("hex")
}

let defaultConfig

export function qimeiConfig() {
  if (defaultConfig !== undefined) return defaultConfig
  try {
    defaultConfig = JSON.parse(readFileSync(new URL("./qimei-default.json", import.meta.url), "utf8"))
  } catch {
    defaultConfig = null
  }
  return defaultConfig
}
