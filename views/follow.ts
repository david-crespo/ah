// Windows at a desk for the pages a host shows. A host is a machine with no
// desk (platform/config.ts): it can't open windows, and may not be allowed
// to connect to the desk, so the desk dials out. The host's server streams
// an event at /shown for each page its CLI shows, and the desk's server
// follows each host in its config and opens a window for each event. A host
// is trusted less than the desk, so an event has only a path, and the desk
// builds the URL from its own config for the host and checks each part of
// the event.

import { setTimeout as sleep } from "node:timers/promises"
import { isOneOf, isRecord } from "../platform/guards.ts"
import type { WindowOptions } from "../platform/window.ts"
import { type ViewKind, VIEWS, viewWindow } from "./windows.ts"

/** A page the host's CLI showed: the path with its query, on the port of
 * the view it's a page of, the window's name (`windowName`), and the view,
 * which also decides the window's Dock tile */
export interface Shown {
  path: string
  name: string
  kind: ViewKind
}

const KINDS = Object.keys(VIEWS) as ViewKind[]

/** How often a host's stream has a comment line, so a desk can tell a quiet
 * host from a dead connection */
export const HEARTBEAT_MS = 25_000

const encoder = new TextEncoder()

/** `value` as a Shown, if it is one: a known view, a name with no control
 * characters, of up to 200 bytes in UTF-8, so the app bundle named after it
 * fits a file name's 255 (platform/window.ts), and a path of up to 4096 */
export function parseShown(value: unknown): Shown | null {
  if (!isRecord(value)) return null
  const { path, name, kind } = value
  if (!isOneOf(KINDS, kind)) return null
  if (typeof name !== "string" || !/^\P{Cc}+$/u.test(name)) return null
  if (encoder.encode(name).length > 200) return null
  if (typeof path !== "string" || path.length > 4096) return null
  return { path, name, kind }
}

/** The host's side: a text/event-stream for each desk following it, with an
 * event for each page shown from then on. A desk that's away misses them, as
 * the CLI prints the page's URL anyway. */
export class ShownStreams {
  #streams = new Set<ReadableStreamDefaultController<Uint8Array>>()

  constructor() {
    setInterval(() => this.#write(":\n\n"), HEARTBEAT_MS).unref()
  }

  /** A stream of the pages shown from now on */
  subscribe(): Response {
    let stream: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = controller
        this.#streams.add(controller)
        // Now, so the response starts before the first heartbeat
        controller.enqueue(encoder.encode(":\n\n"))
      },
      cancel: () => {
        this.#streams.delete(stream)
      },
    })
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
    })
  }

  /** How many desks are following now */
  get followers(): number {
    return this.#streams.size
  }

  send(shown: Shown) {
    this.#write(`data: ${JSON.stringify(shown)}\n\n`)
  }

  #write(text: string) {
    const bytes = encoder.encode(text)
    for (const stream of this.#streams) {
      try {
        stream.enqueue(bytes)
      } catch {
        this.#streams.delete(stream)
      }
    }
  }
}

/** What a page's query may keep from the host's: how `ah tool doc` and
 * `page` were asked to show it, with no conversation, no editor, or as a
 * diff from a revision */
const KEPT = ["chat", "editor", "diff-from"]

/** The URL of `shown`'s page at `origin`, which is the desk's own idea of
 * where the host's port is: null unless the URL is still at that origin,
 * has no username or password, and its path is a page of the view's,
 * /view/<kind>/<id>/. Made of the origin, the parsed path, and a query the
 * desk writes, so nothing else of the host's string is in it. The query
 * says `in=window`, so `ah window ls` on the host lists the page as in a
 * window, and keeps only the host's parameters in KEPT. The host's server
 * can't confirm a run in a window here, and a stack page knows that from
 * its origin, which isn't loopback (views/stack/client.ts). */
function pageUrl(shown: Shown, origin: string): string | null {
  const url = URL.parse(shown.path, origin)
  if (
    url?.origin !== origin ||
    url.username ||
    url.password ||
    !new RegExp(`^/view/${shown.kind}/[^/]+/$`).test(url.pathname)
  )
    return null
  const query = new URLSearchParams({ in: "window" })
  for (const name of KEPT) {
    const value = url.searchParams.get(name)
    if (value !== null) query.set(name, value)
  }
  return `${origin}${url.pathname}?${query}`
}

/** The data of each event in `body`, an event stream, calling `alive` for
 * each chunk. Throws when an event goes past 64 KiB. */
