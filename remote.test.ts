import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { type IncomingMessage, request } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { expect, onTestFinished, test } from "vitest"
import { WebSocket } from "ws"
import { host, login, startRemoteServer } from "./test/remote-server.ts"

/** The dashboard's status for a tailnet request from `user`, or with no
 * login header if there's none. node:http, since fetch won't send a Host
 * other than the URL's. */
async function tailnetGet(server: { origin: string; pages: number }, user?: string) {
  const req = request(server.origin + "/view/dashboard/", {
    headers: {
      host: `${host}:${server.pages - 1}`,
      ...(user !== undefined && { "tailscale-user-login": user }),
    },
  }).end()
  const [res] = (await once(req, "response")) as [IncomingMessage]
  res.resume()
  return res.statusCode
}

test("the API port takes a tailnet request with our login, and no other", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  expect(await tailnetGet(server, login)).toBe(200)
  expect(await tailnetGet(server, "other")).toBe(403)
})

test("a tagged node takes the config's owner, and with no owner, no one", async () => {
  // A tagged node's status has no user for its UserID
  const status = { Self: { DNSName: host + ".", UserID: 7, Tags: ["tag:dev"] }, User: {} }
  const owned = await startRemoteServer({ status, config: { owner: login } })
  onTestFinished(owned.stop)
  expect(await tailnetGet(owned, login)).toBe(200)
  expect(await tailnetGet(owned, "other")).toBe(403)
  const unowned = await startRemoteServer({ status, config: { desk: false } })
  onTestFinished(unowned.stop)
  for (const user of [login, "", undefined])
    expect(await tailnetGet(unowned, user)).toBe(403)
  // Each says why, as retrying won't help
  for (let i = 0; i < 50 && !unowned.log().includes("tagged"); i++) await delay(20)
  expect(unowned.log()).toContain(
    `ah: this is a tagged Tailscale node and ${unowned.configFile} has no owner`,
  )
  writeFileSync(join(unowned.root, "doc.md"), "# Doc")
  const doc = await unowned.cli(["tool", "doc", "doc.md"])
  expect(doc.code).toBe(1)
  expect(doc.stderr).toContain(
    `this is a tagged Tailscale node, which has no login of its own, and ${unowned.configFile} has no owner`,
  )
})

test("a remote page socket receives its thread and rejects the wrong origin or login", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  const { pages } = server
  const url = await server.bind("index.html", "<p>socket</p>")
  const connect = (origin: string, user = login) =>
    new WebSocket(`ws://127.0.0.1:${pages}${url}_ah/socket`, {
      origin,
      headers: { host: `${host}:${pages}`, "tailscale-user-login": user },
    })
  const origin = `https://${host}:${pages}`
  const socket = connect(origin)
  try {
    const [data] = await once(socket, "message")
    expect(JSON.parse(data.toString()).type).toBe("thread")
  } finally {
    socket.close()
  }
  for (const [source, user] of [
    [`https://${host}:${pages - 1}`, login],
    [origin, "other"],
  ]) {
    await expect(once(connect(source, user), "open")).rejects.toThrow("403")
  }
})

