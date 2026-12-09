// The doc backend's routes, under /view/doc/. Showing, listing and
// closing files are subjects/files/routes.ts. Each file's page lives at
// /view/doc/<id>/, with its doc socket, editor pane's socket, local media, and
// the route its requests go to (subjects/thread/routes.ts). The client bundles, stylesheets,
// and GitHub embeds are shared by every file and sit at /view/doc/
// itself: bundle.js for a file's page, and preview.js with just the
// <ah-markdown> element, for other pages that show a file.

import { createReadStream, readFileSync } from "node:fs"
import { readFile, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Readable } from "node:stream"
import type { WebSocket } from "ws"
import { assetPath } from "../../platform/assets.ts"
import { ClientBundles } from "../../platform/bundle.ts"
import { asset } from "../../platform/encoding.ts"
import { plainlyUnder } from "../../platform/paths.ts"
import { servableFile } from "../../platform/servable.ts"
import { threadRoute } from "../../subjects/thread/routes.ts"
import {
  type AgentDirectory,
  type FileInfo,
  Files,
  locationOf,
} from "../../subjects/files/files.ts"
import { fileRoutes, servedPath } from "../../subjects/files/routes.ts"
import { type LiveMarkdown, docFiles } from "./files.ts"
import { fetchBlob, resolveAsset } from "./github.ts"
import { AGENT, MINE, pick } from "./merge.ts"
import { bases, complaint, fileAt } from "./revisions.ts"
import { indexPage, page } from "./page.ts"
import { escapeHtml } from "../escape.ts"
import { mediaType } from "../mime.ts"

