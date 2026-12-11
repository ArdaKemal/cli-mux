// Finding and running the agent CLIs (Claude Code, Codex CLI, opencode). resolveCli() is the one answer to
// "is it installed, where, which version"; Setup (setup.ts) uses it too. It tries what binOf names (CLAUDE_BIN / CODEX_BIN / OPENCODE_BIN,
// the saved path, the name on PATH); if that doesn't run, it searches the installers' folders, because the running
// server's PATH doesn't see a CLI installed after it started, and saves what it finds (bins.ts).
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dataDir } from "./config.ts"
import type { Agent } from "./types.ts"
import { lookupBin, saveBin, savedBin, type BinSource } from "./bins.ts"

export const WIN = process.platform === "win32"
const HOME = os.homedir()

/** Stop a process and everything it started (Windows has no process groups; taskkill /T walks the tree). */
export function killTree(proc: ChildProcess) {
  if (WIN && proc.pid) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true })
  else if (proc.pid) {
    try { process.kill(-proc.pid, "SIGTERM") } catch { proc.kill("SIGTERM") }
  } else proc.kill("SIGTERM")
}

const SHIM = /\.(cmd|bat)$/i

/** A .cmd/.bat launcher only runs through cmd.exe; arguments cmd would reinterpret are left to fail as a plain spawn error. */
function launcher(bin: string, args: string[]) {
  if (!WIN || !SHIM.test(bin) || [bin, ...args].some((a) => /[%^&|<>"\r\n]/.test(a))) return { bin, args, verbatim: false }
  const line = [bin, ...args].map((a) => `"${a}"`).join(" ")
  return { bin: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true }
}

/** Spawn a CLI: .cmd shims through cmd.exe, and on POSIX as its own process group so killTree reaches its children. */
export function spawnCli(bin: string, args: string[], o: SpawnOptions = {}) {
  const l = launcher(bin, args)
  const proc = spawn(l.bin, l.args, { ...o, windowsHide: true, ...(l.verbatim ? { windowsVerbatimArguments: true } : {}), ...(WIN ? {} : { detached: true }) })
  proc.stdin?.on("error", () => {})
  if (!WIN) {
    hookExit()
    live.add(proc)
    proc.once("close", () => live.delete(proc))
  }
  return proc
}

const live = new Set<ChildProcess>()
let hooked = false

// Detached children are outside the terminal's process group, so Ctrl+C no longer reaches them
function hookExit() {
  if (hooked) return
  hooked = true
  const killLive = () => { for (const p of live) killTree(p) }
  process.on("exit", killLive)
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    process.on(sig, () => {
      killLive()
      // Adding a listener turns off Node's default exit; with no other listener to shut down, do it here
      if (process.listenerCount(sig) === 1) process.exit(code)
    })
  }
}

/** Drop terminal colour codes and carriage-return redraws from CLI output. */
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "").replace(/\r(?!\n)/g, "\n")

/** Run a command to completion (no shell; a .cmd shim goes through cmd.exe). */
export function run(bin: string, args: string[], o: { timeout?: number } = {}) {
  return new Promise<{ ok: boolean; out: string; err: string }>((res) => {
    const l = launcher(bin, args)
    execFile(l.bin, l.args, { timeout: o.timeout ?? 20_000, windowsHide: true, windowsVerbatimArguments: l.verbatim }, (e, out, err) =>
      res({ ok: !e, out: stripAnsi(String(out ?? "")), err: stripAnsi(String(err ?? "")) }))
  })
}

const version = async (bin: string) => {
  const r = await run(bin, ["--version"], { timeout: 15_000 })
  return r.ok ? r.out.trim().split("\n")[0] || null : null
}

// ---------------------------------------------------------------- global package folders ----

/** A package manager's global folders: `root` holds installed packages, `bin` their launchers. */
export interface GlobalDirs { root: string; bin: string }

/** Bun's global folders, from the same env vars Bun reads (BUN_INSTALL, default ~/.bun). No process to spawn. */
export function bunInfo(): GlobalDirs {
  const install = process.env.BUN_INSTALL || path.join(HOME, ".bun")
  return {
    root: path.join(process.env.BUN_INSTALL_GLOBAL_DIR || path.join(install, "install", "global"), "node_modules"),
    bin: process.env.BUN_INSTALL_BIN || path.join(install, "bin"),
  }
}

/**
 * npm's likely global folders, guessed without running npm (it's a .cmd on Windows and may not be installed):
 * $npm_config_prefix, else %APPDATA%\npm on Windows, else the usual prefixes (~/.npm-global, Homebrew, /usr/local).
 */
export function npmDirs(): GlobalDirs[] {
  const env = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX
  const prefixes = [
    ...(env ? [env] : []),
    ...(WIN ? (process.env.APPDATA ? [path.join(process.env.APPDATA, "npm")] : []) : [path.join(HOME, ".npm-global"), "/opt/homebrew", "/usr/local"]),
  ]
  // Windows keeps packages and launchers in the prefix itself; elsewhere they're under lib/node_modules and bin
  return [...new Set(prefixes)].map((p) => (WIN ? { root: path.join(p, "node_modules"), bin: p } : { root: path.join(p, "lib", "node_modules"), bin: path.join(p, "bin") }))
}

/**
 * Where Codex's own installer (install.sh / install.ps1) puts `codex`: $CODEX_INSTALL_DIR, else ~/.local/bin
 * (macOS/Linux) or %LOCALAPPDATA%\Programs\OpenAI\Codex\bin (Windows). The files themselves go under `packages`.
 */
export function codexNativeDirs(): { bins: string[]; packages: string } {
  const local = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local")
  return {
    bins: [
      ...(process.env.CODEX_INSTALL_DIR ? [process.env.CODEX_INSTALL_DIR] : []),
      WIN ? path.join(local, "Programs", "OpenAI", "Codex", "bin") : path.join(HOME, ".local", "bin"),
    ],
    packages: path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "packages"),
  }
}

