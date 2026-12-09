import { once } from "node:events"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { type IncomingMessage, request } from "node:http"
import { expect, onTestFinished, test } from "vitest"
import { WebSocket } from "ws"
import { host, login, startRemoteServer } from "./test/remote-server.ts"

test("the API port takes a tailnet request with our login, and no other", async () => {
  const server = await startRemoteServer()
  onTestFinished(server.stop)
  // node:http, since fetch won't send a Host other than the URL's
  const get = async (user: string) => {
    const req = request(server.origin + "/view/dashboard/", {
      headers: { host: `${host}:${server.pages - 1}`, "tailscale-user-login": user },
    }).end()
    const [res] = (await once(req, "response")) as [IncomingMessage]
    res.resume()
    return res.statusCode
  }
  expect(await get(login)).toBe(200)
  expect(await get("other")).toBe(403)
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
  const doc = await server.cli("tool", "doc", "doc.md")
  expect(doc.stdout).toMatch(
    new RegExp(`^https://${host}:${api}/view/doc/[^/]+/\\?in=tab\n$`),
  )
  writeFileSync(join(server.root, "index.html"), "<p>page</p>")
  const page = await server.cli("tool", "page", "index.html")
  expect(page.stdout).toMatch(
    new RegExp(`^https://${host}:${server.pages}/view/page/[^/]+/\\?in=tab\n$`),
  )
  const url = await server.cli("tool", "page", "https://example.com/")
  expect(url.stdout).toBe("https://example.com/\n")
  const dashboard = await server.cli("tool", "dashboard")
  expect(dashboard.stdout).toBe(
    "dashboard: no page open, and none opened since desk is off\n",
  )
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
  const dashboard = await server.cli("tool", "dashboard")
  expect(dashboard.code).toBe(1)
  expect(dashboard.stderr).toBe(`ah: ${server.configFile}: desk should be a boolean\n`)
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
