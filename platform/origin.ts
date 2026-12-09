// Which requests each of the server's ports takes. Locally the ports are on
// 127.0.0.1; remotely, `tailscale serve` maps the same port numbers over
// HTTPS on this machine's tailnet name. The Host check blocks DNS rebinding.
// Origin keeps out other origins' pages, html pages on their own port
// included, and Sec-Fetch-Site catches what Origin misses: a no-cors GET
// from another origin has no Origin, but says it's cross-origin. The CLI
// sends neither.
//
// For Tailscale requests, `tailscale serve` strips client-supplied identity
// headers and sets Tailscale-User-Login for tailnet peers (and
// Tailscale-Funnel-Request for public Funnel traffic). Requiring our own
// login blocks both Funnel and other users on a shared tailnet. Serve
// connects from loopback and forwards the Host its client sent, so a peer
// can send a local one. A request with any header serve adds therefore gets
// no local rules, whatever its Host. A link
// tapped in another app opens with no initiating page, as Sec-Fetch-Site
// none. Same-site top-level GET navigations to paths under /view/ also pass
// on the Tailscale host, so one of ah's pages can send its tab to a page on
// the other port. Same-site is any page on this tailnet's machines, so GET
// routes under /view/ must stay free of side effects; the path limit keeps
// them off the routes outside /view/, such as /status and /core/. A link on
// another site's page is refused, as locally.
//
// The pages port also takes the dashboard's frames of its pages. A frame
// load from the API port is same-site (ports don't count), the same as one
// from any other localhost app, so the gate lets in every same-site frame
// load and the pages' frame-ancestors keeps them out of anyone else's frames.

/** This machine's tailnet DNS name and the Tailscale login the gates admit */
export interface Tailscale {
  host: string
  login: string
}

/** What the gate reads of a request: its path and some of its headers */
export interface GateRequest {
  path: string
  host: string | null
  origin: string | null
  /** Sec-Fetch-Site */
  site: string | null
  /** Sec-Fetch-Mode and Sec-Fetch-Dest */
  mode: string | null
  dest: string | null
  /** Tailscale-User-Login and Tailscale-Funnel-Request, set by tailscale serve */
  tsLogin: string | null
  tsFunnel: string | null
  /** Whether it has a header a proxy adds. `tailscale serve` sets
   * X-Forwarded-Host on every request, and replaces a client's own. */
  proxied: boolean
}

const PROXY_HEADER = /^(x-forwarded-|tailscale-)/i

const local = (port: number) => [`localhost:${port}`, `127.0.0.1:${port}`]

/** Origin for `port` on the site `req` came in on, from its Host, which the
 * gate has checked. A local host, or none, as from the CLI, is
 * http://127.0.0.1. Any other is the tailnet name, over HTTPS. */
export function requestOrigin(port: number, req: Request): string {
  const host = req.headers.get("host")?.replace(/:\d*$/, "")
  return host && host !== "localhost" && host !== "127.0.0.1"
    ? `https://${host}:${port}`
    : `http://127.0.0.1:${port}`
}

/** `framedBy` is the port of the pages that may frame this port's */
export function requestGate(
  port: number,
  { framedBy, tailscale }: { framedBy?: number; tailscale?: Tailscale | null } = {},
): (req: GateRequest) => boolean {
  const hosts = new Set(local(port))
  const origins = new Set([...hosts].map((h) => `http://${h}`))
  const tsHost = tailscale ? `${tailscale.host}:${port}` : null
  const tsOrigin = tsHost ? `https://${tsHost}` : null
  const tsLogin = tailscale?.login.toLowerCase() ?? null
  return ({ path, host, origin, site, mode, dest, tsLogin: login, tsFunnel, proxied }) => {
    // An empty login matches nothing, even an empty header
    const remote =
      tsHost !== null &&
      !!tsLogin &&
      host === tsHost &&
      !tsFunnel &&
      login?.toLowerCase() === tsLogin
    return (
      (remote || (!proxied && (!host || hosts.has(host)))) &&
      (!origin || (remote ? origin === tsOrigin : origins.has(origin))) &&
      // "none" is the user's own navigation: a typed URL, `open`, a bookmark
      (!site ||
        site === "same-origin" ||
        site === "none" ||
        (site === "same-site" &&
          mode === "navigate" &&
          ((framedBy !== undefined && dest === "iframe") ||
            (remote && dest === "document" && path.startsWith("/view/")))))
    )
  }
}

/** The CSP for every response on a port whose gate takes frames from
 * `framedBy`'s pages: only those, and its own, may frame it. With no
 * `framedBy`, nothing may. */
export const frameAncestors = (framedBy?: number, tailscale: Tailscale | null = null) =>
  framedBy === undefined
    ? "frame-ancestors 'none'"
    : `frame-ancestors 'self' ${[
        ...local(framedBy).map((h) => `http://${h}`),
        ...(tailscale ? [`https://${tailscale.host}:${framedBy}`] : []),
      ].join(" ")}`

/** A redirect to `location`, a path on the request's own origin. Relative,
 * since `req.url` says http:// even for a client that came in over HTTPS. */
export const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } })

/** Path and headers for `requestGate`, from a fetch `Request` or a Node
 * upgrade request (`url` may be an absolute URL or a request path) */
export function gateRequest(
  url: string,
  headers: Headers | Record<string, string | string[] | undefined>,
): GateRequest {
  const get = (name: string) => {
    const value = headers instanceof Headers ? headers.get(name) : headers[name]
    return typeof value === "string" ? value : null
  }
  return {
    // Resolved, so a dot segment can't take a path out of /view/
    path: URL.parse(url, "http://127.0.0.1")?.pathname ?? "",
    host: get("host"),
    origin: get("origin"),
    site: get("sec-fetch-site"),
    mode: get("sec-fetch-mode"),
    dest: get("sec-fetch-dest"),
    tsLogin: get("tailscale-user-login"),
    tsFunnel: get("tailscale-funnel-request"),
    proxied: (headers instanceof Headers ? [...headers.keys()] : Object.keys(headers)).some(
      (name) => PROXY_HEADER.test(name),
    ),
  }
}
