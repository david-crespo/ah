// skepsis, a diff review, hosted in the server under /view/skepsis/<id>/, on
// the API port: its own API reads the repo's files and sends to agents,
// which the pages port is there to keep agents' html pages from doing. The
// id is signed (subjects/id.ts) and holds the diff: the directory, the
// revisions, and the page whose agent gets the comments, or the agent
// itself (app.ts), so there's no table of diffs to keep. A stack page's PR
// text diff has no revisions: its id holds the PR's tip, and the patch
// comes from the function the server gives (PrText). Each diff's app
// (skepsis's createApp) is made on the first request for its id and kept
// among the 16 used last; a forgotten one's page keeps working, since its
// next request makes it again.

import { isAbsolute } from "node:path"
import { type App, type AppOptions, createApp } from "@oxide/skepsis"
import { isRecord, isString } from "../../platform/guards.ts"
import { redirect } from "../../platform/origin.ts"
import type { AgentId } from "../../model.ts"
import { type AgentBinding, parseBinding } from "../../subjects/files/routes.ts"
import { payloadOf, signedId } from "../../subjects/id.ts"
import { diffArgs, type DiffSpec } from "./app.ts"

/** Apps kept */
const KEEP = 16

const notFound = () => new Response("not found", { status: 404 })

/** For the PR with `tip` in the stack next to `page`, the diff of its title
 * and body from GitHub's to the stack file's, or the other way with
 * `toGithub`: the label skepsis shows for it, and a function that makes the
 * diff as it is now */
export type PrText = (
  page: string,
  tip: string,
  toGithub?: boolean,
) => Promise<{ label: string; patch: () => Promise<string> }>

export class SkepsisView {
  #send: (spec: DiffSpec, text: string) => Promise<void>
  #resolve: (binding: AgentBinding) => AgentId | null
  #prText: PrText
  #create: (opts: AppOptions) => Promise<App>
  /** By id, the one used last at the end */
  #apps = new Map<string, Promise<App>>()

  /** `send` takes the comments a diff's Send button sends, `resolve` finds
   * the agent `ah tool diff` binds a diff to, `prText` makes a PR text
   * diff, and `create` stands in for skepsis's in tests */
  constructor(
    send: (spec: DiffSpec, text: string) => Promise<void>,
    resolve: (binding: AgentBinding) => AgentId | null,
    prText: PrText,
    create: (opts: AppOptions) => Promise<App> = createApp,
  ) {
    this.#send = send
    this.#resolve = resolve
    this.#prText = prText
    this.#create = create
  }

  /** The path of the diff's page, /view/skepsis/<id>/. Makes its app, so a
   * bad revision rejects here, where the button can show it. */
  async open(spec: DiffSpec): Promise<string> {
    const id = signedId("skepsis", JSON.stringify(spec))
    await this.#app(id, spec)
    return `/view/skepsis/${id}/`
  }

  /** `rest` is the path after /view/skepsis/ */
  async handle(req: Request, rest: string): Promise<Response> {
    // `ah tool diff`'s: the workspace, the diff, and the agent its comments go to
    if (rest === "open" && req.method === "POST") {
      const body: unknown = await req.json().catch(() => null)
      const binding = isRecord(body) ? parseBinding(body) : null
      if (!isRecord(body) || !binding || !isString(body.cwd) || !isAbsolute(body.cwd))
        return new Response("invalid diff request\n", { status: 400 })
      const diff = diffArgs(body.diff ?? {})
      if (typeof diff === "string") return new Response(diff, { status: 400 })
      try {
        const url = await this.open({ cwd: body.cwd, diff, agent: this.#resolve(binding) })
        return Response.json({ url })
      } catch (e) {
        return new Response((e as Error).message, { status: 502 })
      }
    }
    const m = rest.match(/^([^/]+)(\/?)(.*)$/)
    const spec = m && specOf(m[1])
    if (!m || !spec) return notFound()
    const [, id, slash, sub] = m
    // The page's URLs are relative to it
    if (!slash) return redirect(`/view/skepsis/${id}/`)
    let app: App
    try {
      app = await this.#app(id, spec)
    } catch (e) {
      return new Response((e as Error).message, { status: 502 })
    }
    const url = new URL(req.url)
    url.pathname = `/${sub}`
    const res = await app.fetch(new Request(url, req))
    if (!sub.startsWith("assets/") || res.status !== 200) return res
    // skepsis's assets have a hash of their content in their names, so a
    // name is the same body for good, in every diff, and the name serves as
    // the ETag (platform/encoding.ts). The page that names them has none.
    const headers = new Headers(res.headers)
    headers.set("etag", `W/"skepsis/${sub}"`)
    headers.set("cache-control", "max-age=31536000, immutable")
    return new Response(res.body, { status: 200, headers })
  }

  #app(id: string, spec: DiffSpec): Promise<App> {
    let app = this.#apps.get(id)
    this.#apps.delete(id)
    if (!app) {
      // A PR text diff is made again each time the page checks for changes
      const diff = async () =>
        "prText" in spec
          ? await this.#prText(spec.page, spec.prText, spec.toGithub)
          : { vcs: "jj" as const, ...spec.diff }
      app = diff().then((options) =>
        this.#create({
          cwd: spec.cwd,
          ...options,
          send: (payload) => this.#send(spec, payload.prompt),
          guard: false,
        }),
      )
      // A diff that failed, perhaps for a revision that's there later, is
      // tried again next time
      app.catch(() => {
        if (this.#apps.get(id) === app) this.#apps.delete(id)
      })
    }
    this.#apps.set(id, app)
    for (const old of this.#apps.keys()) {
      if (this.#apps.size <= KEEP) break
      this.#apps.delete(old)
    }
    return app
  }
}

/** The diff `id` holds, if ah issued it */
function specOf(id: string): DiffSpec | null {
  const signed = payloadOf(id)
  if (signed?.slug !== "skepsis") return null
  try {
    return JSON.parse(signed.payload) as DiffSpec
  } catch {
    return null
  }
}