export class DocBackend {
  files: Files<LiveMarkdown>
  #bundles = new ClientBundles("doc")
  #stylesheets = new Map(
    ["markdown.css", "xterm.css"].map((name) => [
      name,
      asset(
        readFileSync(assetPath(`views/doc/${name}`), "utf8"),
        "text/css; charset=utf-8",
      ),
    ]),
  )

  /** `port` is the server's, for telling the agent which one to answer, and
   * `directory` where the agents its files are bound to are now */
  constructor(port: number, directory: AgentDirectory) {
    this.files = new Files(port, docFiles, directory)
  }

  /** `path` for another view's page to show with <ah-markdown>, without
   * binding it to a session; null if it isn't a file ah may serve */
  show(path: string): Promise<FileInfo | null> {
    this.#bundles.prebuild("preview.js")
    return this.files.show(path)
  }

  /** A file's doc socket, at <id>/doc, or its editor pane's, at <id>/editor */
  async upgrade(
    rest: string,
    query: URLSearchParams,
  ): Promise<((ws: WebSocket) => void) | null> {
    const m = rest.match(/^([^/]+)\/(doc|editor)$/)
    const path = m && (await servedPath(m[1]))
    if (!m || !path) return null
    if (m[2] === "editor") {
      return (ws) =>
        void this.files.live(path).then(
          (live) => live.editor.connect(ws, query),
          () => ws.close(1011, "couldn't show the file"),
        )
    }
    return (ws) =>
      void this.files.connect(path, ws, locationOf(query), (live, thread) => [
        live.doc.message(),
        thread.snapshot(true),
      ])
  }

  /** `rest` is the path after /view/doc/ */
  async handle(req: Request, rest: string): Promise<Response> {
    const { searchParams } = new URL(req.url)
    const fileResponse = await fileRoutes(req, rest, this.files, {
      shown: () => this.#bundles.prebuild("bundle.js"),
      page: (req, path, _id, sub) => this.#page(req, path, sub),
    })
    if (fileResponse) return fileResponse

    if (rest === "") {
      const files = this.files.shown().map((path) => ({
        id: this.files.info(path).id,
        name: escapeHtml(basename(path)),
      }))
      return new Response(indexPage(files), {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    }
    if (this.#bundles.has(rest)) return await this.#bundles.response(rest)
    const stylesheet = this.#stylesheets.get(rest)
    if (stylesheet) return stylesheet()
    if (rest === "gh/blob") return await ghBlob(searchParams)
    if (rest === "gh/asset") {
      try {
        return Response.json(await resolveAsset(searchParams.get("url") ?? ""))
      } catch (e) {
        return new Response(e instanceof Error ? e.message : String(e), { status: 502 })
      }
    }

    return new Response("not found", { status: 404 })
  }

  /** `sub` is the path after the file's page, /view/doc/<id>/ */
  async #page(req: Request, path: string, sub: string): Promise<Response> {
    const { searchParams } = new URL(req.url)
    if (sub === "") {
      const editor = searchParams.get("editor") !== "off"
      const chat = searchParams.get("chat") !== "off"
      return new Response(
        page(escapeHtml(basename(path)), { editor, chat, path: escapeHtml(path) }),
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      )
    }
    if (sub === "request" || sub === "batch") {
      return (
        (await threadRoute(req, sub, await this.files.thread(path))) ??
        new Response("not found", { status: 404 })
      )
    }
    if (sub === "local") return await localMedia(path, searchParams.get("path") ?? "")
    if (sub === "pick" && req.method === "POST") return await pickSide(path, req)
    if (sub === "base") {
      return await fileAt(path, searchParams.get("rev") ?? "").then(
        (base) => Response.json(base),
        (e) => new Response(complaint(e), { status: 400 }),
      )
    }
    if (sub === "bases")
      return Response.json(await bases(path, searchParams.get("rev") ?? ""))
    return new Response("not found", { status: 404 })
  }
}

/** The preview's pick of one side of a conflict the editor pane's merge
 * marked: JSON `{ text, at, side }`, where `text` is the file as the page
 * shows it and `at` where the conflict starts in it. Written only if the file
 * is still `text`, so it never writes over a newer edit; the page gets that
 * and can pick again. The editor pane takes the change like any other. */
export async function pickSide(path: string, req: Request): Promise<Response> {
  const { text, at, side } = (await req.json().catch(() => null)) ?? {}
  if (
    typeof text !== "string" ||
    !Number.isInteger(at) ||
    (side !== MINE && side !== AGENT)
  )
    return new Response("expected text, at and side", { status: 400 })
  const picked = pick(text, at, side)
  if (picked === null) return new Response("no conflict there", { status: 400 })
  if ((await readFile(path, "utf8")) !== text)
    return new Response("the file changed since the page showed it", { status: 409 })
  await writeFile(path, picked)
  return new Response(null, { status: 204 })
}

export async function ghBlob(q: URLSearchParams): Promise<Response> {
  const args = ["owner", "repo", "ref", "path"].map((k) => q.get(k) ?? "")
  // Each becomes a cache path segment, so no traversal or separators. A
  // file's name can have anything else: `+page.svelte`, `(marketing)`.
  const name = /^(?!\.\.?$)[\w.-]+$/
  const valid =
    args.slice(0, 3).every((a) => name.test(a)) &&
    args[3].split("/").every((a) => a && a !== "." && a !== ".." && !/[\\\0]/.test(a))
  if (!valid) return new Response("bad request", { status: 400 })
  try {
    const [owner, repo, ref, path] = args
    return new Response(await fetchBlob(owner, repo, ref, path), {
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  } catch (e) {
    return new Response(e instanceof Error ? e.message : String(e), { status: 502 })
  }
}

/** Images and videos the file references by local path, relative to it:
 * under $HOME or next to the file, outside dot directories, and ones ah may
 * serve */
export async function localMedia(filePath: string, p: string): Promise<Response> {
  // The renderer escapes a src: a space or an accent in a screenshot's name
  try {
    p = decodeURIComponent(p)
  } catch {
    // A literal % in the name
  }
  const resolved = p.startsWith("/") ? p : join(dirname(filePath), p)
  const notFound = new Response("not found", { status: 404 })
  const real = await servableFile(resolved)
  if (!real) return notFound
  let allowed: string[]
  try {
    allowed = await Promise.all([homedir(), dirname(filePath)].map((d) => realpath(d)))
  } catch {
    return notFound
  }
  // Nothing else is a plausible screenshot location
  if (!allowed.some((dir) => plainlyUnder(dir, real))) return notFound
  const type = mediaType(real)
  if (!type) return notFound
  const body = Readable.toWeb(createReadStream(real)) as ReadableStream<Uint8Array>
  // A link to an SVG opens it as a page on this origin, where its script
  // could post to the API. Sandboxed, it can't run any, and in an <img> it
  // never could.
  return new Response(body, {
    headers: {
      "content-type": type,
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    },
  })
}
