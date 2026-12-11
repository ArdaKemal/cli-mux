import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { which, WIN } from "../src/cli.ts"

const originalPath = process.env.PATH
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH"
let dir: string

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-mux-which-")) })

afterEach(() => {
  process.env[pathKey] = originalPath
  fs.rmSync(dir, { recursive: true, force: true })
})

const onPath = () => { process.env[pathKey] = `${dir}${path.delimiter}${originalPath ?? ""}` }

test("which finds an executable on PATH", async () => {
  const file = path.join(dir, WIN ? "fake-tool-9c2e.exe" : "fake-tool-9c2e")
  fs.writeFileSync(file, WIN ? "MZ" : "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  onPath()
  const found = await which("fake-tool-9c2e")
  assert.equal(found && path.resolve(found).toLowerCase(), path.resolve(file).toLowerCase())
})

test("which returns null for a command that isn't installed", async () => {
  onPath()
  assert.equal(await which("no-such-tool-7f3a9"), null)
})

test("on Windows a .cmd shim is only returned when exeOnly is off", { skip: !WIN }, async () => {
  fs.writeFileSync(path.join(dir, "shim-tool-9c2e.cmd"), "@echo off\r\n")
  onPath()
  assert.equal(await which("shim-tool-9c2e", { exeOnly: true }), null)
  assert.ok((await which("shim-tool-9c2e"))?.toLowerCase().endsWith("shim-tool-9c2e.cmd"))
})
