// What happens to every response on its way out of the server (ah.ts wraps
// both ports' handlers in `encodeResponse`): a 304 for an asset the browser
// already has, and compression of text for requests that came over the
// tailnet. On loopback the bytes cost next to nothing to send, so they go
// as they are.
//
// Assets are the client bundles and stylesheets, which change only when the
// server restarts. Each gets an ETag from a hash of its content, computed
// once (`asset`), and `no-cache`: a restart can build a new bundle at the
// same URL, so the browser asks each time and gets a 304 if it has this one.
// The ETag is weak, since the one value covers the plain, gzip, and br
// bodies, which a strong one can't (RFC 9110, section 8.8.1). skepsis's
// assets, whose names have a hash of their content, get the name as their
// ETag and are immutable instead (views/skepsis/routes.ts). Compressed
// assets are kept by ETag and encoding, so each is compressed once.

import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { brotliCompress, constants, gzip } from "node:zlib"

export type Encoding = "br" | "gzip"

/** The encoding to send for an Accept-Encoding header: whichever of br and
 * gzip it gives the higher q, br on a tie, and null if both are 0 or
 * missing */
export function acceptedEncoding(header: string | null): Encoding | null {
  const weights = new Map<string, number>()
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim().toLowerCase())
    const q = params.find((p) => p.startsWith("q="))
    weights.set(name, q ? Number(q.slice(2)) || 0 : 1)
  }
  // `*` stands for any encoding the header doesn't list
  const weight = (name: Encoding) => weights.get(name) ?? weights.get("*") ?? 0
  const [br, gz] = [weight("br"), weight("gzip")]
  if (br <= 0 && gz <= 0) return null
  return br >= gz ? "br" : "gzip"
}

/** A response for an asset with this body, the same each time */
export function asset(body: string, type: string): () => Response {
  const hash = createHash("sha256").update(body).digest("base64url").slice(0, 22)
  const headers = { "content-type": type, etag: `W/"${hash}"`, "cache-control": "no-cache" }
  return () => new Response(body, { headers })
}

/** Types worth compressing. Event streams flush each event as it's sent,
 * which compression would hold back. */
const TEXT = /^(text\/(?!event-stream)|application\/(json|javascript)|image\/svg\+xml)/i

/** Below this, compression saves too little to matter */
const MIN_SIZE = 1024

/** Compressed assets, by ETag and encoding. Only assets have ETags: ah's
 * few dozen, and the ones of skepsis's 500, 18 MB in all, that pages have
 * asked for. */
const compressed = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()

const brotli = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/** Quality 5 makes the 6.4 MB doc bundle 1.2 MB in about 60 ms, on zlib's
 * threads. Higher qualities take twice as long or more for 2-4% less. */
const compressBody = async (
  body: Uint8Array,
  encoding: Encoding,
): Promise<Uint8Array<ArrayBuffer>> =>
  encoding === "br"
    ? await brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
    : await gzipAsync(body)

/** Whether an If-None-Match header has `etag`, compared weakly as RFC 9110
 * says to for this header */
function matches(header: string | null, etag: string): boolean {
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "")
  return (
    !!header &&
    header.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag))
  )
}

/** `res`, the response to `req`, ready to send: a 304 if it's an asset the
 * request's If-None-Match has, and with `compress`, its body in br or gzip
 * if it's text of 1 KB or more and the request accepts either. A new
 * Response each time, so its headers can be changed, as a redirect's
 * can't. */
export async function encodeResponse(
  req: Request,
  res: Response,
  compress: boolean,
): Promise<Response> {
  const { status, statusText, body } = res
  const headers = new Headers(res.headers)
  const text =
    TEXT.test(headers.get("content-type") ?? "") && !headers.has("content-encoding")
  if (text) headers.append("vary", "accept-encoding")
  const etag = headers.get("etag")
  const read = req.method === "GET" || req.method === "HEAD"
  if (etag && read && status === 200 && matches(req.headers.get("if-none-match"), etag)) {
    await body?.cancel()
    // The plain body's, where a 200 would have sent a compressed one's
    headers.delete("content-length")
    return new Response(null, { status: 304, headers })
  }
  const encoding =
    compress && text && req.method !== "HEAD" && status !== 206 && !req.headers.has("range")
      ? acceptedEncoding(req.headers.get("accept-encoding"))
      : null
  if (!encoding || !body) return new Response(body, { status, statusText, headers })

  const key = etag && `${etag} ${encoding}`
  let encoded = key ? compressed.get(key) : undefined
  if (encoded) await body.cancel()
  else {
    const plain = new Uint8Array(await res.arrayBuffer())
    if (plain.byteLength < MIN_SIZE)
      return new Response(plain, { status, statusText, headers })
    encoded = compressBody(plain, encoding)
    if (key) {
      compressed.set(key, encoded)
      // So the next request tries again
      encoded.catch(() => compressed.delete(key))
    }
  }
  headers.set("content-encoding", encoding)
  headers.delete("content-length")
  return new Response(await encoded, { status, statusText, headers })
}
