// The dashboard's routes, under /view/dashboard/: the page, and the SSE stream
// it follows. The server follows Rex (platform/rex.ts) and hands each new RexState
// to onRex; the dashboard keeps a live jj log for
// every open workspace (jj.ts), and pushes both to the page (page.html, with
// its script in client.ts), along with each tab's file, its workspace's
// current tracker (core/trackers.ts), which the page shows with doc's <ah-markdown>
// element, or in a frame for an html file, and what's wrong with ah's setup,
// which the page lists under a warning icon. The focused workspace gets
// snapshotted once edits settle, so @ stays current between jj commands. The
// logs and snapshots run only while a page is open, and for a few seconds
// after the last one goes, for a reload.

import { readFile } from "node:fs/promises"
import { assetPath } from "../../platform/assets.ts"
import type { Problem } from "../../platform/install_check.ts"
import { ClientBundles } from "../../platform/bundle.ts"
import { requestOrigin } from "../../platform/origin.ts"
import type { PageBackend } from "../page/routes.ts"
import type { DocBackend } from "../doc/routes.ts"
import type { Core } from "../../core/core.ts"
import {
  fileKind,
  type RexState,
  type TrackerEntry,
  type WorkspaceTrackers,
} from "../../model.ts"
import { GRACE_MS, Presence } from "../../platform/presence.ts"
import { selectTab } from "../../platform/rex.ts"
import { LogWatcher, SnapshotWatcher } from "./jj.ts"
import { rootFinder } from "../../core/workspace.ts"
import { focusedRoot, resolve, type State } from "./workspace.ts"

// Changes on every server start. The page reloads when it reconnects to a
// different server, so restarting the server is enough to pick up page edits.
const SERVER_VERSION = String(Date.now())

const encoder = new TextEncoder()

type Client = ReadableStreamDefaultController<Uint8Array>

