// The routes every backend for files has, under /view/<name>/. The CLI shows
// files through `files`, handing over the agent it runs in and where its
// session can be reached, since the server isn't the session's child; `files`
// also lists what pages show, `files?path=` closes a file's windows,
// `files/thread?path=` is any file's thread, for the agent's replies (`ah
// message respond`) and what's pending, and `files/request?path=` takes a
// request into it from outside the page: the helix pane in a markdown page
// (`ah message send`). A file's page lives at <id>/, the
// signed id that names its path (subjects/id.ts), and the backend handles
// everything under it. Ids always have a `~`, so they can't collide with the
// backend's own routes.

import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { isRecord, isString } from "../../platform/guards.ts"
import { redirect } from "../../platform/origin.ts"
import { servableFile } from "../../platform/servable.ts"
import { parseAddress, parseAgentRef } from "../../platform/session.ts"
import type { Address, AgentId, AgentRef } from "../../model.ts"
import { pathOf } from "../id.ts"
import { threadRoute } from "../thread/routes.ts"
import type { AgentDirectory, Files, Live } from "./files.ts"

/** Who the CLI binds what it shows to: the agent it runs in (`agent`), or
 * the agent's id (`agentId`) for one picked from a shell's tab, and where
 * that agent can be reached */
export interface AgentBinding {
  address: Address | null
  agent?: AgentRef | null
  agentId?: AgentId | null
}

/** What the CLI sends to show a file */
export interface ShowRequest extends AgentBinding {
  path: string
}

/** The binding in a request from the CLI, or null if it's malformed */
export function parseBinding(value: Record<string, unknown>): AgentBinding | null {
  const agent = value.agent == null ? null : parseAgentRef(value.agent)
  if (value.agent != null && !agent) return null
  const agentId = value.agentId == null ? null : value.agentId
  if (agentId !== null && !isString(agentId)) return null
  if (value.address === null) return { address: null, agent, agentId }
  const address = parseAddress(value.address)
  return address && { address, agent, agentId }
}

/** The agent `binding` names, if the directory knows it, noted as reachable
 * at the binding's address */
export function resolveBinding(
  directory: AgentDirectory,
  { address, agent, agentId }: AgentBinding,
): AgentId | null {
  const id = agentId ?? (agent && directory.agentId(agent)) ?? null
  if (id) directory.bind(id, address)
  return id
}

function parseShowRequest(value: unknown): ShowRequest | null {
  if (!isRecord(value)) return null
  const { path } = value
  if (typeof path !== "string" || !isAbsolute(path)) return null
  const binding = parseBinding(value)
  return binding && { path, ...binding }
}

export interface FileRouteOptions {
  /** After the CLI shows a file, e.g. to start building its page's bundle */
  shown?: () => void
  /** Everything under a file's page; `sub` is the path after <id>/ */
  page: (req: Request, path: string, id: string, sub: string) => Promise<Response>
}

/** The answer to a request for a file ah won't serve (platform/servable.ts) */
export const refused = (path: string) =>
  new Response(`${path} may hold secrets, so ah won't serve it\n`, { status: 403 })

/** A file to serve: an absolute path to one that's there, and that ah may
 * serve */
async function fileAt(path: string | null): Promise<Response | null> {
  if (!path || !isAbsolute(path))
    return new Response("path must be absolute\n", { status: 400 })
  try {
    if (!(await stat(path)).isFile()) return new Response("not a file\n", { status: 400 })
  } catch {
    return new Response(`no such file: ${path}\n`, { status: 404 })
  }
  return (await servableFile(path)) ? null : refused(path)
}

/** The path `id` names, if ah issued it and may serve the file there now */
export async function servedPath(id: string): Promise<string | null> {
  const path = pathOf(id)
  return path && (await servableFile(path)) ? path : null
}

/** `rest` is the path after /view/<name>/; null for anything that isn't the
 * files API or a file's page */
export async function fileRoutes<L extends Live>(
  req: Request,
  rest: string,
  files: Files<L>,
  { shown, page }: FileRouteOptions,
): Promise<Response | null> {
  const query = new URL(req.url).searchParams
  if (rest === "files" && req.method === "POST") {
    const request = parseShowRequest(await req.json().catch(() => null))
    if (!request) return new Response("invalid show request\n", { status: 400 })
    const bad = await fileAt(request.path)
    if (bad) return bad
    const info = await files.bind(request.path, resolveBinding(files.directory, request))
    shown?.()
    return Response.json(info)
  }
  if (rest === "files" && req.method === "GET") {
    return Response.json(files.shown().map((path) => files.info(path)))
  }
  if (rest === "files" && req.method === "DELETE") {
    const path = query.get("path") ?? ""
    const closed = files.close(path)
    if (!closed) return new Response("no window shows it\n", { status: 404 })
    return Response.json({ ...files.info(path), closed })
  }
  if (rest === "files/thread") {
    const path = query.get("path")
    const bad = await fileAt(path)
    if (bad) return bad
    const response = await threadRoute(req, "activity", await files.thread(path!))
    return response ?? new Response("not found\n", { status: 404 })
  }
  if (rest === "files/request") {
    const path = query.get("path")
    const bad = await fileAt(path)
    if (bad) return bad
    const response = await threadRoute(req, "request", await files.thread(path!))
    return response ?? new Response("not found\n", { status: 404 })
  }

  const m = rest.match(/^([^/]*~[^/]*)(\/?)(.*)$/)
  if (!m) return null
  const [, id, slash, sub] = m
  // Not an id ah issued, a file gone since, or one ah won't serve now: all
  // look alike, so a URL doesn't tell whether a file is there
  const path = await servedPath(id)
  if (!path) return new Response("no such file\n", { status: 404 })
  // The page's URLs are relative to its directory
  if (!slash) return redirect(`/view/${files.type.kind}/${id}/`)
  return await page(req, path, id, sub)
}
