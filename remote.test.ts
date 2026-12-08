import { once } from "node:events"
import { writeFileSync } from "node:fs"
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
