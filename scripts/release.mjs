#!/usr/bin/env node
// 一键发版：升版本 → 跑检查 → npm pack 到 dist/
//   npm run release                -> patch +1，检查并打包
//   npm run release -- minor       -> minor/major 可选
//   npm run pack:release           -> 不升版本，只检查并打包
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const noBump = args.includes("--no-bump")
const bump = args.find((arg) => !arg.startsWith("--")) ?? "patch"
if (!["patch", "minor", "major"].includes(bump)) {
  console.error(`unknown bump: ${bump} (patch|minor|major)`)
  process.exit(1)
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: "inherit", env: process.env })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (!noBump) run("npm", ["version", bump, "--no-git-tag-version"])
run("npm", ["run", "check"])
mkdirSync(resolve(root, "dist"), { recursive: true })
run("npm", ["pack", "--pack-destination", resolve(root, "dist")])
console.log("done: dist/*.tgz")
