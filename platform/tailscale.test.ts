import { afterEach, expect, test, vi } from "vitest"
import { gateRequest, type Tailscale } from "./origin.ts"
import { isPortServed, parseTailscaleStatus, TailscaleIdentity } from "./tailscale.ts"

test("parseTailscaleStatus reads Self.DNSName and the matching user's LoginName", () => {
  const json = JSON.stringify({
    Self: { DNSName: "mac.tail1234.ts.net.", UserID: 42 },
    User: { "42": { LoginName: "alice@example.com" } },
  })
  expect(parseTailscaleStatus(json)).toEqual({
    host: "mac.tail1234.ts.net",
    login: "alice@example.com",
  })
  expect(parseTailscaleStatus("not json")).toBeNull()
  expect(
    parseTailscaleStatus(JSON.stringify({ Self: { DNSName: "" }, User: {} })),
  ).toBeNull()
  expect(
    parseTailscaleStatus(
      JSON.stringify({ Self: { DNSName: "mac.ts.net.", UserID: 42 }, User: {} }),
    ),
  ).toBeNull()
})

// A tagged node has no user: its UserID is a placeholder whose login is the
// node's own tailnet name, as `tailscale status --json` has it on a tagged VM
const tagged = JSON.stringify({
  Self: { DNSName: "vm.tail1234.ts.net.", UserID: 7, Tags: ["tag:dev"] },
  User: { 7: { LoginName: "vm.tail1234.ts.net" } },
})

test("a tagged node's status gives the host, and the owner as the login", () => {
  expect(parseTailscaleStatus(tagged, "alice@example.com")).toEqual({
    host: "vm.tail1234.ts.net",
    login: "alice@example.com",
  })
  // With no owner and no login, no identity
  expect(parseTailscaleStatus(tagged)).toBeNull()
  for (const status of [
    { Self: { DNSName: "vm.tail1234.ts.net." } },
    {
      Self: { DNSName: "vm.tail1234.ts.net.", UserID: 7, Tags: ["tag:dev"] },
      User: {},
    },
    { Self: { DNSName: "vm.tail1234.ts.net.", UserID: 7 }, User: { 7: { LoginName: "" } } },
  ]) {
    expect(parseTailscaleStatus(JSON.stringify(status))).toBeNull()
    expect(parseTailscaleStatus(JSON.stringify(status), "alice@example.com")).toEqual({
      host: "vm.tail1234.ts.net",
      login: "alice@example.com",
    })
  }
})

test("the owner wins over the login the status reports", () => {
  const json = JSON.stringify({
    Self: { DNSName: "mac.tail1234.ts.net.", UserID: 42 },
    User: { "42": { LoginName: "bob@example.com" } },
  })
  expect(parseTailscaleStatus(json, "alice@example.com")?.login).toBe("alice@example.com")
})

test("isPortServed checks that https://<host>:<port> proxies to localhost:<port>", () => {
  const config = {
    Web: {
      "mac.ts.net:7420": { Handlers: { "/": { Proxy: "http://127.0.0.1:7420" } } },
      "mac.ts.net:7421": { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } },
    },
  }
  expect(isPortServed(7420, "mac.ts.net", config)).toBe(true)
  expect(isPortServed(7421, "mac.ts.net", config)).toBe(false)
  expect(isPortServed(7422, "mac.ts.net", config)).toBe(false)
})

const ts = { host: "mac.tail1234.ts.net", login: "alice@example.com" }

/** An identity whose reads are counted and finish when `finish` is called */
function identity() {
  const reads: ((t: Tailscale | null) => void)[] = []
  const held = new TailscaleIdentity(() => {
    const { promise, resolve } = Promise.withResolvers<Tailscale | null>()
    reads.push(resolve)
    return promise
  })
  return { held, reads, finish: (t: Tailscale | null) => reads.at(-1)!(t) }
}

const request = (host: string, login = ts.login) =>
  gateRequest("/", new Headers({ host, "tailscale-user-login": login }))

afterEach(() => {
  vi.useRealTimers()
})

test("a request on a tailnet name the identity doesn't have reads it again, and passes", async () => {
  const { held, reads, finish } = identity()
  const first = held.allows(7420, undefined, request(`${ts.host}:7420`))
  // Another, during the read, waits for it rather than reading again
  const second = held.allows(7420, undefined, request(`${ts.host}:7420`))
  expect(reads).toHaveLength(1)
  finish(ts)
  expect(await first).toBe(true)
  expect(await second).toBe(true)
  expect(held.current).toEqual(ts)
})

test("local requests skip discovery and remote requests refresh the identity after expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { held, reads, finish } = identity()
  void held.refresh()
  finish(ts)
  await held.refresh()
  // Not a tailnet name, our own name with another login, and a local request
  expect(await held.allows(7420, undefined, request("evil.example:7420"))).toBe(false)
  expect(
    await held.allows(7420, undefined, request(`${ts.host}:7420`, "bob@example.com")),
  ).toBe(false)
  const local = gateRequest("/", new Headers({ host: "127.0.0.1:7420" }))
  expect(await held.allows(7420, undefined, local)).toBe(true)
  expect(reads).toHaveLength(1)
  vi.advanceTimersByTime(30_000)
  // A name it doesn't have, as after the machine's was changed
  const renamed = held.allows(7420, undefined, request("new.tail1234.ts.net:7420"))
  expect(reads).toHaveLength(2)
  finish({ ...ts, host: "new.tail1234.ts.net" })
  expect(await renamed).toBe(true)
})

test("reads are at most every 30 seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { held, reads, finish } = identity()
  const tailnet = () => held.allows(7420, undefined, request(`${ts.host}:7420`))
  // Tailscale isn't connected yet
  const first = tailnet()
  finish(null)
  expect(await first).toBe(false)
  vi.advanceTimersByTime(29_999)
  expect(await tailnet()).toBe(false)
  expect(reads).toHaveLength(1)
  vi.advanceTimersByTime(1)
  const connected = tailnet()
  expect(reads).toHaveLength(2)
  finish(ts)
  expect(await connected).toBe(true)
})

test("an expired login cannot authorize the next request on the same host", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const { held, finish } = identity()
  const first = held.refresh()
  finish(ts)
  await first
  vi.advanceTimersByTime(30_000)
  const former = held.allows(7420, undefined, request(ts.host + ":7420"))
  finish({ ...ts, login: "new@example.com" })
  expect(await former).toBe(false)
  expect(
    await held.allows(7420, undefined, request(ts.host + ":7420", "new@example.com")),
  ).toBe(true)
})

test.each([
  ["http://localhost:7420/", true],
  ["http://other:7420", false],
  ["https://127.0.0.1:7420", false],
  ["http://127.0.0.1:7420/app", false],
])("checks the Serve proxy target %s", (proxy, expected) => {
  expect(
    isPortServed(7420, ts.host, {
      Web: { [ts.host + ":7420"]: { Handlers: { "/": { Proxy: proxy } } } },
    }),
  ).toBe(expected)
})

test("a read that fails keeps the identity it had", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  let read = async (): Promise<Tailscale | null> => ts
  const held = new TailscaleIdentity(() => read())
  await held.refresh()
  vi.advanceTimersByTime(30_000)
  read = async () => {
    throw new Error("tailscale status timed out")
  }
  expect(await held.allows(7420, undefined, request(`${ts.host}:7420`))).toBe(true)
  // Logged out is an answer, and drops it
  vi.advanceTimersByTime(30_000)
  read = async () => null
  expect(await held.allows(7420, undefined, request(`${ts.host}:7420`))).toBe(false)
})
