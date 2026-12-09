// Run the CLI server with its own state and config and a fixed Tailscale
// identity. Requests go to loopback with the headers Serve would forward.
// `open`, `osascript`, and `lsappinfo` are fakes that only note that they
// ran, so nothing reaches the desk.
import { execFile, spawn } from "node:child_process"
import { randomInt } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { status } from "../platform/server.ts"
import { assetPath } from "../platform/assets.ts"

export const host = "mac.tail1234.ts.net"
export const login = "alice@example.com"

/** `config` is written to the server's config.json before it starts,
 * `status` is what `tailscale status --json` prints, and `rex` is the body
 * of the shell script the server runs as `rex` */
export async function startRemoteServer({
  config,
  status: identity = {
    Self: { DNSName: host + ".", UserID: 42 },
    User: { 42: { LoginName: login } },
  },
  rex = "exit 1",
}: { config?: object; status?: object; rex?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-remote-")))
  const script = (name: string, body: string) =>
    writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  script("tailscale", `echo '${JSON.stringify(identity)}'`)
  script("rex", rex)
  const launches = join(root, "launched")
  for (const name of ["open", "osascript", "lsappinfo"])
    script(name, `echo ${name} "$@" >> ${launches}`)
  const configFile = join(root, "config", "ah", "config.json")
  if (config) {
    mkdirSync(dirname(configFile), { recursive: true })
    writeFileSync(configFile, JSON.stringify(config))
  }

  const env = {
    PATH: root + ":" + process.env.PATH,
    HOME: root,
    XDG_STATE_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
  }

  // ah needs two adjacent ports. Retry if either was already taken.
  for (let attempt = 0; ; attempt++) {
    const api = randomInt(20000, 60000)
    const pages = api + 1
    const server = spawn(
      process.execPath,
      [assetPath("ah.ts"), "server", "serve", "--port", String(api)],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    )
    const exited = once(server, "exit")
    async function stop() {
      server.kill()
      await exited
      rmSync(root, { recursive: true, force: true })
    }
    let log = ""
    server.stderr.on("data", (data) => {
      log += data
    })
    const deadline = Date.now() + 10_000
    while (server.exitCode === null && Date.now() < deadline) {
      if ((await status(api, 300))?.pid === server.pid) break
      await delay(50)
    }
    if (server.exitCode !== null && log.includes("is in use") && attempt < 4) continue
    if (server.exitCode !== null || Date.now() >= deadline) {
      await stop()
      throw new Error("ah failed to start: " + log)
    }
    const origin = `http://127.0.0.1:${api}`
    /** Write `name` in the server's home and show it: an html page on the
     * pages port, anything else as a doc on the API port */
    async function bind(name: string, contents: string) {
      const path = join(root, name)
      writeFileSync(path, contents)
      const kind = name.endsWith(".html") ? "page" : "doc"
      const res = await fetch(`${origin}/view/${kind}/files`, {
        method: "POST",
        body: JSON.stringify({ path, address: null }),
      })
      if (!res.ok) throw new Error(await res.text())
      return ((await res.json()) as { url: string }).url
    }
    /** Run an `ah` command on this server, from its home, as from a shell
     * with `more` in its environment */
    const cli = (args: string[], more: Record<string, string> = {}) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
        execFile(
          process.execPath,
          [assetPath("ah.ts"), ...args, "--port", String(api)],
          { env: { ...env, ...more }, cwd: root },
          (error, stdout, stderr) =>
            resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
        ),
      )
    /** The fakes' runs so far, a line each */
    const launched = () => (existsSync(launches) ? readFileSync(launches, "utf8") : "")
    return { origin, pages, root, configFile, bind, cli, launched, log: () => log, stop }
  }
}
