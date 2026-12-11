export type Agent = "claude" | "codex" | "opencode"

export const AGENTS: Agent[] = ["claude", "codex", "opencode"]

export const AGENT_NAMES: Record<Agent, string> = { claude: "Claude Code", codex: "Codex CLI", opencode: "opencode" }

export type SetupAction = "install" | "update" | "login" | "logout" | "remove"

export interface CliStatus {
  agent: Agent
  installed: boolean
  version: string | null
  /** The executable used (null if not found) */
  bin: string | null
  /** null = couldn't tell */
  loggedIn: boolean | null
  /** How it's signed in, e.g. "Claude subscription (pro) · name@example.com" */
  account: string | null
  installCommand: string
  /** Why Install/Update isn't offered here; set exactly when it isn't */
  note?: string
}

/** target is an agent, or a tool an app registers with createCliSetup (e.g. ffmpeg) */
export interface SetupTask {
  target: string
  action: SetupAction
  command: string
  stage: "running" | "done" | "error"
  output: string
  startedAt: number
  finishedAt?: number
  error?: string
  url?: string
  input: boolean
}

export interface CliSetupStatus {
  clis: Partial<Record<Agent, CliStatus>>
  tasks: SetupTask[]
}
