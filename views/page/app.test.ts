import { expect, test } from "vitest"
import { presenter } from "./app.ts"

test("with no desk, a local request gets the URL to go to, and no window opens", async () => {
  const opened: string[] = []
  const present = presenter({ api: 7420, pages: 7421 }, false)
  const local = new Request("http://127.0.0.1/", { headers: { host: "127.0.0.1:7421" } })
  const res = await present(local, "api", "/view/doc/x/", async (url) => {
    opened.push(url)
  })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ url: "http://127.0.0.1:7420/view/doc/x/" })
  expect(opened).toEqual([])
})
