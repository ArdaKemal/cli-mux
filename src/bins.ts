// Where each agent CLI's executable is: CLAUDE_BIN / CODEX_BIN / OPENCODE_BIN win,
// then the path saved in <dataDir>/cli.json (cli.ts finds it after an install, since a running server's PATH doesn't
// see new installs), then the name on PATH.
import fs from "node:fs"
import path from "node:path"
import { dataDir } from "./config.ts"
import type { Agent } from "./types.ts"

const binsFile = () => process.env.CLI_MUX_FILE || path.join(dataDir(), "cli.json")

type Saved = { bins?: Partial<Record<Agent, string>> }

function readSaved(): Saved {
  try { return JSON.parse(fs.readFileSync(binsFile(), "utf8")) } catch { return {} }
}

function writeSaved(s: Saved) {
  const file = binsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
  try { fs.renameSync(tmp, file) } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
}

const ENV: Record<Agent, string> = { claude: "CLAUDE_BIN", codex: "CODEX_BIN", opencode: "OPENCODE_BIN" }

/** env: CLAUDE_BIN / CODEX_BIN / OPENCODE_BIN · saved: found by resolveCli · path: the bare name on PATH */
export type BinSource = "env" | "saved" | "path"

export function lookupBin(agent: Agent): { bin: string; source: BinSource } {
  const env = process.env[ENV[agent]]
  if (env) return { bin: env, source: "env" }
  const saved = readSaved().bins?.[agent]
  if (saved && fs.existsSync(saved)) return { bin: saved, source: "saved" }
  return { bin: agent, source: "path" }
}

/** The command to spawn for this CLI. */
export const binOf = (agent: Agent) => lookupBin(agent).bin

export const savedBin = (agent: Agent) => readSaved().bins?.[agent]

export function saveBin(agent: Agent, file: string | null) {
  const s = readSaved()
  const bins = { ...s.bins }
  if (file) bins[agent] = file
  else delete bins[agent]
  writeSaved({ ...s, bins })
}
