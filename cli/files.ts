// `ah window`, and what every command that shows a file shares: its path,
// binding it in the server (/view/<kind>/files) and showing its page, its
// thread's URL, and listing what pages show and closing a file's windows.

import { realpathSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve as resolvePath } from "node:path"
import { Command } from "@commander-js/extra-typings"
import { callServer, die, ensureStarted, portOption, serverUrl } from "./shared.ts"
import { pickAgentNear } from "./agents.ts"
import { showUrl, windowName } from "../platform/window.ts"
import { type ViewKind, viewWindow } from "../views/windows.ts"
import type { Shown } from "../views/follow.ts"
import { currentAgent, currentAddress } from "../platform/session.ts"
import { type Status, status } from "../platform/server.ts"
import { configPath, readConfig } from "../platform/config.ts"
import { run } from "../platform/proc.ts"
import { isTaggedNode, tailscaleServeHints } from "../platform/tailscale.ts"
import { openable, rootFinder } from "../core/workspace.ts"
import { FILE_KINDS, type FileKind, fileKind } from "../model.ts"
import type { FileInfo, Location } from "../subjects/files/files.ts"
import type { ShowRequest } from "../subjects/files/routes.ts"

/** The real path, or the absolute one for a file that may be gone */
export function absolute(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    return resolvePath(file)
  }
}

/** `realPathOrDie`, for a file to serve: under the cwd or its workspace */
export function openablePathOrDie(file: string): string {
  return servableOrDie(realPathOrDie(file))
}

/** For a file to write and then serve: check it before writing, so a refused
 * one isn't left behind */
export function newPathOrDie(file: string): string {
  return servableOrDie(join(absolute(dirname(file)), basename(file)))
}

function servableOrDie(path: string): string {
  if (!openable(path, process.cwd())) {
    die(`ah: ${path} is outside this directory and its jj workspace, so ah won't serve it`)
  }
  return path
}

/** The file's real path, or exit with a hint if it's only in the notes dir */
function realPathOrDie(file: string): string {
  try {
    return realpathSync(file)
  } catch {
    const root = rootFinder()(process.cwd()) ?? process.cwd()
    const inNotes = join(root, ".claude/notes", file)
    let hint = ""
    try {
      if (statSync(inNotes).isFile()) {
        hint = ` (did you mean ${relative(process.cwd(), inNotes)}?)`
      }
    } catch {
      /* not there either */
    }
    die(`no such file: ${file}${hint}`)
  }
}

const filesUrl = (kind: FileKind, port: number) => serverUrl(port, `view/${kind}/files`)

/** Where the file's thread takes the agent's events, or requests from
 * outside its page */
export const fileUrl = (path: string, port: number, route: "thread" | "request") =>
  `${filesUrl(fileKind(path), port)}/${route}?path=${encodeURIComponent(path)}`

/** Bind `path` to the agent this runs in, or from a shell in Rex, an agent
 * in its tab; the URL of its page, and where pages already show it */
export async function showInServer(
  kind: FileKind,
  port: number,
  path: string,
): Promise<{ url: URL; views: Location[] }> {
  const address = currentAddress()
  await ensureStarted(port)
  const agentId = address ? null : await pickAgentNear(port)
  const request: ShowRequest = address
    ? { path, address, agent: currentAgent(address) }
    : { path, address, agentId }
  const opened = await callServer<FileInfo>(filesUrl(kind, port), { body: request })
  if (!address && !agentId) {
    console.error(
      `ah: not in an agent session or a tab with one; ${whereCommentsGo(opened)}`,
    )
  }
  // HTML pages are on the port above the server's
  const origin = serverUrl(kind === "page" ? port + 1 : port, "")
  return { url: new URL(opened.url, origin), views: opened.views }
}

/** Where the server routes a file's comments, for one shown with no agent
 * to bind it to */
function whereCommentsGo({ address, addressAlive, via }: FileInfo): string {
  // A live address always has a route
  if (!addressAlive || !via)
    return "no agent can take comments now, so they queue for the next one"
  switch (via) {
    case "agent":
      return `comments go to ${address}, the agent this file is bound to`
    case "tab":
      return `this file's agent is gone, so comments go to ${address} in its tab`
    case "workspace":
      return `comments go to ${address}, an agent in this file's workspace`
  }
}

/** Give `url` to $BROWSER, if there is one: how a machine with no desk opens
 * a page when no desk follows it. A Rex terminal sets it to rex-open, which
 * opens the URL on the device whose Rex app has the pane. The URL is printed
 * either way, so a failure is only reported. */
export async function browse(url: string) {
  const browser = process.env.BROWSER
  if (!browser) return
  try {
    const { success, code, stderr } = await run(browser, [url], { timeout: 10_000 })
    // No code when it was killed, as at the timeout
    const why =
      stderr.trim() ||
      (code === null ? "it didn't finish in 10 seconds" : `it exited with ${code}`)
    if (!success) console.error(`ah: ${browser} didn't open the page: ${why}`)
  } catch (e) {
    console.error(`ah: can't run ${browser}: ${(e as Error).message}`)
  }
}

