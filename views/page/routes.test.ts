import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { MemoryDirectory } from "../../subjects/files/testing.ts"
import { fileId } from "../../subjects/id.ts"
import type { PageApp } from "./app.ts"
import { PageBackend, inject } from "./routes.ts"

test("ah's tags go before the last </body>", () => {
  const html = '<body><script>const s = "</body>"</script></BODY >\n</html>'
  const out = inject(html, "dash-1a2b3c4d", { chat: true })
  const at = out.indexOf('<script type="module" src="/view/page/chat.js"')
  expect(at).toBeGreaterThan(out.indexOf('"</body>"'))
  expect(at).toBeLessThan(out.indexOf("</BODY >"))
  expect(out).toContain('data-ah-thread="/view/page/dash-1a2b3c4d/_ah/"')
  expect(out).toContain('<div id="popover">')
})

test("without </body>, at the end; with chat off, only the script", () => {
  const out = inject("<p>hi</p>", "p-00000000", { chat: false })
  expect(out.startsWith("<p>hi</p>\n<script")).toEqual(true)
  expect(out).toContain('data-ah-chat="off"')
  expect(out).not.toContain("popover")
  expect(out).not.toContain("/chat.css")
  expect(out).not.toContain("color-scheme")
})

test("in the dashboard, dark and see-through over the page's own style", () => {
  const out = inject("<p>hi</p>", "p-00000000", { chat: false, dashboard: true })
  expect(out).toContain("color-scheme: dark !important")
  expect(out).toContain("background: transparent !important")
})

