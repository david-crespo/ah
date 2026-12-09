// What an app built on pages gives the page host (routes.ts, files.ts), like
// a stack's page (views/stack/): routes under a page's _ah/, tried before the
// generic ones, and what tells one of its pages that its data changed. Such
// a page draws its data itself, so it's told that rather than reloaded. And
// what its buttons that open another of ah's pages get from the host: a
// window on the Mac, or for a page on another device, the URL to go to
// (open.ts, in the page).

import type { AgentId } from "../../model.ts"
import { requestOrigin } from "../../platform/origin.ts"

/** What a page's live reload watches for an app: `dirs`, where any change
 * is to the page's data, and the files in the page's own directory that
 * are its data, by name */
export interface AppWatch {
  dirs: string[]
  data(filename: string): boolean
}

/** Open a file in its tool's page, a markdown file's doc page or an HTML
 * file's page, bound to `agent`, for the client that sent `req` */
export type OpenFile = (
  path: string,
  agent: AgentId | null,
  req: Request,
) => Promise<Response>

/** Show one of ah's pages, at `path` on the API or pages port, to the client
 * that sent `req`: a local request on a machine with a desk opens a window of
 * its URL (204). Any other gets `{ url }` to navigate to, since there's no
 * window where it is. */
export const presenter =
  (ports: { api: number; pages: number }, desk: boolean) =>
  async (
    req: Request,
    where: "api" | "pages",
    path: string,
    window: (url: string) => Promise<void>,
  ): Promise<Response> => {
    const url = `${requestOrigin(ports[where], req)}${path}`
    if (!desk || url.startsWith("https:")) return Response.json({ url })
    await window(url)
    return new Response(null, { status: 204 })
  }

export interface PageApp {
  /** The response for `sub`, the path after the page's, of the page at
   * `path`, bound to `agent`; null for a path that isn't the app's */
  routes(
    sub: string,
    req: Request,
    path: string,
    agent: AgentId | null,
  ): Promise<Response | null>
  /** Null for a page that isn't the app's */
  watch?(path: string): Promise<AppWatch | null>
  /** The skill that explains the app's pages, for requests from a page
   * whose watch isn't null */
  skill?: string
}
