// Setup: install, update and sign in to the agent CLIs, as tasks a UI can stream, answer and cancel.
//   Status   cli.ts resolveCli (where, which version) + `claude auth status --json` / `codex login status` / `opencode auth list`
//   Install  Claude Code: its official native installer. Codex CLI: its own installer too. opencode (optional): its install
//            script on macOS/Linux; on Windows the opencode-ai package with Bun (npm without Bun).
//   Update   `claude update` / `opencode upgrade` (they handle every install type); Codex: the installer again, only for a copy that installer put there.
//   Sign in  `claude auth login` / `codex login` / `opencode auth login opencode --method device` run here with their output streamed to the window (they open the browser);
//            anything they ask for can be typed back. "Open in a terminal" runs the same command in a real terminal instead.
//   Tools    An app can add its own targets (e.g. an ffmpeg download) that run as tasks next to the CLIs'.
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { AGENT_NAMES, type Agent, type CliSetupStatus, type CliStatus, type SetupAction, type SetupTask } from "./types.ts"
import { codexNativeDirs, invalidateCli, killTree, resolveCli, run, spawnCli, stripAnsi, WIN } from "./cli.ts"

export class SetupError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = "SetupError"
    this.status = status
  }
}

type Cmd = { bin: string; args: string[]; show: string; stdin?: string }

