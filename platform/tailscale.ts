// Tailscale discovery: this machine's tailnet DNS name from `tailscale
// status --json`, with the login the server's gates admit: the config's
// owner, or else the logged-in user's, kept current for the gates. And a
// check for whether `tailscale serve` already forwards local ports on the
// same HTTPS ports.

import { isRecord, str } from "./guards.ts"
import { type GateRequest, requestGate, type Tailscale } from "./origin.ts"
import { run } from "./proc.ts"

/** Parse `tailscale status --json` into this node's tailnet hostname and
 * the login to admit: `owner`, or without one, the local user's. Null if
 * Tailscale has no DNS name, or there's no login either way, as on a tagged
 * node with no owner. */
export function parseTailscaleStatus(
  json: string,
  owner: string | null = null,
): Tailscale | null {
  let status: unknown
  try {
    status = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(status) || !isRecord(status.Self)) return null
  const dns = status.Self.DNSName
  if (typeof dns !== "string" || !dns) return null
  const user = isRecord(status.User) ? status.User[String(status.Self.UserID)] : null
  const login =
    owner ?? (isTagged(status) ? null : str(isRecord(user) ? user.LoginName : null))
  return login ? { host: dns.replace(/\.$/, ""), login } : null
}

/** Whether `status`, from `tailscale status --json`, is a tagged node's. A
 * tagged node's UserID is a placeholder user whose login is the node's own
 * tailnet name, which no person logs in as. */
const isTagged = (status: unknown) =>
  isRecord(status) &&
  isRecord(status.Self) &&
  Array.isArray(status.Self.Tags) &&
  status.Self.Tags.length > 0

/** `tailscale status --json`, or null when Tailscale isn't available.
 * Throws when the command times out, which says nothing either way. */
async function tailscaleStatus(): Promise<string | null> {
  const out = await run("tailscale", ["status", "--json"], { timeout: 5000 }).catch(
    () => null,
  )
  // Killed at the timeout
  if (out && out.code === null) throw new Error("tailscale status timed out")
  return out?.success ? out.stdout : null
}

/** This machine's tailnet DNS name and the login to admit, as
 * `parseTailscaleStatus` has them, or null when Tailscale isn't available.
 * Throws when the command times out. */
export async function tailscaleIdentity(
  owner: string | null = null,
): Promise<Tailscale | null> {
  const json = await tailscaleStatus()
  return json === null ? null : parseTailscaleStatus(json, owner)
}

/** Whether this machine is a tagged node, which has no login of its own to
 * admit, so the gates admit no one from the tailnet unless the config has
 * an `owner`. False when Tailscale can't say. */
export async function isTaggedNode(): Promise<boolean> {
  const json = await tailscaleStatus().catch(() => null)
  try {
    return json !== null && isTagged(JSON.parse(json))
  } catch {
    return false
  }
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
