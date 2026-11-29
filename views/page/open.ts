/// <reference lib="dom" />

// The browser half of a page app's buttons that open another of ah's pages
// (app.ts): the server opens a window on the Mac and says 204, or for a page
// on another device answers with the URL, which this tab goes to.

/** POST `body`, as JSON, to the opener at `url`, and go to the page it answers with,
 * if any. The navigation starts after this returns, so a caller that clears
 * a busy button then leaves it clear for Back, which can restore this page
 * as it was. Throws with the server's message when it can't open it. */
export async function openPage(url: URL, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error((await res.text()) || `${res.status}`)
  if (res.status === 204) return
  const { url: to }: { url: string } = await res.json()
  location.assign(to)
}