const INSTALL: Record<Agent, Cmd> = {
  claude: WIN
    ? { bin: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"], show: "irm https://claude.ai/install.ps1 | iex" }
    : { bin: "bash", args: ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"], show: "curl -fsSL https://claude.ai/install.sh | bash" },
  // OpenAI's native installer, same shape as Claude's; running it again updates.
  // pipefail (bash, not sh) so a failed download fails the task instead of piping nothing into a shell that exits 0.
  codex: WIN
    ? { bin: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://chatgpt.com/codex/install.ps1 | iex"], show: "irm https://chatgpt.com/codex/install.ps1 | iex" }
    : { bin: "bash", args: ["-c", "set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | sh"], show: "curl -fsSL https://chatgpt.com/codex/install.sh | sh" },
  // opencode has no PowerShell installer: on Windows, its npm package with Bun when it's installed, else npm
  opencode: WIN
    ? {
        bin: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "if (Get-Command bun -ErrorAction SilentlyContinue) { bun add -g opencode-ai@latest } else { npm install -g opencode-ai@latest }"],
        show: "bun add -g opencode-ai@latest",
      }
    : { bin: "bash", args: ["-c", "set -o pipefail; curl -fsSL https://opencode.ai/install | bash"], show: "curl -fsSL https://opencode.ai/install | bash" },
}

/** Sign-in arguments. method: Claude "claudeai" | "console"; Codex "chatgpt" | "device" | "apikey"; opencode "device" (its own account, for the free models) | "other" (any provider, from its picker: in a terminal). */
function loginArgs(agent: Agent, method?: string) {
  if (agent === "claude") return ["auth", "login", method === "console" ? "--console" : "--claudeai"]
  if (agent === "opencode") return method === "other" ? ["auth", "login"] : ["auth", "login", "opencode", "--method", "device"]
  return ["login", ...(method === "device" ? ["--device-auth"] : method === "apikey" ? ["--with-api-key"] : [])]
}

/** Why this CLI can't be installed or updated from here, if it can't. Claude's installer and `claude update` / `opencode upgrade` always work. */
function installNote(agent: Agent, bin: string | null) {
  if (agent !== "codex") return undefined
  if (!bin) return undefined
  // Its own installer's copy (see codexNativeDirs), judged by where the file really lives: a symlink in ~/.local/bin
  // into Homebrew or an npm prefix belongs to that package manager. Anything else is updated where it came from.
  let real = bin
  try { real = fs.realpathSync(bin) } catch {}
  const r = path.resolve(real).toLowerCase()
  const under = (d: string) => r.startsWith(path.resolve(d).toLowerCase() + path.sep)
  const { bins, packages } = codexNativeDirs()
  return [...bins, packages].some(under) ? undefined : "Installed by an app or package manager: update it there."
}

// ---------------------------------------------------------------- status ----

async function claudeAuth(bin: string) {
  const r = await run(bin, ["auth", "status", "--json"])
  try {
    const j = JSON.parse(r.out.slice(r.out.indexOf("{")))
    if (!j.loggedIn) return { loggedIn: false, account: null }
    const how =
      j.authMethod === "claude.ai" ? `Claude subscription${j.subscriptionType ? ` (${j.subscriptionType})` : ""}`
      : j.apiProvider && j.apiProvider !== "firstParty" ? String(j.apiProvider)
      : j.authMethod === "console" || /key/i.test(String(j.authMethod)) ? "Anthropic Console (API billing)"
      : String(j.authMethod ?? "Signed in")
    return { loggedIn: true, account: [how, j.email].filter(Boolean).join(" · ") }
  } catch {
    return { loggedIn: null, account: null }
  }
}

async function codexAuth(bin: string) {
  const r = await run(bin, ["login", "status"])
  const line = `${r.out}\n${r.err}`.split("\n").map((l) => l.trim()).find((l) => /logged in|not logged/i.test(l))
  if (!line) return { loggedIn: r.ok ? null : false, account: null }
  if (/not logged in/i.test(line)) return { loggedIn: false, account: null }
  return { loggedIn: true, account: line.replace(/^logged in (using|with) /i, "") }
}

/** opencode's saved credentials (`opencode auth list`): one row per credential, [integration, label, where it's kept]. */
async function opencodeCredentials(bin: string) {
  const r = await run(bin, ["auth", "list"])
  const rows = r.out.split("\n").map((l) => l.trim().split(/\s{2,}/)).filter((c) => c.length >= 3)
  return { ok: r.ok, rows }
}

const isAccount = (c: string[]) => /^opencode console$/i.test(c[0]) && c.at(-1) === "stored"

/** Signed in = an OpenCode account is stored, which the free models need; the account line lists every provider it has credentials for. */
async function opencodeAuth(bin: string) {
  const { ok, rows } = await opencodeCredentials(bin)
  if (!ok && !rows.length) return { loggedIn: null, account: null }
  const providers = [...new Set(rows.map((c) => c[0]))]
  return { loggedIn: rows.some(isAccount), account: providers.length ? providers.join(", ") : null }
}

/** The label of the stored OpenCode account, for `opencode auth logout opencode <label>` (without one it opens a picker). */
const opencodeCredential = async (bin: string) => (await opencodeCredentials(bin)).rows.find(isAccount)?.[1] ?? null

const AUTH: Record<Agent, (bin: string) => Promise<{ loggedIn: boolean | null; account: string | null }>> = {
  claude: claudeAuth, codex: codexAuth, opencode: opencodeAuth,
}

export async function cliStatus(agent: Agent): Promise<CliStatus> {
  const { bin, version } = await resolveCli(agent)
  const auth = bin ? await AUTH[agent](bin) : { loggedIn: false, account: null }
  return { agent, installed: !!bin, version, bin, ...auth, installCommand: INSTALL[agent].show, note: installNote(agent, bin) }
}

// ---------------------------------------------------------------- tasks ----

/** What a tool's job gets: io.log() appends a line, io.progress() replaces the last one. */
export type JobIO = { signal: AbortSignal; log: (line: string) => void; progress: (line: string) => void }

/** A target an app adds (e.g. ffmpeg). start() throws to refuse an action, or calls job() to run it as a task. */
export interface SetupTool {
  start(action: SetupAction, job: (command: string, work: (io: JobIO) => Promise<void>) => void): Promise<void> | void
}

export interface CliSetupOptions<Extra extends object> {
  /** The CLIs this app uses, in the order Setup shows them */
  agents: Agent[]
  tools?: Record<string, SetupTool>
  /** Added to status(), e.g. { ffmpeg } */
  extraStatus?: () => Promise<Extra>
  /** A task's output or stage changed (sent at most ~8 times a second) */
  onTask?: (task: SetupTask) => void
  /** A task finished and status() was checked again; cliChanged: a CLI was installed or updated */
  onStatus?: (status: CliSetupStatus & Extra, cliChanged: boolean) => void
}

type Entry = { state: SetupTask; proc?: ChildProcess; abort?: AbortController; cancelled?: boolean; flush?: ReturnType<typeof setTimeout> }

export type CliSetup = ReturnType<typeof createCliSetup>

export function createCliSetup<Extra extends object = {}>(o: CliSetupOptions<Extra>) {
  const tasks = new Map<string, Entry>()
  const tools = o.tools ?? {}
  const isAgent = (t: string): t is Agent => (o.agents as string[]).includes(t)
  const hasTarget = (t: string) => isAgent(t) || t in tools

  async function status(): Promise<CliSetupStatus & Extra> {
    const [clis, extra] = await Promise.all([
      Promise.all(o.agents.map(cliStatus)),
      o.extraStatus?.() ?? Promise.resolve({} as Extra),
    ])
    return { ...extra, clis: Object.fromEntries(clis.map((c) => [c.agent, c])), tasks: [...tasks.values()].map((t) => t.state) }
  }

  async function publish(cliChanged: boolean) {
    if (cliChanged) invalidateCli()
    if (o.onStatus) o.onStatus(await status(), cliChanged)
  }

  async function command(agent: Agent, action: SetupAction, opts: { method?: string; apiKey?: string }): Promise<Cmd> {
    const { bin } = await resolveCli(agent)
    if (action === "install" || (action === "update" && agent === "codex")) {
      const note = installNote(agent, bin)
      if (note) throw new SetupError(note, 409)
      return INSTALL[agent]
    }
    if (!bin) throw new SetupError(`${AGENT_NAMES[agent]} isn't installed`, 409)
    const at = (args: string[], stdin?: string): Cmd => ({ bin, args, show: `${agent} ${args.join(" ")}`, stdin })
    if (action === "update") return at(["update"])
    if (action === "logout" && agent === "opencode") {
      const label = await opencodeCredential(bin)
      if (!label) throw new SetupError("no OpenCode account is stored", 409)
      return at(["auth", "logout", "opencode", label])
    }
    if (action === "logout") return at(agent === "claude" ? ["auth", "logout"] : ["logout"])
    if (opts.method === "apikey" && !opts.apiKey?.trim()) throw new SetupError("paste an OpenAI API key")
    return at(loginArgs(agent, opts.method), opts.method === "apikey" ? opts.apiKey!.trim() : undefined)
  }

  function reporter(t: Entry) {
    const send = () => { clearTimeout(t.flush); t.flush = undefined; o.onTask?.(t.state) }
    const update = (patch: Partial<SetupTask>) => { t.state = { ...t.state, ...patch }; send() }
    return { send, update }
  }

  /** Start one task for a CLI (see loginArgs for the sign-in methods) or for one of the app's tools. */
  async function start(target: string, action: SetupAction, opts: { method?: string; apiKey?: string } = {}) {
    if (!hasTarget(target)) throw new SetupError(`unknown setup target: ${target}`, 404)
    if (tasks.get(target)?.state.stage === "running") throw new SetupError(`something is already running for ${isAgent(target) ? "this CLI" : target}`, 409)
    if (!isAgent(target)) {
      let started = false
      await tools[target].start(action, (cmd, work) => { started = true; startJob(target, action, cmd, work) })
      // Done at once (a removal): nothing will publish when it finishes
      if (!started) await publish(false)
      return
    }
    const agent = target
    if (action === "remove") throw new SetupError(`${AGENT_NAMES[agent]} can't be removed here`)
    const cmd = await command(agent, action, opts)
    const t: Entry = {
      state: { target, action, command: cmd.show, stage: "running", output: "", startedAt: Date.now(), input: action === "login" && cmd.stdin === undefined },
    }
    tasks.set(agent, t)
    const { send, update } = reporter(t)
    // Installers print hundreds of small chunks: keep the output here and send it at most ~8 times a second.
    const append = (b: Buffer) => {
      const output = (t.state.output + stripAnsi(b.toString())).slice(-20_000)
      const url = output.match(/https?:\/\/[^\s"'<>)\]]+/g)?.at(-1)?.replace(/[.,;:]+$/, "")
      t.state = { ...t.state, output, url: url ?? t.state.url }
      t.flush ??= setTimeout(send, 120)
    }

    const proc = spawnCli(cmd.bin, cmd.args, { env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } })
    t.proc = proc
    proc.stdout?.on("data", append)
    proc.stderr?.on("data", append)
    if (cmd.stdin !== undefined) proc.stdin?.end(cmd.stdin + "\n")
    let spawnError: string | undefined, settled = false
    proc.on("error", (e) => {
      spawnError = e.message
      if (!proc.pid) finish(null)
    })
    proc.on("close", finish)
    update({})

    function finish(code: number | null) {
      if (settled) return
      settled = true
      t.proc = undefined
      const ok = code === 0 && !spawnError
      update({
        stage: ok ? "done" : "error",
        finishedAt: Date.now(),
        error: t.cancelled ? "Cancelled" : ok ? undefined : spawnError ? `Could not start: ${spawnError}` : `Exited with code ${code}`,
      })
      publish(action === "install" || action === "update").catch(() => {})
    }
  }

  /** A task the server carries out itself (a download) rather than a command. */
  function startJob(target: string, action: SetupAction, command: string, work: (io: JobIO) => Promise<void>) {
    const abort = new AbortController()
    const t: Entry = { abort, state: { target, action, command, stage: "running", output: "", startedAt: Date.now(), input: false } }
    tasks.set(target, t)
    const { send, update } = reporter(t)
    const lines: string[] = []
    let last = ""
    const show = () => { t.state = { ...t.state, output: [...lines, last].filter(Boolean).join("\n").slice(-20_000) }; t.flush ??= setTimeout(send, 120) }
    const log = (l: string) => { if (last) lines.push(last); last = ""; lines.push(l); show() }
    update({})
    work({ signal: abort.signal, log, progress: (l) => { last = l; show() } }).then(
      () => update({ stage: "done", finishedAt: Date.now() }),
      (e) => update({ stage: "error", finishedAt: Date.now(), error: t.cancelled ? "Cancelled" : (e as Error).message }),
    ).finally(() => {
      t.abort = undefined
      publish(false).catch(() => {})
    })
  }

  function input(target: string, text: string) {
    const t = tasks.get(target)
    if (t?.state.stage !== "running" || !t.proc?.stdin?.writable) throw new SetupError("nothing is waiting for input", 409)
    t.proc.stdin.write(text + "\n")
  }

  function cancel(target: string) {
    const t = tasks.get(target)
    if (t?.state.stage !== "running") return
    t.cancelled = true
    if (t.proc) killTree(t.proc)
    t.abort?.abort()
  }

  function dismiss(target: string) {
    if (tasks.get(target)?.state.stage !== "running") tasks.delete(target)
  }

  /** Run the sign-in command in a real terminal window, for when it needs one. */
  async function openTerminal(target: string, method?: string) {
    if (!isAgent(target)) throw new SetupError(`no sign-in for ${target}`, 404)
    const { bin } = await resolveCli(target)
    if (!bin) throw new SetupError("not installed", 409)
    const rest = loginArgs(target, method === "apikey" ? undefined : method).join(" ")
    const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    const line = WIN ? `"${bin}" ${rest}` : `${sq(bin)} ${rest}`
    if (WIN) {
      if (/[%"]/.test(bin)) throw new SetupError(`can't open a terminal for a path containing % or ": ${bin}`)
      spawn("cmd.exe", ["/d", "/c", `start "Sign in" cmd /d /s /k "${line}"`], { windowsVerbatimArguments: true, detached: true, stdio: "ignore" }).unref()
    } else if (process.platform === "darwin") {
      const script = `tell application "Terminal" to do script ${JSON.stringify(line)}\ntell application "Terminal" to activate`
      spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).unref()
    } else {
      const sh = `${line}; exec $SHELL`
      const term = ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"].find((t) => fs.existsSync(path.join("/usr/bin", t)))
      if (!term) throw new SetupError(`no terminal found; run this yourself: ${line}`, 409)
      spawn(term, term === "gnome-terminal" ? ["--", "sh", "-c", sh] : ["-e", "sh", "-c", sh], { detached: true, stdio: "ignore" }).unref()
    }
    return { command: line }
  }

  function close() {
    for (const target of tasks.keys()) cancel(target)
  }

  return { status, start, input, cancel, dismiss, openTerminal, close, hasTarget }
}

const ACTIONS = new Set<string>(["install", "update", "login", "logout", "remove"])

/**
 * Setup's HTTP routes, framework-free: mount them under any prefix and pass `rest`, the path after it
 * ("", "/claude", "/claude/login"…). Returns undefined for a path that isn't a setup route.
 *   GET    <prefix>                        status
 *   POST   <prefix>/:target/:action        install | update | login | logout | remove  { method?, apiKey? }
 *   POST   <prefix>/:target/input          { text }   ·   POST <prefix>/:target/terminal  { method? }
 *   POST   <prefix>/:target/dismiss        ·   DELETE <prefix>/:target  cancels
 */
export async function handleSetupRequest(setup: CliSetup, method: string, rest: string, readBody: () => Promise<any>): Promise<unknown> {
  if (rest === "" || rest === "/") return method === "GET" ? setup.status() : undefined
  const m = rest.match(/^\/([a-z0-9-]+)(?:\/([a-z]+))?$/)
  if (!m || !setup.hasTarget(m[1])) return undefined
  const [, target, action] = m
  if (!action) {
    if (method !== "DELETE") return undefined
    setup.cancel(target)
    return { ok: true }
  }
  if (method !== "POST") return undefined
  if (action === "dismiss") { setup.dismiss(target); return { ok: true } }
  const body = (await readBody()) ?? {}
  if (action === "input") { setup.input(target, String(body.text ?? "")); return { ok: true } }
  if (action === "terminal") return setup.openTerminal(target, typeof body.method === "string" ? body.method : undefined)
  if (!ACTIONS.has(action)) return undefined
  await setup.start(target, action as SetupAction, {
    method: typeof body.method === "string" ? body.method : undefined,
    apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
  })
  return { ok: true }
}
