import { expect, test } from "vitest"
import { frameAncestors, gateRequest, requestGate, requestOrigin } from "./origin.ts"

const api = requestGate(7420)
const headers = (more: Record<string, string>) =>
  gateRequest("/", new Headers({ host: "127.0.0.1:7420", ...more }))

test("the API port takes its own pages and the CLI", () => {
  expect(api(headers({}))).toEqual(true)
  expect(
    api(headers({ origin: "http://127.0.0.1:7420", "sec-fetch-site": "same-origin" })),
  ).toEqual(true)
  expect(api(headers({ "sec-fetch-site": "none" }))).toEqual(true)
})

test("the API port refuses html pages, whatever the request", () => {
  // A fetch or WebSocket from an html page
  expect(api(headers({ origin: "http://127.0.0.1:7421" }))).toEqual(false)
  // A no-cors GET (an <img>, a <script>) carries no Origin; the port differs,
  // so it's same-site, not same-origin
  expect(api(headers({ "sec-fetch-site": "same-site" }))).toEqual(false)
  expect(api(headers({ "sec-fetch-site": "cross-site" }))).toEqual(false)
})

test("a Host other than the port's is refused, against DNS rebinding", () => {
  expect(api(gateRequest("/", { host: "evil.example:7420" }))).toEqual(false)
  expect(api(gateRequest("/", { host: "127.0.0.1:7421" }))).toEqual(false)
})

const pages = requestGate(7421, { framedBy: 7420 })
const pageHeaders = (more: Record<string, string>) =>
  gateRequest("/", new Headers({ host: "127.0.0.1:7421", ...more }))

test("the pages port takes the dashboard's frame of a page", () => {
  const frame = { "sec-fetch-site": "same-site", "sec-fetch-dest": "iframe" }
  expect(pages(pageHeaders({ ...frame, "sec-fetch-mode": "navigate" }))).toEqual(true)
})