// ---------------------------------------------------------------- finding the CLIs ----

export async function which(name: string, o: { exeOnly?: boolean } = {}): Promise<string | null> {
  const r = WIN ? await run("where", [name]) : await run("sh", ["-c", 'command -v "$1"', "sh", name])
  if (!r.ok) return null
  const lines = r.out.split("\n").map((l) => l.trim()).filter(Boolean)
  if (!WIN) return lines[0] ?? null
  return lines.find((l) => /\.exe$/i.test(l)) ?? (o.exeOnly ? null : lines.find((l) => SHIM.test(l))) ?? null
}

/** Depth-limited search for an exact file name (the native binary inside a package). */
function findFile(dir: string, name: string, depth = 7): string | null {
  if (depth < 0 || !fs.existsSync(dir)) return null
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name)
  for (const e of entries) if (e.isDirectory()) { const f = findFile(path.join(dir, e.name), name, depth - 1); if (f) return f }
  return null
}

/** findFile, remembered until invalidateCli, so a package tree is walked once rather than on every lookup. */
const found = new Map<string, string | null>()
function findFileOnce(dir: string, name: string) {
  const key = `${dir}|${name}`
  if (!found.has(key)) found.set(key, findFile(dir, name))
  return found.get(key)!
}

/** Where the installers put each CLI: the native installer, then Bun's and npm's global folders, then common bin dirs. */
async function knownLocations(agent: Agent): Promise<string[]> {
  const globals = [bunInfo(), ...npmDirs()]
  const exe = WIN ? ".exe" : ""
  const posix = (...dirs: string[]) => (WIN ? [] : dirs.map((d) => path.join(d, agent)))
  if (agent === "claude")
    return [
      path.join(HOME, ".local", "bin", `claude${exe}`),
      ...globals.map((g) => path.join(g.root, "@anthropic-ai", "claude-code", "bin", `claude${exe}`)),
      ...posix(...globals.map((g) => g.bin), "/opt/homebrew/bin", "/usr/local/bin"),
    ]
  if (agent === "opencode") {
    // Its installer puts it in ~/.opencode/bin; Bun's global bin has a real opencode.exe on Windows, npm's only a .cmd
    // launcher, so there take the native binary its package ships
    const pkgExes = WIN ? globals.map((g) => findFileOnce(path.join(g.root, "opencode-ai"), "opencode.exe")).filter((f): f is string => !!f) : []
    return [
      path.join(HOME, ".opencode", "bin", `opencode${exe}`),
      ...(WIN ? [path.join(bunInfo().bin, "opencode.exe")] : []),
      ...pkgExes,
      ...posix(...globals.map((g) => g.bin), path.join(HOME, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"),
    ]
  }
  // the package's codex is a node launcher (a .cmd on Windows); on Windows spawn the native codex.exe it ships instead
  const pkgExes = WIN ? globals.map((g) => findFileOnce(path.join(g.root, "@openai", "codex"), "codex.exe")).filter((f): f is string => !!f) : []
  return [
    ...codexNativeDirs().bins.map((d) => path.join(d, `codex${exe}`)),
    ...pkgExes,
    ...posix(...globals.map((g) => g.bin), "/opt/homebrew/bin", "/usr/local/bin"),
  ]
}

// ---------------------------------------------------------------- other tools (ffmpeg…) ----

/** PATH as Windows has it saved now (user + system), which picks up installs and upgrades made after the server started. */
let savedPath: { at: number; dirs: Promise<string[]> } | null = null
function savedWindowsPath(): Promise<string[]> {
  if (savedPath && Date.now() - savedPath.at < 30_000) return savedPath.dirs
  const dirs = run("powershell.exe", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')"])
    .then((r) => (r.ok ? r.out.split(";").map((d) => d.trim()).filter(Boolean) : []))
  savedPath = { at: Date.now(), dirs }
  return dirs
}

const tools = new Map<string, Promise<string | null>>()

/** Where Setup puts a tool it downloads: <dataDir>/tools/<name>/<name>[.exe] */
export const managedTool = (name: string) => path.join(dataDir(), "tools", name, WIN ? `${name}.exe` : name)

export const forgetTool = (name: string) => { savedPath = null; return tools.delete(name) }

/**
 * The command to run for a tool like ffmpeg: its name when the server's PATH has it, else its full path from the PATH
 * saved in Windows (so an install or upgrade made after the server started works without a restart), else the copy
 * Setup downloaded. null = not found.
 */
export function toolPath(name: string): Promise<string | null> {
  let hit = tools.get(name)
  if (!hit) {
    hit = (async () => {
      if (await which(name, { exeOnly: true })) return name
      if (WIN)
        for (const d of await savedWindowsPath()) {
          const f = path.join(d, `${name}.exe`)
          if (fs.existsSync(f)) return f
        }
      return fs.existsSync(managedTool(name)) ? managedTool(name) : null
    })()
    hit.then((v) => { if (!v) tools.delete(name) }) // not found: look again next time
    tools.set(name, hit)
  }
  return hit
}

export interface CliInfo {
  /** Executable used, as a full path when known; null = not installed */
  bin: string | null
  source: BinSource
  version: string | null
}

const cache = new Map<Agent, { at: number; info: Promise<CliInfo> }>()

async function locate(agent: Agent): Promise<CliInfo> {
  const { bin, source } = lookupBin(agent)
  const full = path.isAbsolute(bin) ? bin : await which(bin)
  const v = await version(full ?? bin)
  if (v) {
    if (full && full !== bin && SHIM.test(full) && source !== "env") saveBin(agent, full)
    return { bin: full ?? bin, source, version: v }
  }
  if (source === "env") return { bin: null, source, version: null }
  for (const f of await knownLocations(agent)) {
    if (!fs.existsSync(f)) continue
    const fv = await version(f)
    if (fv) {
      saveBin(agent, f)
      return { bin: f, source: "saved", version: fv }
    }
  }
  if (savedBin(agent)) saveBin(agent, null)
  return { bin: null, source, version: null }
}

/** Where the CLI is and its version, cached for a minute (concurrent callers share one lookup). */
export function resolveCli(agent: Agent): Promise<CliInfo> {
  const hit = cache.get(agent)
  if (hit && Date.now() - hit.at < 60_000) return hit.info
  const info = locate(agent)
  cache.set(agent, { at: Date.now(), info })
  return info
}

export function invalidateCli() {
  cache.clear()
  found.clear()
}