async function* events(body: ReadableStream<Uint8Array>, alive: () => void) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of body) {
    alive()
    buffer += decoder.decode(chunk, { stream: true })
    let end
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trimStart()] : []))
      buffer = buffer.slice(end + 2)
      if (data.length) yield data.join("\n")
    }
    if (buffer.length > 65536) throw new Error("an event over 64 KiB")
  }
}

/** How many windows a host may open in any minute, so a loop there can't
 * fill the desk with them */
const WINDOWS_PER_MINUTE = 10

/** The desk's side: follow the host whose API port is at `origin`, opening
 * each page it shows with `show`, until `close`. A connection that fails,
 * ends, or is silent for more than two heartbeats is tried again after a
 * second, then two, doubling to 30. */
export function followHost(
  origin: string,
  show: (url: string, options: WindowOptions) => Promise<void>,
  { heartbeatMs = HEARTBEAT_MS, log = (line: string) => console.error(line) } = {},
): { close(): void } {
  const api = new URL(origin)
  const origins = {
    api: api.origin,
    // The pages port is the one above the API port
    pages: `${api.protocol}//${api.hostname}:${Number(api.port) + 1}`,
  }
  const closed = new AbortController()
  let showing = Promise.resolve()
  // When each page shown in the last minute was, and whether the last event
  // was dropped for being past the limit, so a run of them is logged once
  let recent: number[] = []
  let dropping = false
  const onEvent = (data: string) => {
    let shown: Shown | null = null
    try {
      shown = parseShown(JSON.parse(data))
    } catch {
      /* not JSON */
    }
    const url = shown && pageUrl(shown, origins[VIEWS[shown.kind].port])
    if (!shown || !url)
      return log(`ah: refused a page from ${origin}: ${JSON.stringify(data.slice(0, 200))}`)
    const now = Date.now()
    recent = recent.filter((time) => now - time < 60_000)
    if (recent.length >= WINDOWS_PER_MINUTE) {
      if (!dropping)
        log(
          `ah: ${origin} showed over ${WINDOWS_PER_MINUTE} pages in a minute, so the rest get no window until it slows down`,
        )
      dropping = true
      return
    }
    dropping = false
    recent.push(now)
    const options = {
      ...viewWindow(shown.kind, shown.name),
      origins: Object.values(origins),
    }
    // One at a time, so a window opened for a page is there when the next
    // event for it looks for one
    showing = showing
      .then(() => show(url, options))
      .catch((e: Error) => log(`ah: couldn't show ${url}: ${e.message}`))
  }
  void (async () => {
    let wait = 1000
    // Logged once a connection is made, or fails, and not again until that
    // changes
    let up: boolean | undefined
    while (!closed.signal.aborted) {
      const attempt = new AbortController()
      let silence: NodeJS.Timeout | undefined
      const alive = () => {
        clearTimeout(silence)
        silence = setTimeout(() => attempt.abort(), 2.5 * heartbeatMs)
      }
      let error = "the stream ended"
      let since: number | undefined
      try {
        alive()
        const res = await fetch(`${origin}/shown`, {
          // A redirect could send the desk's request anywhere the host
          // likes, even to a server on the desk's loopback
          redirect: "error",
          signal: AbortSignal.any([closed.signal, attempt.signal]),
        })
        const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
        if (!res.ok || type !== "text/event-stream" || !res.body) {
          await res.body?.cancel()
          throw new Error(
            res.ok ? `content type ${type ?? "none"}` : `status ${res.status}`,
          )
        }
        if (!up) log(`ah: following ${origin}`)
        up = true
        since = Date.now()
        for await (const data of events(res.body, alive)) onEvent(data)
      } catch (e) {
        error = attempt.signal.aborted ? "no heartbeat" : (e as Error).message
      } finally {
        clearTimeout(silence)
      }
      if (closed.signal.aborted) return
      if (up !== false)
        log(`ah: ${up ? "lost" : "can't reach"} ${origin} (${error}), trying again`)
      up = false
      // Only a stream that stayed up for a heartbeat starts the waits over,
      // so one that ends as soon as it starts is tried less and less often
      if (since !== undefined && Date.now() - since >= heartbeatMs) wait = 1000
      await sleep(wait, undefined, { signal: closed.signal }).catch(() => {})
      wait = Math.min(wait * 2, 30_000)
    }
  })()
  return { close: () => closed.abort() }
}
