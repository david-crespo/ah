// ah's config file, $XDG_CONFIG_HOME/ah/config.json. With no file, ah uses
// defaults that suit a Mac with someone at it. The server reads it once as it
// starts. The CLI reads it for each command. A file that's invalid or can't
// be read is an error with no fallback to the defaults: a typo would
// otherwise go unseen, and `owner` decides whose requests get in.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { isRecord } from "./guards.ts"

export interface Config {
  /** Whether someone sits at this machine. With a desk, ah opens windows and
   * browser tabs here and asks what has focus; without one, pages are read
   * from other devices, so ah gives their URLs instead. */
  desk: boolean
  /** Whether the server sets Rex tab titles. Separate from `desk`, since a
   * machine with no desk may still run the Rex server whose tabs these are. */
  titles: boolean
  /** The Tailscale login the server admits from the tailnet, or null for the
   * user's login in `tailscale status`. A tagged node has no such login. */
  owner: string | null
  /** The hosts a machine with a desk follows, each the HTTPS origin of its
   * server's API port, like https://vm.example.ts.net:7420. Pages they show
   * open in windows here (views/follow.ts). */
  hosts: string[]
}

/** What's wrong with a key's value, or null if nothing */
type Check = (value: unknown) => string | null

const boolean: Check = (v) => (typeof v === "boolean" ? null : "should be a boolean")

const string: Check = (v) =>
  typeof v !== "string" ? "should be a string" : v ? null : "can't be empty"

/** An https origin with its port and nothing else: no path, not even /, and
 * no query, hash, or credentials. The host's pages are on the port above, so
 * that has to be a port too, and neither can be 443, which an https URL
 * leaves out of its origin. */
const isHostOrigin = (s: string) => {
  const url = URL.parse(s)
  // 0 for none, as with 443
  const port = Number(url?.port)
  return (
    url?.protocol === "https:" &&
    url.origin === s &&
    port > 0 &&
    port < 65535 &&
    port + 1 !== 443
  )
}

const hosts: Check = (v) => {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string"))
    return "should be an array of strings"
  const bad = v.find((s) => !isHostOrigin(s))
  if (bad !== undefined)
    return `has ${JSON.stringify(bad)}, which should be an https origin with a port, like https://vm.example.ts.net:7420, and its pages on the port above: neither can be 443 or past 65535`
  const repeated = v.find((s, i) => v.indexOf(s) !== i)
  return repeated === undefined ? null : `has ${JSON.stringify(repeated)} twice`
}

const CHECKS = {
  desk: boolean,
  titles: boolean,
  owner: string,
  hosts,
} satisfies Record<keyof Config, Check>

export const configPath = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ah", "config.json")

/** The config at `path`, or the defaults if there's no file. Throws, with
 * the path, on a file that isn't a JSON object of known keys with the right
 * types. */
export function readConfig(path = configPath()): Config {
  const config: Config = {
    desk: process.platform === "darwin",
    titles: true,
    owner: null,
    hosts: [],
  }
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
    if (!Object.hasOwn(CHECKS, key))
      throw new Error(
        `${path} has an unknown key ${JSON.stringify(key)}; the keys are ${Object.keys(CHECKS).join(", ")}`,
      )
    const problem = CHECKS[key as keyof Config](value)
    if (problem) throw new Error(`${path}: ${key} ${problem}`)
  }
  return { ...config, ...file }
}