describe("the API and pages ports", () => {
  let dir: string
  let backend: PageBackend
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ah-html-"))
    process.env.XDG_STATE_HOME = join(dir, "state")
    backend = new PageBackend(7420, 7421, new MemoryDirectory())
  })
  afterEach(async () => {
    delete process.env.XDG_STATE_HOME
    await rm(dir, { recursive: true })
  })

  // `rest` is the path alone, as the server passes it
  const rest = (path: string) => path.split("?")[0]
  const api = (path: string, init?: RequestInit) =>
    backend.handle(new Request(`http://127.0.0.1:7420/view/page/${path}`, init), rest(path))
  const pages = (path: string, init?: RequestInit) =>
    backend.handlePage(
      new Request(`http://127.0.0.1:7421/view/page/${path}`, init),
      rest(path),
    )

  async function open(name: string) {
    const path = join(dir, name)
    await writeFile(path, "<body><p>hi</p></body>")
    await writeFile(join(dir, "data.json"), "{}")
    const res = await api("files", {
      method: "POST",
      body: JSON.stringify({ path, address: null }),
    })
    return (await res.json()) as { id: string; url: string }
  }

  test("a page lives on the pages port, and the API port sends it there", async () => {
    const { id, url } = await open("report.html")
    expect(url).toEqual(`/view/page/${id}/`)
    const page = await pages(`${id}/`)
    expect(await page.text()).toContain("<p>hi</p>")
    expect((await pages(`${id}/data.json`)).status).toEqual(200)
    const redirect = await api(`${id}/data.json?x=1`)
    expect(redirect.status).toEqual(302)
    expect(redirect.headers.get("location")).toEqual(
      `http://127.0.0.1:7421/view/page/${id}/data.json?x=1`,
    )
  })

  test("a page's URL without its slash redirects to a path, on either port", async () => {
    const { id } = await open("report.html")
    for (const res of [await pages(id), await api(id)]) {
      expect(res.status).toEqual(302)
      expect(res.headers.get("location")).toEqual(`/view/page/${id}/`)
    }
  })

  test("next to a page, only web files outside dot directories", async () => {
    const { id } = await open("report.html")
    await mkdir(join(dir, ".git"))
    await writeFile(join(dir, ".git", "config"), "secret")
    await writeFile(join(dir, ".env"), "secret")
    await writeFile(join(dir, "key.pem"), "secret")
    await mkdir(join(dir, "assets"))
    await writeFile(join(dir, "assets", "app.js"), "")
    const js = await pages(`${id}/assets/app.js`)
    expect(js.status).toEqual(200)
    expect(js.headers.get("content-type")).toContain("text/javascript")
    for (const path of [".git/config", ".env", "key.pem", "assets/../.env", "..%2Fstate"]) {
      expect((await pages(`${id}/${path}`)).status, path).toEqual(404)
    }
  })

  test("not even a web file in a dot directory or above the page, or through a link", async () => {
    await mkdir(join(dir, "site", ".hidden"), { recursive: true })
    // Writes data.json a level up, next to site/
    const { id } = await open("site/report.html")
    await writeFile(join(dir, "site", "ok.json"), "{}")
    await writeFile(join(dir, "site", ".hidden", "data.json"), "{}")
    await symlink("../data.json", join(dir, "site", "up.json"))
    await symlink(".hidden/data.json", join(dir, "site", "hidden.json"))
    expect((await pages(`${id}/ok.json`)).status).toEqual(200)
    for (const path of [".hidden/data.json", "..%2Fdata.json", "up.json", "hidden.json"]) {
      expect((await pages(`${id}/${path}`)).status, path).toEqual(404)
    }
  })

  test("the pages port has no files API, and the agent's activity stays on the API port", async () => {
    const { id } = await open("report.html")
    expect((await pages("files")).status).toEqual(404)
    expect((await pages("files", { method: "POST", body: "{}" })).status).toEqual(404)
    expect((await pages(`${id}/_ah/activity`)).status).toEqual(404)
    const thread = `files/thread?path=${encodeURIComponent(join(dir, "report.html"))}`
    expect((await pages(thread)).status).toEqual(404)
    expect((await api(thread)).status).toEqual(200)
    // Requests come from the page itself
    const request = await pages(`${id}/_ah/request`, {
      method: "POST",
      body: JSON.stringify({ kind: "chat", text: "hello" }),
    })
    expect(request.status).toEqual(200)
    // Or from outside the page, like the helix pane, through the API port
    const fromOutside = `files/request?path=${encodeURIComponent(join(dir, "report.html"))}`
    const comment = {
      method: "POST",
      body: JSON.stringify({ kind: "comment", text: "why?", args: { selection: "hi" } }),
    }
    expect((await pages(fromOutside, comment)).status).toEqual(404)
    const sent = await api(fromOutside, comment)
    expect(sent.status).toEqual(200)
    expect(await sent.json()).toMatchObject({
      request: { kind: "comment", text: "why?", args: { selection: "hi" } },
      agentConnected: false,
    })
  })

  test("a page app's routes are under _ah/, and what it doesn't answer is ah's", async () => {
    const app: PageApp = {
      routes: async (sub, _req, path) =>
        sub === "_ah/hello" || sub === "hello" ? new Response(path) : null,
    }
    backend = new PageBackend(7420, 7421, new MemoryDirectory(), null, [app])
    const { id } = await open("index.html")
    const hello = await pages(`${id}/_ah/hello`)
    expect(await hello.text()).toBe(join(dir, "index.html"))
    expect((await pages(`${id}/_ah/other`)).status).toBe(404)
    expect((await pages(`${id}/hello`)).status).toBe(404)
  })

  describe("with keys in home", () => {
    const realHome = process.env.HOME
    let home: string
    let key: string
    beforeEach(async () => {
      home = join(dir, "home")
      process.env.HOME = home
      key = join(home, ".ssh", "id_ed25519")
      await mkdir(join(home, ".ssh"), { recursive: true })
      await writeFile(key, "secret")
      await writeFile(join(home, ".ssh", "config.html"), "secret")
    })
    afterEach(() => {
      process.env.HOME = realHome
    })

    const bind = (path: string) =>
      api("files", { method: "POST", body: JSON.stringify({ path, address: null }) })

    test("binding a file there is refused, saying which", async () => {
      const path = join(home, ".ssh", "config.html")
      const res = await bind(path)
      expect(res.status).toEqual(403)
      expect(await res.text()).toContain(path)
      // Nor through a link to it
      await symlink(path, join(dir, "link.html"))
      expect((await bind(join(dir, "link.html"))).status).toEqual(403)
    })

    test("its id, though signed, is the same as a missing file's", async () => {
      const id = fileId(join(home, ".ssh", "config.html"))
      const missing = fileId(join(dir, "missing.html"))
      for (const page of [`${id}/`, `${missing}/`]) {
        expect((await pages(page)).status, page).toEqual(404)
        expect((await api(page)).status, page).toEqual(404)
      }
      expect(await backend.upgradePage(`${id}/_ah/socket`, new URLSearchParams())).toBe(
        null,
      )
    })

    test("a page swapped for a link to it is gone", async () => {
      const { id } = await open("report.html")
      expect((await pages(`${id}/`)).status).toEqual(200)
      expect(
        await backend.upgradePage(`${id}/_ah/socket`, new URLSearchParams()),
      ).toBeTypeOf("function")
      await rm(join(dir, "report.html"))
      await symlink(join(home, ".ssh", "config.html"), join(dir, "report.html"))
      expect((await pages(`${id}/`)).status).toEqual(404)
      expect((await api(`${id}/`)).status).toEqual(404)
      expect(await backend.upgradePage(`${id}/_ah/socket`, new URLSearchParams())).toBe(
        null,
      )
    })

    test("a link next to a page doesn't reach it", async () => {
      // The page in home, so the link is under it
      await mkdir(join(home, "site"))
      const page = join(home, "site", "report.html")
      await writeFile(page, "<body></body>")
      const { id } = (await (await bind(page)).json()) as { id: string }
      await writeFile(join(home, "site", "ok.json"), "{}")
      await symlink(join(home, ".ssh", "config.html"), join(home, "site", "config.html"))
      await symlink(key, join(home, "site", "key.txt"))
      expect((await pages(`${id}/ok.json`)).status).toEqual(200)
      for (const path of ["config.html", "key.txt"])
        expect((await pages(`${id}/${path}`)).status, path).toEqual(404)
    })

    test("an ordinary file still works", async () => {
      const { id } = await open("report.html")
      expect(await (await pages(`${id}/`)).text()).toContain("<p>hi</p>")
      expect((await pages(`${id}/data.json`)).status).toEqual(200)
    })
  })

  test("a page's URL is the one ah gave out", async () => {
    const { id } = await open("report.html")
    const [slug, , signature] = id.split("~")
    const other = Buffer.from(join(dir, "data.json")).toString("base64url")
    expect((await pages(`${slug}~${other}~${signature}/`)).status).toEqual(404)
    expect((await api(`${slug}~${other}~${signature}/`)).status).toEqual(404)
    expect((await pages("report-1a2b3c4d/")).status).toEqual(404)
  })
})