/** Print `url`, from the server at `port`, at the server's Tailscale Serve
 * HTTPS name, for reading on another device, and return it. First print
 * `tailscale serve` commands on stderr for any unmapped port (`port` or
 * `port + 1`): pages on each port link to the other. */
export async function printTailnetUrl(url: URL, port: number): Promise<URL> {
  const host = (await callServer<Status>(serverUrl(port, "status?remote"))).tailscale?.host
  if (!host) {
    const { owner } = readConfig()
    die(
      !owner && (await isTaggedNode())
        ? `ah: the ah server takes no requests from the tailnet: this is a tagged Tailscale node, which has no login of its own, and ${configPath()} has no owner`
        : "ah: the ah server has no Tailscale identity (Tailscale isn't connected, or tailscale isn't on the server's PATH); if Tailscale just connected, retry in 30 seconds",
    )
  }
  // The pages port is the one above the API port
  const hints = await tailscaleServeHints([port, port + 1], host)
  if (hints.length)
    console.error(
      `ah: not served on Tailscale yet; run:\n${hints.map((h) => `  ${h}`).join("\n")}`,
    )
  const remote = new URL(url.href)
  remote.protocol = "https:"
  remote.hostname = host
  console.log(remote.href)
  return remote
}

/** On a machine with no desk, show `remote`, a page of `view` at its
 * Tailscale URL, from the server at `port`: tell the server, so desks that
 * follow this machine open a window for it (views/follow.ts), or if none
 * does, give it to $BROWSER. */
export async function showElsewhere(
  remote: URL,
  port: number,
  view: { kind: ViewKind; name: string },
) {
  const shown: Shown = { path: remote.pathname + remote.search, ...view }
  const { followers } = await callServer<{ followers: number }>(serverUrl(port, "shown"), {
    body: shown,
  })
  if (!followers) await browse(remote.href)
}

/** Show `path`'s page at `url`, from the server at `port`, as `showPage`
 * does, and print its URL. With `remote`, or on a machine with no desk,
 * print its Tailscale URL instead and show nothing here. With no desk and
 * no `remote`, show it elsewhere (`showElsewhere`). */
export async function showFile(
  place: "window" | "tab",
  url: URL,
  path: string,
  shown: Location[],
  port: number,
  remote = false,
) {
  const { desk } = readConfig()
  if (remote || !desk) {
    // It's read in a browser tab on another device
    url.searchParams.set("in", "tab")
    const tailnet = await printTailnetUrl(url, port)
    if (!remote)
      await showElsewhere(tailnet, port, { kind: fileKind(path), name: windowName(path) })
    return
  }
  await showPage(place, url, path, shown)
  console.log(url.href)
}

/** `path`'s page in a window of its own or a tab of the default browser,
 * taking focus only as `focusHere` allows. With `shown` saying a window
 * already shows it, that window comes forward instead. */
export async function showPage(
  place: "window" | "tab",
  url: URL,
  path: string,
  shown: Location[],
) {
  // Its socket says so, for `ah window ls`
  url.searchParams.set("in", place)
  await showUrl(
    place,
    url.href,
    viewWindow(fileKind(path), windowName(path)),
    shown.includes("window"),
  )
}

/** A file as `ah window ls` prints it: id, path, where its pages are, agent,
 * and where its comments go */
function fileLine(f: FileInfo): string {
  const address = f.address ? `${f.address}${f.addressAlive ? "" : " (gone)"}` : "-"
  const views = f.views.length ? f.views.join(",") : "-"
  return [f.id, f.path, views, f.agent ?? "-", address].join("\t")
}

export const windows = new Command("window")
  .summary("The windows and tabs tools are open in")
  .description(
    "The windows and browser tabs ah's tools are open in, and the dashboard's slot",
  )
  .action(function () {
    this.help()
  })

windows
  .command("ls")
  .summary("List the files pages show")
  .description(
    "List the files pages show now, one line per file. Each line shows the file's id, its path, where its pages are (window, tab, or dashboard), the agent it's bound to, and where its comments go.",
  )
  .addOption(portOption())
  .action(async ({ port }) => {
    if (!(await status(port))) return console.error("ah: server not running, nothing shown")
    // Each backend's, oldest first
    const files = (
      await Promise.all(
        FILE_KINDS.map((kind) => callServer<FileInfo[]>(filesUrl(kind, port))),
      )
    ).flat()
    for (const f of files) console.log(fileLine(f))
  })

windows
  .command("close")
  .summary("Close the windows showing a file")
  .description(
    "Close the windows and browser tabs that show a file. The dashboard keeps showing it if it's a tracker there. The file stays bound to its agent, and comments sent to it still arrive.",
  )
  .argument("<file>")
  .addOption(portOption())
  .action(async (file, { port }) => {
    // The file may be gone by now
    const path = absolute(file)
    if (!(await status(port))) return console.error("ah: server not running, nothing shown")
    const query = new URLSearchParams({ path })
    const res = await fetch(`${filesUrl(fileKind(path), port)}?${query}`, {
      method: "DELETE",
    })
    if (res.status === 404) return console.error(`ah: no window shows ${path}`)
    if (!res.ok) die(`ah: ${(await res.text()).trim()}`)
    console.log(`closed ${path}`)
  })
