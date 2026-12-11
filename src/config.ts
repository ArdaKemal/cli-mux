import os from "node:os"
import path from "node:path"

let dir: string | null = null

/**
 * The folder for saved CLI paths (cli.json) and downloaded tools (tools/).
 * Default: $CLI_MUX_DIR, else ~/.cli-mux. Pass null to go back to the default.
 */
export function setDataDir(value: string | null) {
  dir = value
}

export const dataDir = () => dir ?? process.env.CLI_MUX_DIR ?? path.join(os.homedir(), ".cli-mux")