test("with no desk, a page's button gets a URL to go to, locally and on the tailnet, and nothing launches", async () => {
  const server = await startRemoteServer({ config: { desk: false } })
  onTestFinished(server.stop)
  const api = server.pages - 1
  // A page whose workspaces.json lets it open the notes of `workspace`
  const workspace = join(server.root, "workspace")
  mkdirSync(join(workspace, ".claude/notes"), { recursive: true })
  writeFileSync(join(workspace, ".claude/notes/plan.md"), "# Plan")
  writeFileSync(
    join(server.root, "workspaces.json"),
    JSON.stringify({ workspaces: [workspace] }),
  )
  const page = await server.bind("index.html", "<p>notes</p>")
  const body = JSON.stringify({ cwd: workspace, file: "plan.md" })
  /** A request to `port` on loopback with `headers`. node:http, since fetch
   * won't send a Host other than the URL's. */
  const send = async (port: number, path: string, headers: Record<string, string>) => {
    const req = request(`http://127.0.0.1:${port}${path}`, {
      method: headers["content-type"] ? "POST" : "GET",
      headers,
    }).end(headers["content-type"] ? body : undefined)
    const [res] = (await once(req, "response")) as [IncomingMessage]
    let text = ""
    for await (const chunk of res) text += chunk
    return { status: res.statusCode, text }
  }
  const open = `${page}_ah/doc`
  const json = { "content-type": "application/json" }
  const local = await send(server.pages, open, {
    ...json,
    origin: `http://127.0.0.1:${server.pages}`,
  })
  expect(local.status).toBe(200)
  expect(JSON.parse(local.text).url).toMatch(
    new RegExp(`^${server.origin}/view/doc/[^/]+/\\?in=tab$`),
  )
  // As Serve forwards the same click from a phone
  const tailnet = { host: `${host}:${server.pages}`, "tailscale-user-login": login }
  const remote = await send(server.pages, open, {
    ...json,
    ...tailnet,
    origin: `https://${host}:${server.pages}`,
  })
  expect(remote.status).toBe(200)
  const url = new URL(JSON.parse(remote.text).url)
  expect(url.origin).toBe(`https://${host}:${api}`)
  // The tab goes there from the pages port: a same-site navigation
  const nav = await send(api, url.pathname + url.search, {
    host: `${host}:${api}`,
    "tailscale-user-login": login,
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  })
  expect(nav.status).toBe(200)
  expect(server.launched()).toBe("")
})

test("with no desk, the CLI prints tailnet URLs and opens nothing", async () => {
  const server = await startRemoteServer({ config: { desk: false } })
  onTestFinished(server.stop)
  const api = server.pages - 1
  writeFileSync(join(server.root, "doc.md"), "# Doc")
  const doc = await server.cli(["tool", "doc", "doc.md"])
  expect(doc.stdout).toMatch(
    new RegExp(`^https://${host}:${api}/view/doc/[^/]+/\\?in=tab\n$`),
  )
  writeFileSync(join(server.root, "index.html"), "<p>page</p>")
  const page = await server.cli(["tool", "page", "index.html"])
  expect(page.stdout).toMatch(
    new RegExp(`^https://${host}:${server.pages}/view/page/[^/]+/\\?in=tab\n$`),
  )
  const url = await server.cli(["tool", "page", "https://example.com/"])
  expect(url.stdout).toBe("https://example.com/\n")
  const dashboard = await server.cli(["tool", "dashboard"])
  expect(dashboard.stdout).toBe(
    "dashboard: no page open, and none opened since desk is off\n",
  )
  expect(server.launched()).toBe("")
})