test("the pages port refuses other same-site requests", () => {
  // A fetch from the API port's pages, or another localhost app's
  expect(
    pages(pageHeaders({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" })),
  ).toEqual(false)
  // A top-level navigation from another port
  const nav = { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }
  expect(pages(pageHeaders({ ...nav, "sec-fetch-dest": "document" }))).toEqual(false)
  // A frame from another site
  const frame = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }
  expect(pages(pageHeaders({ ...frame, "sec-fetch-site": "cross-site" }))).toEqual(false)
})

test("the API port refuses frame loads", () => {
  const frame = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }
  expect(api(headers({ ...frame, "sec-fetch-site": "same-site" }))).toEqual(false)
})

const ts = { host: "mac.tail1234.ts.net", login: "alice@example.com" }
const tsApi = requestGate(7420, { tailscale: ts })
const tsPages = requestGate(7421, { framedBy: 7420, tailscale: ts })
const tsHeaders = (port: number, more: Record<string, string> = {}, path = "/") =>
  gateRequest(
    path,
    new Headers({
      host: `${ts.host}:${port}`,
      "tailscale-user-login": ts.login,
      ...more,
    }),
  )

test("an empty login on both sides admits nothing", () => {
  const empty = requestGate(7420, { tailscale: { host: ts.host, login: "" } })
  const logins: Record<string, string>[] = [{ "tailscale-user-login": "" }, {}]
  for (const login of logins)
    expect(
      empty(gateRequest("/", new Headers({ host: `${ts.host}:7420`, ...login }))),
    ).toEqual(false)
})

test("the Tailscale host requires our own login and refuses Funnel", () => {
  expect(
    tsApi(
      tsHeaders(7420, {
        origin: `https://${ts.host}:7420`,
        "sec-fetch-site": "same-origin",
      }),
    ),
  ).toEqual(true)
  // Login comparison is case-insensitive
  expect(tsApi(tsHeaders(7420, { "tailscale-user-login": "Alice@Example.com" }))).toEqual(
    true,
  )
  // Another tailnet user or missing login
  expect(tsApi(tsHeaders(7420, { "tailscale-user-login": "bob@example.com" }))).toEqual(
    false,
  )
  expect(tsApi(gateRequest("/", new Headers({ host: `${ts.host}:7420` })))).toEqual(false)
  // Funnel is always refused even if a login were somehow present
  expect(tsApi(tsHeaders(7420, { "tailscale-funnel-request": "?1" }))).toEqual(false)
  // Wrong port's Host
  expect(tsApi(tsHeaders(7421))).toEqual(false)
})

// One of ah's pages sending its tab to a page on the other port
const nav = {
  "sec-fetch-site": "same-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
}

test("the Tailscale host allows same-site top-level GET navigations to views, but not cross-site ones, cross-origin writes, or subresources", () => {
  expect(tsApi(tsHeaders(7420, nav, "/view/doc/x/"))).toEqual(true)
  expect(tsPages(tsHeaders(7421, nav, "/view/page/x/"))).toEqual(true)
  // A link on another site's page
  expect(
    tsApi(tsHeaders(7420, { ...nav, "sec-fetch-site": "cross-site" }, "/view/doc/x/")),
  ).toEqual(false)
  // A link tapped in another app has no initiating page
  expect(
    tsApi(tsHeaders(7420, { ...nav, "sec-fetch-site": "none" }, "/view/doc/x/")),
  ).toEqual(true)
  // A form POST navigation has Origin
  expect(
    tsApi(tsHeaders(7420, { ...nav, origin: `https://${ts.host}:7421` }, "/view/doc/x/")),
  ).toEqual(false)
  // A no-cors subresource or cross-origin fetch
  expect(
    tsApi(
      tsHeaders(
        7420,
        { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" },
        "/view/doc/x/",
      ),
    ),
  ).toEqual(false)
  // HTML page on 7421 cannot fetch API on 7420
  expect(
    tsApi(
      tsHeaders(7420, {
        origin: `https://${ts.host}:7421`,
        "sec-fetch-site": "same-site",
      }),
    ),
  ).toEqual(false)
  // Localhost refuses them, as from the pages port
  expect(
    tsApi(gateRequest("/view/doc/x/", new Headers({ host: "127.0.0.1:7420", ...nav }))),
  ).toEqual(false)
})

test("the Tailscale host refuses same-site navigations outside /view/", () => {
  for (const path of [
    "/",
    "/status",
    "/core/trackers",
    "/view",
    "/view/../status",
    "http://[::1",
  ])
    expect(tsApi(tsHeaders(7420, nav, path))).toEqual(false)
  // The user's own navigation still reaches them
  expect(tsApi(tsHeaders(7420, { ...nav, "sec-fetch-site": "none" }, "/status"))).toEqual(
    true,
  )
})

test("the Tailscale host takes a page's own WebSocket, and no other origin's", () => {
  // Browsers send Origin on a WebSocket, and Sec-Fetch-Mode websocket or no
  // Sec-Fetch headers at all
  const socket = (port: number, origin: string, more: Record<string, string> = {}) =>
    tsHeaders(port, { origin, ...more }, "/view/page/x/_ah/socket")
  const both: Record<string, string>[] = [
    {},
    { "sec-fetch-mode": "websocket", "sec-fetch-site": "same-origin" },
  ]
  for (const more of both) {
    expect(tsPages(socket(7421, `https://${ts.host}:7421`, more))).toEqual(true)
    expect(tsApi(socket(7420, `https://${ts.host}:7420`, more))).toEqual(true)
  }
  expect(tsApi(socket(7420, `https://${ts.host}:7421`))).toEqual(false)
  expect(tsPages(socket(7421, "https://evil.example"))).toEqual(false)
})

test("a same-site frame from another tailnet origin loads, and frame-ancestors keeps it out", () => {
  // Every machine and port on the tailnet is same-site, so the gate can't
  // tell the API port's frame from another app's
  const frame = {
    "sec-fetch-site": "same-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "iframe",
  }
  expect(tsPages(tsHeaders(7421, frame, "/view/page/x/"))).toEqual(true)
  expect(frameAncestors(7420, ts)).not.toContain("other.tail1234.ts.net")
  expect(frameAncestors(7420, ts)).not.toContain(`https://${ts.host}:8443`)
  // The API port takes no frames
  expect(tsApi(tsHeaders(7420, frame, "/view/doc/x/"))).toEqual(false)
})

test("a login header with another Host gets nothing from it", () => {
  const login = { "tailscale-user-login": ts.login }
  for (const host of [
    "127.0.0.1:7420",
    "evil.example:7420",
    `other.tail1234.ts.net:7420`,
    ts.host,
  ])
    expect(tsApi(gateRequest("/", new Headers({ host, ...login })))).toEqual(false)
})

test("a request tailscale serve proxied gets no local rules from its Host", () => {
  // What serve adds to a tailnet peer's request, a Funnel request, and one
  // from a tagged node, which has no login
  const peer = {
    "x-forwarded-host": "127.0.0.1:7420",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "100.64.0.2",
    "tailscale-user-login": "bob@example.com",
  }
  const { "tailscale-user-login": _, ...tagged } = peer
  const funnel = { ...tagged, "tailscale-funnel-request": "?1" }
  for (const gate of [api, tsApi])
    for (const proxy of [peer, tagged, funnel])
      for (const host of ["127.0.0.1:7420", "localhost:7420"])
        expect(gate(gateRequest("/", new Headers({ host, ...proxy })))).toEqual(false)
  // Any one of them is enough, with or without a Host, on either kind of
  // headers
  for (const [name, value] of Object.entries({ ...peer, ...funnel })) {
    expect(api(headers({ [name]: value }))).toEqual(false)
    expect(api(gateRequest("/", { [name]: value }))).toEqual(false)
  }
  // Our own login on the tailnet name still passes with them
  const { "tailscale-user-login": __, ...forwarded } = peer
  expect(tsApi(tsHeaders(7420, forwarded))).toEqual(true)
})

test("frameAncestors takes the Tailscale pages", () => {
  expect(frameAncestors(7420, ts)).toContain(`https://${ts.host}:7420`)
})

test("requestOrigin is the request's host, over HTTPS unless it's local", () => {
  const origin = (host?: string) =>
    requestOrigin(
      7421,
      new Request("http://127.0.0.1/", host ? { headers: { host } } : undefined),
    )
  expect(origin(`${ts.host}:7420`)).toBe(`https://${ts.host}:7421`)
  for (const host of ["127.0.0.1:7420", "localhost:7420", undefined])
    expect(origin(host)).toBe("http://127.0.0.1:7421")
})
