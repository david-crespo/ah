// A page's request to open a diff in skepsis (routes.ts), at its
// _ah/skepsis, in a jj workspace the page may open things in
// (views/workspaces/app.ts). Comments go to the agent the page is bound to.

import type { AgentId } from "../../model.ts"
import { isRecord } from "../../platform/guards.ts"
import type { PageApp } from "../page/app.ts"
import { inWorkspace } from "../workspaces/app.ts"

/** A diff to show in skepsis, in the options its createApp takes: a
 * revision or revset; a range, where an end left out is skepsis's default,
 * with `interdiff` for jj interdiff; or `{}`, skepsis's default diff */
export type DiffRequest =
  | { revisions: string }
  | { from?: string; to?: string; interdiff: boolean }
  | Record<string, never>

/** A diff to review in `cwd`, the root of a jj workspace; comments go to
 * the agent `page` is bound to, or directly to `agent`. Or a stack page's
 * diff of the title and body of the PR whose tip is `prText`, from GitHub's
 * to the stack file's, or the other way with `toGithub`, with paths
 * relative to `cwd`, the stack file's directory. */
export type DiffSpec =
  | ({ cwd: string; diff: DiffRequest } & ({ page: string } | { agent: AgentId | null }))
  | { cwd: string; page: string; prText: string; toGithub?: true }

export type OpenDiff = (spec: DiffSpec, req: Request) => Promise<Response>

/** Diff specified in a request body: `rev`, `from`/`to` with optional
 * `interdiff`, or empty for the default diff. Anything else gets the rule it
 * breaks, for the response. */
export function diffArgs(body: unknown): DiffRequest | string {
  // jj would parse a revision starting with "-" as a flag
  const rev = (v: unknown): v is string | undefined =>
    v === undefined || (typeof v === "string" && /^[^-\s].{0,499}$/.test(v))
  if (!isRecord(body)) return "a diff request must be a JSON object"
  const { rev: revisions, from, to, interdiff = false } = body
  if (!rev(revisions) || !rev(from) || !rev(to))
    return "rev, from, and to must be revisions: one line of up to 500 characters, not starting with - or whitespace"
  if (typeof interdiff !== "boolean") return "interdiff must be true or false"
  if (revisions !== undefined)
    return from === undefined && to === undefined && !interdiff
      ? { revisions }
      : "rev can't be combined with from, to, or interdiff"
  if (from === undefined && to === undefined)
    return interdiff ? "interdiff needs from, to, or both" : {}
  return {
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    interdiff,
  }
}

/** `openDiff` opens the diff a page's request names, in `cwd` if it gives
 * one, else in the page's own workspace */
export function diffApp(openDiff: OpenDiff): PageApp {
  return {
    async routes(sub, req, path) {
      if (sub !== "_ah/skepsis" || req.method !== "POST") return null
      const body: unknown = await req.json().catch(() => null)
      return await inWorkspace(path, body, async (cwd) => {
        const diff = diffArgs(body)
        if (typeof diff === "string") return new Response(diff, { status: 400 })
        return await openDiff({ cwd, diff, page: path }, req)
      })
    },
  }
}
