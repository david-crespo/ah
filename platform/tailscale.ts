// Tailscale discovery: this machine's tailnet DNS name and the logged-in
// user's login from `tailscale status --json`, kept current for the
// server's gates, and a check for whether `tailscale serve` already forwards
// local ports on the same HTTPS ports.

import { isRecord } from "./guards.ts"
import { type GateRequest, requestGate, type Tailscale } from "./origin.ts"
import { run } from "./proc.ts"

/** Parse `tailscale status --json` into this node's tailnet hostname and the
 * local user's login, or null if Tailscale isn't logged in or has no DNS name */
export function parseTailscaleStatus(json: string): Tailscale | null {
  let status: unknown
  try {
    status = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(status) || !isRecord(status.Self) || !isRecord(status.User)) return null
  const dns = status.Self.DNSName
  const userId = status.Self.UserID
  if (
    typeof dns !== "string" ||
    !dns ||
    (typeof userId !== "number" && typeof userId !== "string")
  )
    return null
  const user = status.User[String(userId)]
  const login = isRecord(user) ? user.LoginName : null
  if (typeof login !== "string" || !login) return null
  return { host: dns.replace(/\.$/, ""), login }
}

/** This machine's tailnet DNS name and user login, or null when Tailscale
 * isn't available or logged in. Throws when the command times out, which
 * says nothing about either. */
export async function tailscaleIdentity(): Promise<Tailscale | null> {
  const out = await run("tailscale", ["status", "--json"], { timeout: 5000 }).catch(
    () => null,
  )
  // Killed at the timeout
  if (out && out.code === null) throw new Error("tailscale status timed out")
  return out?.success ? parseTailscaleStatus(out.stdout) : null
}

/** Shared, rate-limited discovery for remote requests and links. */
export class TailscaleIdentity {
  current: Tailscale | null = null
  #read: () => Promise<Tailscale | null>
  #reading: Promise<Tailscale | null> | null = null
  #readAt = -Infinity

  constructor(read = tailscaleIdentity) {
    this.#read = read
  }

  /** Read it again, unless a read began in the last 30 seconds: then the
   * one still in flight, or the current identity. A stream of requests
   * spawns `tailscale` at most that often. A read that fails leaves the
   * identity as it was. */
  refresh(): Promise<Tailscale | null> {
    if (this.#reading) return this.#reading
    if (Date.now() - this.#readAt < 30_000) return Promise.resolve(this.current)
    this.#readAt = Date.now()
    this.#reading = this.#read()
      .then(
        (identity) => (this.current = identity),
        () => this.current,
      )
      .finally(() => (this.#reading = null))
    return this.#reading
  }

  /** Whether `port`'s gate (origin.ts) takes `req`. A request on a tailnet
   * name is judged against the identity as of now, read again if the last
   * read is old. Any other gets the local rules. */
  async allows(
    port: number,
    framedBy: number | undefined,
    req: GateRequest,
  ): Promise<boolean> {
    const remote = req.host?.replace(/:\d+$/, "").endsWith(".ts.net")
    const tailscale = remote ? await this.refresh() : null
    return requestGate(port, { framedBy, tailscale })(req)
  }
}

/** The part of `tailscale serve status --json` we inspect */
export interface ServeConfig {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
}

/** Whether `config` proxies `https://<host>:<port>/` to localhost:`port` */
export function isPortServed(port: number, host: string, config: ServeConfig): boolean {
  const proxy = config.Web?.[`${host}:${port}`]?.Handlers?.["/"]?.Proxy
  if (typeof proxy !== "string") return false
  const target = URL.parse(proxy)
  return (
    target !== null &&
    ["127.0.0.1", "localhost"].some(
      (name) => target.href === new URL(`http://${name}:${port}/`).href,
    )
  )
}

/** The `tailscale serve` commands to run for those of `ports` not yet
 * served at `https://<host>:<port>`, or none if status couldn't be read */
export async function tailscaleServeHints(
  ports: number[],
  host: string,
): Promise<string[]> {
  const out = await run("tailscale", ["serve", "status", "--json"]).catch(() => null)
  if (!out?.success) return []
  let config: ServeConfig
  try {
    config = JSON.parse(out.stdout) as ServeConfig
  } catch {
    return []
  }
  return ports
    .filter((port) => !isPortServed(port, host, config))
    .map((port) => `tailscale serve --bg --https=${port} ${port}`)
}