test("with no desk, a desk following on the tailnet hears of each page the CLI shows", async () => {
  const server = await startRemoteServer({ config: { desk: false } })
  onTestFinished(server.stop)
  const api = server.pages - 1
  /** /shown on the API port, as Serve forwards it from `user` */
  const shown = (user: string, method = "GET") =>
    request(`${server.origin}/shown`, {
      method,
      headers: { host: `${host}:${api}`, "tailscale-user-login": user },
    }).end(method === "POST" ? JSON.stringify({}) : undefined)
  const [res] = (await once(shown(login), "response")) as [IncomingMessage]
  onTestFinished(() => void res.destroy())
  expect(res.statusCode).toBe(200)
  expect(res.headers["content-type"]).toBe("text/event-stream")
  res.setEncoding("utf8")
  let stream = ""
  res.on("data", (chunk: string) => (stream += chunk))
  /** The events so far */
  const events = () =>
    [...stream.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data))

  // A desk is following, so $BROWSER isn't given the pages
  const BROWSER = join(server.root, "browser")
  writeFileSync(BROWSER, `#!/bin/sh\necho "$@" >> ${server.root}/opened\n`, { mode: 0o755 })
  writeFileSync(join(server.root, "doc.md"), "# Doc")
  const doc = new URL(
    (await server.cli(["tool", "doc", "doc.md"], { BROWSER })).stdout.trim(),
  )
  writeFileSync(join(server.root, "index.html"), "<p>page</p>")
  const page = new URL(
    (await server.cli(["tool", "page", "index.html"], { BROWSER })).stdout.trim(),
  )
  execFileSync("jj", ["git", "init"], { cwd: server.root, stdio: "pipe" })
  const diff = new URL(
    (await server.cli(["tool", "diff", "-r", "@"], { BROWSER })).stdout.trim(),
  )
  expect(existsSync(join(server.root, "opened"))).toBe(false)
  // The page's own URL, as the CLI printed it, with no host in the event
  const at = (url: URL) => url.pathname + url.search
  const expected = [
    { path: at(doc), name: "doc.md", kind: "doc" },
    // An index.html's window is named after its directory
    { path: at(page), name: basename(server.root), kind: "page" },
    { path: at(diff), name: "skepsis", kind: "skepsis" },
  ]
  for (let i = 0; i < 50 && events().length < 3; i++) await delay(20)
  expect(events()).toEqual(expected)
  // Only the CLI on this machine says what it showed
  const [posted] = (await once(shown(login, "POST"), "response")) as [IncomingMessage]
  posted.resume()
  expect(posted.statusCode).toBe(403)
  const [other] = (await once(shown("other"), "response")) as [IncomingMessage]
  other.resume()
  expect(other.statusCode).toBe(403)

  // Once the desk hangs up, none follows, so $BROWSER gets the next page
  res.destroy()
  const followers = async () => {
    const posted = await fetch(`${server.origin}/shown`, {
      method: "POST",
      body: JSON.stringify(expected[0]),
    })
    return ((await posted.json()) as { followers: number }).followers
  }
  for (let i = 0; i < 50 && (await followers()); i++) await delay(20)
  const again = await server.cli(["tool", "doc", "doc.md"], { BROWSER })
  expect(readFileSync(join(server.root, "opened"), "utf8")).toBe(again.stdout)
  expect(server.launched()).toBe("")
})

test("a desk's server has no /shown, as its CLI shows its pages itself", async () => {
  const server = await startRemoteServer({ config: { desk: true } })
  onTestFinished(server.stop)
  expect((await fetch(`${server.origin}/shown`)).status).toBe(404)
})