const send = (c: Client, event: string, data: string) =>
  c.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`))

const logEvent = (root: string, html: string) => JSON.stringify({ root, html })

/** A workspace's trackers as the page's switcher shows them */
const trackersEvent = (root: string, t: WorkspaceTrackers) =>
  JSON.stringify({
    root,
    current: t.current,
    active: paths(t.active),
    parked: paths(t.parked),
  })

const paths = (entries: TrackerEntry[]) => entries.map((a) => a.path)

/** A tab's file as the page shows it: `frame` for an html page, in an
 * <iframe> of `url` on the pages origin, otherwise in <ah-markdown>. `url`
 * is a path, since the page may be on either site. */
interface ShownDoc {
  path: string
  url: string
  frame: boolean
}

const docEvent = (tab: string, doc: ShownDoc | null) =>
  JSON.stringify({
    tab,
    path: doc?.path ?? null,
    url: doc?.url ?? null,
    frame: doc?.frame ?? false,
  })

interface Health {
  rex: string | null
  setup: Problem[]
}

export interface DashboardOptions {
  /** The page shows each file with <ah-markdown> or in a frame of an html
   * page, so the backend has to hold the file open before the page hears about it */
  doc: DocBackend
  page: PageBackend
  /** The agents, whose files the tabs show */
  core: Core
  /** The problems `ah doctor` finds with ah's setup. They're the user's
   * to fix, so the page shows them and agents aren't told. */
  setupProblems: () => Problem[]
}

/** How often the stream says the server is still there; the page goes grey
 * after a few missed (client.ts) */
const PING_MS = 15_000

export class Dashboard {
  #page = readFile(assetPath("views/dashboard/page.html"), "utf8")
  #bundles = new ClientBundles("dashboard")
  #state: State = { focused: null, tabs: [] }
  #stateJson = JSON.stringify(this.#state)
  #logs = new Map<string, LogWatcher>()
  #snapshotter: SnapshotWatcher | null = null
  #clients = new Set<Client>()
  /** Whether the watchers run: while a page is following the stream, and
   * for the grace after the last one leaves */
  #watching = false
  #unwatch: ReturnType<typeof setTimeout> | undefined
  /** Whether a dashboard window is open, for telling agents when none is
   * (core/notices.ts) */
  readonly presence = new Presence()
  #rex: RexState | null = null
  /** tab -> its file */
  #files = new Map<string, string>()
  /** workspace root -> its trackers, as last sent */
  #trackers = new Map<string, string>()
  /** tab -> what the page was last told to show */
  #shown = new Map<string, ShownDoc>()
  #docQueue: Promise<void> = Promise.resolve()
  /** What's wrong with the server's view of Rex and with ah's setup, as
   * last sent */
  #health: Health = { rex: null, setup: [] }

  readonly options: DashboardOptions

  constructor(options: DashboardOptions) {
    this.options = options
    options.core.subscribe(() => this.#syncFiles())
    // So the page can tell a hung server from a quiet one, which an open
    // stream alone doesn't
    setInterval(() => {
      this.#broadcast("ping", "{}")
      // So the warning goes away soon after the user fixes the setup
      if (this.#clients.size) this.#setHealth({ setup: options.setupProblems() })
    }, PING_MS).unref()
  }

  /** Why the server can't follow Rex, or null when it can */
  setRexTrouble(rex: string | null) {
    this.#setHealth({ rex })
  }

  #setHealth(change: Partial<Health>) {
    const next = { ...this.#health, ...change }
    if (JSON.stringify(next) === JSON.stringify(this.#health)) return
    this.#health = next
    this.#broadcast("health", JSON.stringify(next))
  }

  /** Each tab's file, its workspace's current tracker, and each
   * workspace's trackers; tells the page about the ones that changed */
  #syncFiles() {
    if (!this.#rex) return
    const trackers = new Map<string, WorkspaceTrackers>()
    for (const root of new Set(this.#state.tabs.map((t) => t.root)))
      trackers.set(root, this.options.core.trackers.get(root))
    for (const [root, t] of trackers) {
      const json = trackersEvent(root, t)
      if (this.#trackers.get(root) === json) continue
      this.#trackers.set(root, json)
      this.#broadcast("trackers", json)
    }
    for (const root of this.#trackers.keys())
      if (!trackers.has(root)) this.#trackers.delete(root)
    const next = new Map<string, string>()
    for (const tab of this.#state.tabs) {
      const current = trackers.get(tab.root)?.current
      if (current) next.set(tab.id, current)
    }
    for (const tab of new Set([...this.#files.keys(), ...next.keys()])) {
      const path = next.get(tab) ?? null
      if ((this.#files.get(tab) ?? null) === path) continue
      // One at a time, since show takes a moment: two quick changes for a
      // tab would otherwise broadcast whichever finished last
      this.#docQueue = this.#docQueue.then(async () => {
        // Also reopens it if someone closed it
        const shown = path && (await this.#show(path))
        if (shown) this.#shown.set(tab, shown)
        else this.#shown.delete(tab)
        this.#broadcast("doc", docEvent(tab, shown || null))
      })
    }
    this.#files = next
  }

  /** Open the file in the backend that shows it. An html page is dark and
   * see-through, to match the dashboard. */
  async #show(path: string): Promise<ShownDoc | null> {
    if (fileKind(path) === "page") {
      const info = await this.options.page.show(path)
      return info && { path, url: `${info.url}?in=dashboard`, frame: true }
    }
    const info = await this.options.doc.show(path)
    return info && { path, url: info.url, frame: false }
  }

  onRex(rex: RexState) {
    // A fresh finder each time: a cached root can be removed (`jjw rm` with
    // a tab still in it), and a cached miss can become a workspace
    this.#rex = rex
    this.#setState(resolve(rex, rootFinder(), this.#state.focused))
    // Tabs open and close
    this.#syncFiles()
  }

  #setState(next: State) {
    const nextJson = JSON.stringify(next)
    if (nextJson === this.#stateJson) return
    this.#state = next
    this.#stateJson = nextJson
    this.#syncWatchers()
    this.#broadcast("state", this.#stateJson)
  }

  /** How many pages are following the stream */
  get pages(): number {
    return this.#clients.size
  }

  #broadcast(event: string, data: string) {
    for (const c of this.#clients) {
      try {
        send(c, event, data)
      } catch {
        this.#clients.delete(c)
        this.#clientsChanged()
      }
    }
  }

  #clientsChanged() {
    this.presence.update(this.#clients.size)
    clearTimeout(this.#unwatch)
    if (this.#clients.size && !this.#watching) {
      this.#watching = true
      this.#syncWatchers()
    } else if (!this.#clients.size && this.#watching) {
      this.#unwatch = setTimeout(() => {
        this.#watching = false
        this.#syncWatchers()
      }, GRACE_MS)
      this.#unwatch.unref()
    }
  }

  // A log watcher for every open workspace, not only the focused one, so a
  // tab switch shows an up-to-date log straight from the page's cache.
  #syncWatchers() {
    const open = new Set(this.#watching ? this.#state.tabs.map((t) => t.root) : [])
    for (const [root, watcher] of this.#logs) {
      if (open.has(root)) continue
      watcher.close()
      this.#logs.delete(root)
    }
    for (const root of open) {
      if (this.#logs.has(root)) continue
      this.#logs.set(
        root,
        new LogWatcher(root, (html) => this.#broadcast("jj", logEvent(root, html))),
      )
    }
    // Only the focused workspace gets snapshotted: it's the one on screen, and
    // watching every file in every open workspace would be wasteful
    const focused = this.#watching ? focusedRoot(this.#state) : null
    if (this.#snapshotter?.root !== focused) {
      this.#snapshotter?.close()
      this.#snapshotter = focused ? new SnapshotWatcher(focused) : null
    }
  }

  /** `rest` is the path after /view/dashboard/ */
  async handle(req: Request, rest: string): Promise<Response> {
    if (rest === "") {
      this.#bundles.prebuild("client.js")
      // The pages origin of the site this page is on, for its frames
      const pages = requestOrigin(this.options.page.pagesPort, req)
      return new Response((await this.#page).replaceAll("{{pages-origin}}", pages), {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    }
    if (this.#bundles.has(rest)) return await this.#bundles.response(rest)
    if (rest === "events") return this.#events()
    if (rest === "focus" && req.method === "POST") return await this.#focus(req)
    if (rest === "tracker" && req.method === "POST") return await this.#pickTracker(req)
    return new Response("not found", { status: 404 })
  }

  /** Show a tab in Rex, for a click on its chip, leaving focus on the dashboard */
  async #focus(req: Request): Promise<Response> {
    const { tab: id }: { tab?: unknown } = await req.json()
    const tab = this.#state.tabs.find((t) => t.id === id)
    if (!tab) return new Response("no such tab", { status: 404 })
    try {
      await selectTab(tab.session, tab.id)
    } catch (e) {
      console.error("ah:", e)
      return new Response("couldn't focus the tab", { status: 502 })
    }
    // Rex in the background may not report the switch until it's in front,
    // so the dashboard follows the click itself
    this.#setState({ ...this.#state, focused: tab.id })
    return new Response(null, { status: 204 })
  }

  /** Switch a tab's workspace to another of its trackers, active or parked */
  async #pickTracker(req: Request): Promise<Response> {
    const { tab: id, path }: { tab?: unknown; path?: unknown } = await req.json()
    const tab = this.#state.tabs.find((t) => t.id === id)
    if (!tab) return new Response("no such tab", { status: 404 })
    const trackers = this.options.core.trackers
    const { active, parked } = trackers.get(tab.root)
    if (!paths([...active, ...parked]).includes(path as string))
      return new Response("not a tracker there", { status: 400 })
    trackers.add(tab.root, path as string)
    return new Response(null, { status: 204 })
  }

  #events(): Response {
    let controller: Client
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c
        this.#setHealth({ setup: this.options.setupProblems() })
        this.#clients.add(c)
        // Starts the watchers for the first page, which gets each log in
        // the broadcast after its first render
        this.#clientsChanged()
        // Reconnect soon after a restart, so the page is back before a command
        // looks for one to show something in (EventSource waits seconds by
        // default)
        c.enqueue(encoder.encode("retry: 500\n\n"))
        send(c, "hello", JSON.stringify({ version: SERVER_VERSION }))
        send(c, "state", this.#stateJson)
        send(c, "health", JSON.stringify(this.#health))
        for (const [root, watcher] of this.#logs) {
          if (watcher.html !== null) send(c, "jj", logEvent(root, watcher.html))
        }
        for (const json of this.#trackers.values()) send(c, "trackers", json)
        for (const [tab, doc] of this.#shown) send(c, "doc", docEvent(tab, doc))
      },
      cancel: () => {
        this.#clients.delete(controller)
        this.#clientsChanged()
      },
    })
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    })
  }
}
