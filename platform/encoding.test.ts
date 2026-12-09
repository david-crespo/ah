import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { expect, test, vi } from "vitest"
import { acceptedEncoding, asset, encodeResponse } from "./encoding.ts"

/** With `fail`, brotli compression fails */
const zlib = vi.hoisted(() => ({ fail: false }))
vi.mock("node:zlib", async (original) => {
  const real = await original<typeof import("node:zlib")>()
  return {
    ...real,
    brotliCompress: (...args: Parameters<typeof real.brotliCompress>) =>
      zlib.fail
        ? (args.at(-1) as (e: Error) => void)(new Error("brotli failed"))
        : real.brotliCompress(...args),
  }
})

test("acceptedEncoding takes the higher q of br and gzip, br on a tie", () => {
  expect(acceptedEncoding("gzip, deflate, br, zstd")).toBe("br")
  expect(acceptedEncoding("gzip")).toBe("gzip")
  expect(acceptedEncoding("br;q=0, gzip")).toBe("gzip")
  expect(acceptedEncoding("br;q=0.5, gzip;q=0.8")).toBe("gzip")
  expect(acceptedEncoding("gzip;q=0.5, br;q=0.5")).toBe("br")
  expect(acceptedEncoding("BR ; Q=1")).toBe("br")
  expect(acceptedEncoding("*")).toBe("br")
  expect(acceptedEncoding("*;q=0, gzip")).toBe("gzip")
  expect(acceptedEncoding("br;q=0, gzip;q=0")).toBe(null)
  expect(acceptedEncoding("identity")).toBe(null)
  expect(acceptedEncoding("")).toBe(null)
  expect(acceptedEncoding(null)).toBe(null)
})

const big = "body { color: red; }\n".repeat(100)
const get = (headers: Record<string, string> = {}, method = "GET") =>
  new Request("http://127.0.0.1/a.css", { method, headers })
const decode = async (res: Response) => {
  const bytes = Buffer.from(await res.arrayBuffer())
  const encoding = res.headers.get("content-encoding")
  const plain =
    encoding === "br"
      ? brotliDecompressSync(bytes)
      : encoding === "gzip"
        ? gunzipSync(bytes)
        : bytes
  return plain.toString()
}

test("text is compressed in the encoding the request accepts, only with compress", async () => {
  const css = asset(big, "text/css")
  const br = await encodeResponse(get({ "accept-encoding": "gzip, br" }), css(), true)
  expect(br.headers.get("content-encoding")).toBe("br")
  expect(br.headers.get("vary")).toBe("accept-encoding")
  expect(await decode(br)).toBe(big)
  const gzip = await encodeResponse(get({ "accept-encoding": "gzip" }), css(), true)
  expect(gzip.headers.get("content-encoding")).toBe("gzip")
  expect(await decode(gzip)).toBe(big)
  for (const res of [
    await encodeResponse(get(), css(), true),
    await encodeResponse(get({ "accept-encoding": "br" }), css(), false),
  ]) {
    expect(res.headers.get("content-encoding")).toBe(null)
    expect(res.headers.get("vary")).toBe("accept-encoding")
    expect(await res.text()).toBe(big)
  }
})

test("an asset is compressed once per encoding, and kept by its ETag", async () => {
  const headers = { "content-type": "text/css", etag: '"kept"' }
  const br = get({ "accept-encoding": "br" })
  const first = await encodeResponse(br, new Response(big, { headers }), true)
  expect(await decode(first)).toBe(big)
  // The same ETag says it's the same body, so the one compressed first is sent
  const second = await encodeResponse(br, new Response("other", { headers }), true)
  expect(await decode(second)).toBe(big)
})

test("an asset the request has already gets a 304, compared weakly", async () => {
  const css = asset(big, "text/css; charset=utf-8")
  const etag = css().headers.get("etag")!
  expect(etag).toMatch(/^W\/"[\w-]+"$/)
  expect(css().headers.get("cache-control")).toBe("no-cache")
  for (const match of [etag, etag.slice(2), `"other", ${etag}`, "*"]) {
    const res = await encodeResponse(get({ "if-none-match": match }), css(), true)
    expect(res.status).toBe(304)
    expect(res.headers.get("etag")).toBe(etag)
    expect(await res.text()).toBe("")
  }
  const changed = await encodeResponse(get({ "if-none-match": '"other"' }), css(), true)
  expect(changed.status).toBe(200)
  const post = await encodeResponse(get({ "if-none-match": etag }, "POST"), css(), true)
  expect(post.status).toBe(200)
})

test("a 304 has no Content-Length, which would be the plain body's", async () => {
  const headers = { "content-type": "text/css", etag: '"sized"', "content-length": "2100" }
  const res = await encodeResponse(
    get({ "if-none-match": '"sized"' }),
    new Response(big, { headers }),
    true,
  )
  expect(res.status).toBe(304)
  expect(res.headers.get("content-length")).toBe(null)
})

test("a compression that fails isn't kept, so the next request tries again", async () => {
  zlib.fail = true
  const headers = { "content-type": "text/css", etag: '"fails"' }
  const br = get({ "accept-encoding": "br" })
  await expect(encodeResponse(br, new Response(big, { headers }), true)).rejects.toThrow()
  zlib.fail = false
  const again = await encodeResponse(br, new Response(big, { headers }), true)
  expect(await decode(again)).toBe(big)
})

test("some responses are never compressed", async () => {
  const br = { "accept-encoding": "br" }
  const typed = (type: string, headers = {}, status = 200): ResponseInit => ({
    status,
    headers: { "content-type": type, ...headers },
  })
  const text = typed("text/plain")
  const cases: [Request, string, ResponseInit][] = [
    [get(br), big, typed("text/event-stream")],
    [get(br), big, typed("image/png")],
    [get(br), big, typed("font/woff2")],
    [get(br), big, typed("text/plain", { "content-encoding": "gzip" })],
    [get({ ...br, range: "bytes=0-10" }), big, text],
    [get(br), big, typed("text/plain", { "content-range": "bytes 0-10/2100" }, 206)],
    [get(br, "HEAD"), big, text],
    [get(br), "small", text],
  ]
  for (const [req, body, init] of cases) {
    const sent = await encodeResponse(req, new Response(body, init), true)
    const encoding = new Headers(init.headers).get("content-encoding")
    expect(sent.headers.get("content-encoding")).toBe(encoding)
    expect(await sent.text()).toBe(body)
  }
})
