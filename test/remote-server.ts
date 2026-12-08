// Run the CLI server with its own state and a fixed Tailscale identity.
// Requests go to loopback with the headers Serve would forward.
import { spawn } from "node:child_process"
import { randomInt } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { status } from "../platform/server.ts"
import { assetPath } from "../platform/assets.ts"

export const host = "mac.tail1234.ts.net"
export const login = "alice@example.com"

export async function startRemoteServer() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ah-remote-")))
  const identity = {
    Self: { DNSName: host + ".", UserID: 42 },
    User: { 42: { LoginName: login } },
  }
  writeFileSync(
    join(root, "tailscale"),
    `#!/bin/sh\necho '${JSON.stringify(identity)}'\n`,
    { mode: 0o755 },
  )
  writeFileSync(join(root, "rex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })

  // ah needs two adjacent ports. Retry if either was already taken.
  for (let attempt = 0; ; attempt++) {
    const api = randomInt(20000, 60000)
    const pages = api + 1
    const server = spawn(
      process.execPath,
      [assetPath("ah.ts"), "server", "serve", "--port", String(api)],
      {
        env: {
          PATH: root + ":" + process.env.PATH,
          HOME: root,
          XDG_STATE_HOME: root,
          XDG_CACHE_HOME: root,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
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
    return { origin, pages, root, bind, stop }
  }
}