test("with no desk and none following, $BROWSER gets each URL the CLI prints, unless --remote", async () => {
  const server = await startRemoteServer({ config: { desk: false } })
  onTestFinished(server.stop)
  const opened = join(server.root, "opened")
  const BROWSER = join(server.root, "browser")
  writeFileSync(BROWSER, `#!/bin/sh\necho "$@" >> ${opened}\n`, { mode: 0o755 })
  writeFileSync(join(server.root, "doc.md"), "# Doc")
  const doc = await server.cli(["tool", "doc", "doc.md"], { BROWSER })
  expect(doc.stdout).toMatch(/^https:.*\/view\/doc\//)
  const url = await server.cli(["tool", "page", "https://example.com/"], { BROWSER })
  execFileSync("jj", ["git", "init"], { cwd: server.root, stdio: "pipe" })
  const diff = await server.cli(["tool", "diff", "-r", "@"], { BROWSER })
  expect(diff.stdout).toMatch(/^https:.*\/view\/skepsis\//)
  expect(readFileSync(opened, "utf8")).toBe(doc.stdout + url.stdout + diff.stdout)
  // --remote asks for the URL alone
  await server.cli(["tool", "doc", "doc.md", "--remote"], { BROWSER })
  await server.cli(["tool", "diff", "-r", "@", "--remote"], { BROWSER })
  expect(readFileSync(opened, "utf8")).toBe(doc.stdout + url.stdout + diff.stdout)
  // One that fails is reported, and the URL is still printed
  writeFileSync(BROWSER, "#!/bin/sh\necho no app >&2; exit 1\n", { mode: 0o755 })
  const failed = await server.cli(["tool", "doc", "doc.md"], { BROWSER })
  expect(failed.stdout).toBe(doc.stdout)
  expect(failed.stderr).toContain("didn't open the page: no app")
  writeFileSync(BROWSER, "#!/bin/sh\nexit 3\n", { mode: 0o755 })
  const silent = await server.cli(["tool", "doc", "doc.md"], { BROWSER })
  expect(silent.stderr).toContain("didn't open the page: it exited with 3")
  expect(server.launched()).toBe("")
})

test("a bad config stops the server and the CLI, saying where and why", async () => {
  await expect(startRemoteServer({ config: { desks: false } })).rejects.toThrow(
    /config\.json has an unknown key "desks"/,
  )
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  mkdirSync(dirname(server.configFile), { recursive: true })
  writeFileSync(server.configFile, '{"desk": "no"}')
  const dashboard = await server.cli(["tool", "dashboard"])
  expect(dashboard.code).toBe(1)
  expect(dashboard.stderr).toBe(`ah: ${server.configFile}: desk should be a boolean\n`)
})

/** A Rex with one tab, whose one pane is b1, that notes each tab title set
 * in $HOME/labels. Its event stream ends after a second, and the server
 * reads the tab again when it starts another. */
const oneTab = `case "$*" in
  *" events "*) sleep 1 ;;
  *session.list_blocks*) echo '{"blocks":[]}' ;;
  *session.list*) echo '{"sessions":[{"session_id":"s1"}]}' ;;
  *session.view*) echo '${JSON.stringify({
    active_window_id: "w1",
    windows: [
      {
        window_id: "w1",
        label: "",
        focused_block_id: "b1",
        layers: [{ blocks: [{ block_id: "b1" }] }],
      },
    ],
  })}' ;;
  *set_window_label*) echo "$*" >> "$HOME/labels"; echo '{}' ;;
  *) echo '{}' ;;
esac`

test("with titles off, the server sets no tab title", async () => {
  /** The titles set within `ms` of the pane's shell reporting its label */
  const labels = async (ms: number, config?: object) => {
    const server = await startRemoteServer({ config, rex: oneTab })
    onTestFinished(server.stop)
    await server.cli(["hook", "shell", "mylabel"], { REX_BLOCK: "b1" })
    const file = join(server.root, "labels")
    const set = () => (existsSync(file) ? readFileSync(file, "utf8") : "")
    const start = Date.now()
    // The fake creates the file before it writes the line
    while (Date.now() - start < ms && !set()) await delay(50)
    return { set: set(), took: Date.now() - start }
  }
  // With titles on, the shell's label is the tab's title
  const on = await labels(5000)
  expect(on.set).toContain("mylabel")
  expect((await labels(Math.max(1000, 3 * on.took), { titles: false })).set).toBe("")
})

test("nothing may frame the API port, and only the dashboard the pages port", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  const csp = async (url: string) =>
    (await fetch(url)).headers.get("content-security-policy")
  const doc = server.origin + (await server.bind("doc.md", "![shot](shot.png)"))
  writeFileSync(`${server.root}/shot.png`, "")
  const none = "frame-ancestors 'none'"
  expect(await csp(doc)).toBe(none)
  expect(await csp(`${server.origin}/status`)).toBe(none)
  // Local media keeps its own policy as well
  expect(await csp(`${doc}local?path=shot.png`)).toBe(`sandbox, ${none}`)
  const page = await server.bind("index.html", "<p>page</p>")
  const api = server.pages - 1
  expect(await csp(`http://127.0.0.1:${server.pages}${page}`)).toBe(
    `frame-ancestors 'self' http://localhost:${api} http://127.0.0.1:${api} https://${host}:${api}`,
  )
})

/** A GET of `path` on `port`, as Serve forwards it from a browser on the
 * tailnet, with `headers` added, or from loopback with `local`: its status,
 * headers, and body as sent */
async function tailnetFetch(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  local = false,
) {
  const serve = { host: `${host}:${port}`, "tailscale-user-login": login }
  const req = request(`http://127.0.0.1:${port}${path}`, {
    headers: { ...(local ? {} : serve), ...headers },
  }).end()
  const [res] = (await once(req, "response")) as [IncomingMessage]
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk)
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }
}

