// ah's config file, $XDG_CONFIG_HOME/ah/config.json. With no file, ah uses
// the defaults, which are the Mac's own install. The server reads it once as
// it starts, and the CLI for each command. A file ah can't read in full is an
// error, not the defaults, since a typo would otherwise go unseen.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isRecord } from "./guards.ts"

export interface Config {
  /** Whether someone sits at this machine. With a desk, ah opens windows and
   * browser tabs here and asks what has focus; without one, pages are read
   * from other devices, so ah gives their URLs instead. */
  desk: boolean
  /** Whether the server sets Rex tab titles. Apart from `desk`, since a
   * machine with no desk may still run the Rex server whose tabs these are. */
  titles: boolean
}

const TYPES = { desk: "boolean", titles: "boolean" } as const satisfies Record<
  keyof Config,
  string
>

export const configPath = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ah", "config.json")

/** The config at `path`, or the defaults if there's no file. Throws, with
 * the path, on a file that isn't a JSON object of known keys with the right
 * types. */
export function readConfig(path = configPath()): Config {
  const config: Config = { desk: process.platform === "darwin", titles: true }
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return config
    throw new Error(`can't read ${path}: ${(e as Error).message}`)
  }
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch (e) {
    throw new Error(`${path} isn't valid JSON: ${(e as Error).message}`)
  }
  if (!isRecord(file)) throw new Error(`${path} should be a JSON object`)
  for (const [key, value] of Object.entries(file)) {
    if (!Object.hasOwn(TYPES, key))
      throw new Error(
        `${path} has an unknown key ${JSON.stringify(key)}; the keys are ${Object.keys(TYPES).join(", ")}`,
      )
    const type = TYPES[key as keyof Config]
    if (typeof value !== type) throw new Error(`${path}: ${key} should be a ${type}`)
  }
  return { ...config, ...file }
}
