// Windows at a desk for the pages a host shows. A host is a machine with no
// desk (platform/config.ts), which can't open windows and may not be allowed
// to connect to the desk, so the desk dials out: the host's server streams
// an event at /shown for each page its CLI shows. The desk trusts a host
// less than itself, so the events have no host name or URL, and each is
// checked as untrusted input.

import { isOneOf, isRecord } from "../platform/guards.ts"
import { type ViewKind, VIEWS } from "./windows.ts"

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