test("bundles and stylesheets come compressed to the tailnet, and as a 304 once the browser has them", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  const api = server.pages - 1
  for (const [port, path] of [
    [api, "/github-markdown.css"],
    [server.pages, "/view/page/chat.js"],
  ] as const) {
    const plain = await tailnetFetch(port, path)
    expect(plain.status).toBe(200)
    expect(plain.headers["content-encoding"]).toBeUndefined()
    expect(plain.headers["cache-control"]).toBe("no-cache")
    const etag = plain.headers.etag!
    expect(etag).toMatch(/^W\/"/)
    for (const [encoding, decode] of [
      ["br", brotliDecompressSync],
      ["gzip", gunzipSync],
    ] as const) {
      const res = await tailnetFetch(port, path, { "accept-encoding": encoding })
      expect(res.headers["content-encoding"]).toBe(encoding)
      expect(res.headers.vary).toBe("accept-encoding")
      expect(res.headers.etag).toBe(etag)
      expect(res.body.length).toBeLessThan(plain.body.length / 2)
      expect(decode(res.body).equals(plain.body)).toBe(true)
    }
    const cached = await tailnetFetch(port, path, {
      "accept-encoding": "br",
      "if-none-match": etag,
    })
    expect(cached.status).toBe(304)
    expect(cached.body.length).toBe(0)
    // On loopback the bytes go as they are
    const local = await tailnetFetch(port, path, { "accept-encoding": "br" }, true)
    expect(local.headers["content-encoding"]).toBeUndefined()
    expect(local.body.equals(plain.body)).toBe(true)
  }
})

test("an event stream to the tailnet isn't compressed, and its events arrive as sent", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  const api = server.pages - 1
  const req = request(`${server.origin}/view/dashboard/events`, {
    headers: {
      host: `${host}:${api}`,
      "tailscale-user-login": login,
      "accept-encoding": "br",
    },
  }).end()
  const [res] = (await once(req, "response")) as [IncomingMessage]
  onTestFinished(() => void res.destroy())
  expect(res.headers["content-type"]).toBe("text/event-stream")
  expect(res.headers["content-encoding"]).toBeUndefined()
  res.setEncoding("utf8")
  let stream = ""
  res.on("data", (chunk: string) => (stream += chunk))
  for (let i = 0; i < 50 && !stream.includes("event: hello"); i++) await delay(20)
  expect(stream).toContain("event: hello")
})

test("a range request for a doc's image is sent as it is", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"<rect/>".repeat(300)}</svg>`
  writeFileSync(join(server.root, "pic.svg"), svg)
  const doc = await server.bind("doc.md", "![pic](pic.svg)")
  const path = `${doc}local?path=pic.svg`
  const br = { "accept-encoding": "br" }
  const ranged = await tailnetFetch(server.pages - 1, path, { ...br, range: "bytes=0-99" })
  expect(ranged.headers["content-encoding"]).toBeUndefined()
  expect(ranged.body.toString()).toBe(svg)
  // Without the range, it's compressed like any SVG
  const whole = await tailnetFetch(server.pages - 1, path, br)
  expect(whole.headers["content-encoding"]).toBe("br")
})
