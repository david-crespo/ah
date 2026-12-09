import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { expect, onTestFinished, test } from "vitest"
import { followHost } from "./follow.ts"
import type { WindowOptions } from "../platform/window.ts"
import { VIEWS } from "./windows.ts"

/** A server on loopback that answers each request with `respond` */
async function serve(respond: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(respond)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A host's /shown on loopback: each request gets an event stream, kept in
 * `streams` for the test to write to or drop, unless `respond` answers it */
async function host(respond?: (res: ServerResponse) => void) {
  const streams: ServerResponse[] = []
  let requests = 0
  const origin = await serve((req, res) => {
    if (req.url !== "/shown") return res.writeHead(404).end()
    requests++
    if (respond) return respond(res)
    res.writeHead(200, { "content-type": "text/event-stream" }).write(":\n\n")
    streams.push(res)
  })
  const port = Number(new URL(origin).port)
  return {
    origin,
    pages: `http://127.0.0.1:${port + 1}`,
    streams,
    requests: () => requests,
    send: (event: unknown) => {
      const data = typeof event === "string" ? event : JSON.stringify(event)
      for (const res of streams) res.write(`data: ${data}\n\n`)
    },
  }
}

/** Follow `origin`, noting each window shown and each line logged */
function follow(origin: string, heartbeatMs?: number) {
  const shown: { url: string; options: WindowOptions }[] = []
  const logged: string[] = []
  const follower = followHost(
    origin,
    async (url, options) => void shown.push({ url, options }),
    {
      heartbeatMs,
      log: (line) => logged.push(line),
    },
  )
  onTestFinished(() => follower.close())
  return { shown, logged, close: () => follower.close() }
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await delay(10)
  expect(done()).toBe(true)
}

const doc = {
  path: "/view/doc/notes~abc~sig/?in=tab",
  name: "notes.md",
  kind: "doc",
}

test("a page the host shows opens at the host's origin from the config, on its view's port, in a window that keeps both ports", async () => {
  const h = await host()
  const { shown, logged } = follow(h.origin)
  await until(() => h.streams.length === 1)
  h.send({ ...doc, path: `${doc.path}#top` })
  h.send({ path: "/view/page/plan~def~sig/", name: "plan", kind: "page" })
  h.send({ path: "/view/skepsis/xyz~sig/", name: "🙂 review", kind: "skepsis" })
  await until(() => shown.length === 3)
  const origins = [h.origin, h.pages]
  expect(shown).toEqual([
    {
      url: `${h.origin}/view/doc/notes~abc~sig/?in=window`,
      options: { name: "notes.md", badge: "N", color: VIEWS.doc.color, origins },
    },
    {
      url: `${h.pages}/view/page/plan~def~sig/?in=window`,
      options: { name: "plan", badge: "P", color: VIEWS.page.color, origins },
    },
    {
      url: `${h.origin}/view/skepsis/xyz~sig/?in=window`,
      // The emoji whole, not half of it
      options: { name: "🙂 review", badge: "🙂", color: VIEWS.skepsis.color, origins },
    },
  ])
  expect(logged).toEqual([`ah: following ${h.origin}`])
})

test("the window's query is the desk's, with only the host's choices of how to show the page", async () => {
  const h = await host()
  const { shown } = follow(h.origin)
  await until(() => h.streams.length === 1)
  const queries = [
    ["?in=window", "?in=window"],
    ["?in=dashboard", "?in=window"],
    ["?", "?in=window"],
    ["?in=tab&poll-ms=1&x=%00&in=dashboard", "?in=window"],
    [
      "?chat=off&editor=off&diff-from=main%40origin",
      "?in=window&chat=off&editor=off&diff-from=main%40origin",
    ],
    ["?diff-from=", "?in=window&diff-from="],
  ]
  for (const [query] of queries) h.send({ ...doc, path: `/view/doc/x/${query}` })
  await until(() => shown.length === queries.length)
  expect(shown.map((s) => s.url)).toEqual(
    queries.map(([, query]) => `${h.origin}/view/doc/x/${query}`),
  )
})

test.each([
  ["another origin", { ...doc, path: "https://evil.example/view/doc/x/" }],
  ["a path that starts another origin", { ...doc, path: "//evil.example/view/doc/x/" }],
  [
    "a backslash that starts another origin",
    { ...doc, path: "/\\evil.example/view/doc/x/" },
  ],
  ["a path that climbs out of /view/", { ...doc, path: "/view/doc/../../status/" }],
  ["a path below a page", { ...doc, path: "/view/doc/x/thread" }],
  ["another view's path", { ...doc, path: "/view/dashboard/" }],
  ["a path that isn't its kind's", { ...doc, path: "/view/skepsis/x/" }],
  ["an unknown kind", { ...doc, kind: "terminal" }],
  ["a name over 200 bytes", { ...doc, name: "x".repeat(201) }],
  ["a name of 51 four-byte characters", { ...doc, name: "🙂".repeat(51) }],
  ["a name with a control character", { ...doc, name: "a\nb" }],
  ["an empty name", { ...doc, name: "" }],
  ["no path", { ...doc, path: undefined }],
  ["data that isn't JSON", "{path"],
])("an event with %s is refused", async (_, event) => {
  const h = await host()
  const { shown, logged } = follow(h.origin)
  await until(() => h.streams.length === 1)
  h.send(event)
  // The next one shows, so the first was read and refused
  h.send(doc)
  await until(() => shown.length === 1)
  expect(shown[0].url).toBe(`${h.origin}/view/doc/notes~abc~sig/?in=window`)
  expect(logged[1]).toMatch(`ah: refused a page from ${h.origin}`)
})

// The host's own origin, with a username and password, and the same port
test.each([
  ["a whole URL", (h: string) => h.replace("//", "//user:pass@")],
  ["a path that starts one", (h: string) => h.replace("http://", "//user:pass@")],
])("credentials in %s are refused", async (_, withCredentials) => {
  const h = await host()
  const { shown, logged } = follow(h.origin)
  await until(() => h.streams.length === 1)
  h.send({ ...doc, path: `${withCredentials(h.origin)}/view/doc/x/` })
  h.send(doc)
  await until(() => shown.length === 1)
  expect(shown[0].url).toBe(`${h.origin}/view/doc/notes~abc~sig/?in=window`)
  expect(logged[1]).toMatch(`ah: refused a page from ${h.origin}`)
})

test("a host gets 10 windows a minute, and the rest are dropped with one line", async () => {
  const h = await host()
  const { shown, logged } = follow(h.origin)
  await until(() => h.streams.length === 1)
  for (let i = 0; i < 15; i++) h.send({ ...doc, path: `/view/doc/n${i}/` })
  h.send("{path")
  await until(() => logged.length === 3 && shown.length === 10)
  expect(shown.map(({ url }) => url)).toEqual(
    Array.from({ length: 10 }, (_, i) => `${h.origin}/view/doc/n${i}/?in=window`),
  )
  expect(logged).toEqual([
    `ah: following ${h.origin}`,
    `ah: ${h.origin} showed over 10 pages in a minute, so the rest get no window until it slows down`,
    expect.stringMatching(`^ah: refused a page from ${h.origin}`),
  ])
})

test("a redirect isn't followed", async () => {
  let elsewhere = 0
  const target = await serve((_, res) => {
    elsewhere++
    res.writeHead(200, { "content-type": "text/event-stream" }).write(":\n\n")
  })
  const h = await host((res) => res.writeHead(302, { location: `${target}/shown` }).end())
  const { logged } = follow(h.origin)
  await until(() => logged.length === 1)
  expect(logged[0]).toMatch(`ah: can't reach ${h.origin}`)
  expect(elsewhere).toBe(0)
})

test("a response that isn't an event stream is refused", async () => {
  const h = await host((res) =>
    res
      .writeHead(200, { "content-type": "text/plain" })
      .end(`data: ${JSON.stringify(doc)}\n\n`),
  )
  const { shown, logged } = follow(h.origin)
  await until(() => logged.length === 1)
  expect(logged[0]).toBe(
    `ah: can't reach ${h.origin} (content type text/plain), trying again`,
  )
  expect(shown).toEqual([])
})

test("a stream that ends as soon as it starts is tried again less and less often", async () => {
  const h = await host((res) =>
    res.writeHead(200, { "content-type": "text/event-stream" }).end(),
  )
  follow(h.origin)
  // Tried at once, after a second, then after two more
  await delay(2500)
  expect(h.requests()).toBe(2)
})

test("it follows the host again after the stream drops, saying so once each way", async () => {
  const h = await host()
  const { shown, logged } = follow(h.origin)
  await until(() => h.streams.length === 1)
  h.streams[0].destroy()
  await until(() => h.streams.length === 2)
  h.send(doc)
  await until(() => shown.length === 1)
  expect(logged).toEqual([
    `ah: following ${h.origin}`,
    expect.stringMatching(`^ah: lost ${h.origin} \\(.*\\), trying again$`),
    `ah: following ${h.origin}`,
  ])
})

test("a stream silent for more than two heartbeats counts as dropped", async () => {
  const h = await host()
  const { logged } = follow(h.origin, 20)
  await until(() => h.streams.length === 2)
  expect(logged[1]).toBe(`ah: lost ${h.origin} (no heartbeat), trying again`)
})

test("closing stops it, hanging up and not trying again", async () => {
  const h = await host()
  const { close } = follow(h.origin)
  await until(() => h.streams.length === 1)
  const hungUp = once(h.streams[0], "close")
  close()
  await hungUp
  await delay(1200)
  expect(h.streams.length).toBe(1)
})
