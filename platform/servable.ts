// What ah may serve to anyone, by real path. ah runs outside the agents'
// sandbox, and a signed URL, a post to the server, or a file an agent wrote
// next to a page can name any file. So every route that serves a file, and
// everything that reads one for a page, the AI, or GitHub, checks it here
// when it reads it, after links are resolved: a file that was fine when it
// was shown can be a link to a key by the next request.

import { realpathSync } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, relative, sep } from "node:path"

/** Directories that hold keys wherever they are */
const KEY_DIRS = new Set([".ssh", ".gnupg", ".aws"])

/** Names of files that hold keys or credentials */
const KEY_FILES =
  /^(\.env(\..*)?|\.netrc|\.npmrc|id_(rsa|dsa|ecdsa|ed25519))$|\.(pem|key|p12)$/i

function realHome(): string {
  try {
    return realpathSync.native(homedir())
  } catch {
    return homedir()
  }
}

/** Whether ah may serve the file at `real`, a real path: nothing at or under
 * a dotfile or dot directory directly in `home` (`~/.ssh`, `~/.config`) or
 * under ~/Library, and no key, wherever it is */
export function servable(real: string, home = realHome()): boolean {
  if (KEY_FILES.test(basename(real))) return false
  if (real.split(sep).some((part) => KEY_DIRS.has(part.toLowerCase()))) return false
  const [top] = relative(home, real).split(sep)
  return top === ".." || !(top.startsWith(".") || top.toLowerCase() === "library")
}

/** The real path of the file at `path`, as a request gave it; null if it
 * isn't a file or ah may not serve it */
export async function servableFile(path: string): Promise<string | null> {
  try {
    const real = await realpath(path)
    return (await stat(real)).isFile() && servable(real) ? real : null
  } catch {
    return null
  }
}

/** The text of the file at `path`, read where its links lead. One ah may not
 * serve throws as a missing one does, with ENOENT, so callers treat the two
 * alike. */
export async function readServable(path: string): Promise<string> {
  const real = await servableFile(path)
  if (!real)
    throw Object.assign(new Error(`no file ah may serve at ${path}`), { code: "ENOENT" })
  return await readFile(real, "utf8")
}
