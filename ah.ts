#!/usr/bin/env node
// ah, the agent host: a local server for watching agent sessions and the
// views of files they show the user. The CLI's groups (`ah -h`) are the
// tools agents show the user (tool), the windows they're in (window), the
// messages between pages and agents (message), workspaces, doctor, the
// server, hooks, and debug. The code is in five layers, each using only the
// ones under it, and all of them the model's types (model.ts):
//
// - cli/: the commands, and the clients of the server's routes they call.
//   The server's code is the four layers under it.
// - views/<name>/: a view's page and routes (/view/<name>/): the dashboard,
//   and the doc and page subject types that serve a file's views, the
//   stack and home, apps on pages (views/page/app.ts), and skepsis,
//   a diff review. What more than one view uses is at the top of views/
//   (the terminal theme, GitHub's markdown styles, the views' windows, and
//   the windows a desk opens for the pages hosts show) and in views/thread/
//   (the conversation panel and selection popover).
// - core/: the agents, their registry, the tab titles they give Rex tabs,
//   and the tracker role (routes under /core/).
// - subjects/: the files open in views, the agent each is bound to
//   (subjects/files/), and each one's thread of requests to it
//   (subjects/thread/). Agents reach it through AgentDirectory, which the
//   core's directory implements.
// - platform/: starting and stopping the server, its ports, processes and
//   paths, and the adapters for Rex (rex.ts) and the harnesses' sessions
//   (session.ts).
//
// .oxlintrc.json enforces the order, tests aside.

import { Command } from "@commander-js/extra-typings"
import { serve as nodeServe } from "@hono/node-server"
import { readFile } from "node:fs/promises"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { Dashboard } from "./views/dashboard/routes.ts"
import { DocBackend } from "./views/doc/routes.ts"
import { PageBackend } from "./views/page/routes.ts"
import { pageScripts, workstreamOpener } from "./views/page/upgrade.ts"
import { type OpenFile, presenter } from "./views/page/app.ts"
import { stackApp } from "./views/stack/routes.ts"
import { textDiff } from "./views/stack/github.ts"
import { diffApp, type OpenDiff } from "./views/skepsis/app.ts"
import { SkepsisView } from "./views/skepsis/routes.ts"
import { refused, resolveBinding } from "./subjects/files/routes.ts"
import { noteApp } from "./views/workspaces/app.ts"
import { homeApp } from "./views/home/routes.ts"
import { tool } from "./cli/tool.ts"
import { message } from "./cli/message.ts"
import { doctor, workspace } from "./cli/workspace.ts"
import { hook } from "./cli/hook.ts"
import { debug } from "./cli/debug.ts"
import { watchOpencode } from "./core/opencode.ts"
import { Core } from "./core/core.ts"
import { Upgrades } from "./core/upgrades.ts"
import { TitleSetter } from "./core/tabtitle/setter.ts"
import { assetPath } from "./platform/assets.ts"
import { asset, encodeResponse } from "./platform/encoding.ts"
import { upgradeState } from "./platform/state_version.ts"
import { makeStateDir } from "./platform/paths.ts"
import { boxCss } from "./views/dashboard/box.ts"
import { die, portOption } from "./cli/shared.ts"
import { installProblems } from "./platform/install_check.ts"
import { configPath, readConfig } from "./platform/config.ts"
import { servableFile } from "./platform/servable.ts"
import { scrubSessionEnv } from "./platform/session.ts"
import {
  frameAncestors,
  type GateRequest,
  gateRequest,
  redirect,
} from "./platform/origin.ts"
import { isTaggedNode, TailscaleIdentity, tailscaleIdentity } from "./platform/tailscale.ts"
import { themeCss } from "./views/theme.ts"
import { type FileKind, fileKind, type RexState } from "./model.ts"
import { showPage, windows } from "./cli/files.ts"
import { openWindow, showUrl } from "./platform/window.ts"
import { viewWindow } from "./views/windows.ts"
import { followHost, parseShown, ShownStreams } from "./views/follow.ts"
import {
  onRexHealth,
  type RexHealth,
  rexHealth,
  rexTrouble,
  watchRex,
} from "./platform/rex.ts"
import {
  ensureServer,
  defaultFiles,
  type Status,
  status,
  stopServer,
  waitForPages,
  writePidFile,
} from "./platform/server.ts"

/** "3h12m", "5m", "40s" */
function duration(ms: number): string {
  const s = Math.floor(ms / 1000)
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)]
  return h ? `${h}h${m}m` : m ? `${m}m` : `${s}s`
}

/** `ah server status`'s lines on Rex */
function rexLines(rex: RexHealth): string[] {
  const ago = (at: number) => `${duration(Date.now() - at)} ago`
  const { connected, lastEventAt, reconnects } = rex.events
  const events = [connected ? "connected" : "not running"]
  if (lastEventAt !== null) events.push(`last event ${ago(lastEventAt)}`)
  if (reconnects)
    events.push(`${reconnects} ${reconnects === 1 ? "reconnect" : "reconnects"}`)
  const lines = [`rex events: ${events.join(", ")}`]
  if (rex.lastCall) {
    const { at, error } = rex.lastCall
    lines.push(`last rex call: ${ago(at)}, ${error === null ? "ok" : `failed: ${error}`}`)
  }
  if (rex.unrunnable) lines.push(rex.unrunnable)
  if (rex.binary !== "rex") lines.push(`rex: ${rex.binary} (the one on PATH was gone)`)
  return lines
}

interface ViewRoutes {
  /** `rest` is the path after /view/<name>/ */
  handle(req: Request, rest: string): Promise<Response>
  /** A WebSocket at `rest`: what to do with it once connected, or null if
   * there's nothing there */
  upgrade?(rest: string, query: URLSearchParams): Promise<((ws: WebSocket) => void) | null>
}

async function serve(port: number) {
  const startedAt = Date.now()
  // Once, before anything else: a bad file stops the server here
  const config = readConfig()
  // A throw in an event listener or a promise nobody awaits would end the
  // server, and every page's socket and editor pane with it. So far each has
  // been one request's problem, so it's logged and the server carries on.
  process.on("uncaughtException", (e) => console.error("ah: uncaught exception:", e))
  process.on("unhandledRejection", (e) => console.error("ah: unhandled rejection:", e))
  scrubSessionEnv(process.env)
  // Agents' HTML pages run whatever scripts they include, so they get an
  // origin of their own, which this port refuses (views/page/routes.ts)
  const pagesPort = port + 1

  // Both ports before anything else: a second server, from two commands
  // starting one at once, dies here rather than delivering held messages
  // again and saving its registry over the winner's. Requests wait for the
  // setup below. Reading the Tailscale identity the gates take touches none
  // of ah's state, so the first read runs while the ports bind.
  const tailscale = new TailscaleIdentity(() => tailscaleIdentity(config.owner))
  const identity = tailscale.refresh()
  const { promise: ready, resolve: setUp } = Promise.withResolvers<void>()
  const sockets = new WebSocketServer({ noServer: true })
  const refuse = (socket: Duplex, status: string) => {
    // Nothing else listens on a socket the server hands over for an upgrade,
    // so a client resetting it, as a page reconnecting to a file a restart
    // forgot can, would crash the server
    socket.on("error", () => {})
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
  }

  /** Serve one port, taking only the requests its gate allows, in frames
   * only on `framedBy`'s pages */
  const listen = (
    p: number,
    fetch: (req: Request) => Response | Promise<Response>,
    upgrade: (
      pathname: string,
      query: URLSearchParams,
    ) => Promise<((ws: WebSocket) => void) | null>,
    framedBy?: number,
  ) =>
    new Promise<void>((resolve, reject) => {
      const allows = async (req: GateRequest) => {
        await ready
        return await tailscale.allows(p, framedBy, req)
      }
      const gated = async (req: Request) => {
        const gate = gateRequest(req.url, req.headers)
        const res = (await allows(gate))
          ? await fetch(req)
          : new Response("forbidden", { status: 403 })
        // Compressed only from the tailnet, which Serve's headers mark
        const framed = await encodeResponse(req, res, gate.proxied)
        // Appended, so a response's own policy applies too
        framed.headers.append(
          "content-security-policy",
          frameAncestors(framedBy, tailscale.current),
        )
        return framed
      }
      const server = nodeServe({ fetch: gated, port: p, hostname: "127.0.0.1" }, () =>
        resolve(),
      )
      server.on("upgrade", async (req, socket, head) => {
        const parsed = URL.parse(req.url ?? "/", "http://127.0.0.1")
        if (!parsed) return refuse(socket, "400 Bad Request")
        if (!(await allows(gateRequest(parsed.href, req.headers))))
          return refuse(socket, "403 Forbidden")
        const accept = await upgrade(parsed.pathname, parsed.searchParams)
        if (!accept) return refuse(socket, "404 Not Found")
        sockets.handleUpgrade(req, socket, head, accept)
      })
      server.on("error", async (e: NodeJS.ErrnoException) => {
        // Two commands starting the server at once: the other one won
        if (e.code !== "EADDRINUSE") return reject(e)
        reject(
          new Error(
            `port ${p} is in use${(await status(p)) ? " by another ah server" : ""}`,
          ),
        )
      })
    })

  await Promise.all([
    listen(
      port,
      (req) => handler(req),
      async (pathname, query) => {
        const inView = viewRoute(pathname)
        return (
          (inView?.rest && (await inView.view.upgrade?.(inView.rest.slice(1), query))) ||
          null
        )
      },
    ),
    listen(
      pagesPort,
      (req) => pagesHandler(req),
      async (pathname, query) => {
        const rest = pageRoute(pathname)
        return rest === undefined ? null : await pageBackend.upgradePage(rest, query)
      },
      port,
    ),
  ])

  // Before anything reads ah's state
  makeStateDir()
  for (const line of upgradeState()) console.error(line)
  const css = (text: string) => asset(text, "text/css; charset=utf-8")
  const readCss = async (path: string) => css(await readFile(assetPath(path), "utf8"))
  const theme = css(themeCss() + boxCss())
  // The stylesheet follows the OS theme, as the markdown pages do. The
  // dashboard is always dark, like the terminal, so its copy drops the light
  // theme.
  const markdown = await readFile(assetPath("views/github-markdown.min.css"), "utf8")
  const markdownCss = css(markdown)
  const markdownDarkCss = css(
    markdown.replace("@media (prefers-color-scheme:light)", "@media not all"),
  )
  const chatCss = await readCss("views/thread/chat.css")
  const taskListCss = await readCss("views/page/task_list.css")
  const stackCss = await readCss("views/stack/stack.css")
  const homeCss = await readCss("views/home/home.css")

  // The core: the agents, and where pages find the ones they're bound to
  const core = Core.load()
  // Files in people's repos that use an old ah format
  const upgrades = new Upgrades([pageScripts, workstreamOpener])
  core.useUpgrades(upgrades)
  const docBackend = new DocBackend(port, core.directory)
  // A stack page's PR body, the stacks and files a home page lists, and the
  // notes a page's buttons ask for (views/workspaces/app.ts) open in a
  // window, as `ah tool doc` or `ah tool page` would open them, or on
  // another device or a machine with no desk, in the tab that asked. Bound
  // either way, so the file's agent is there before the page loads. Like a
  // file the CLI shows, one ah won't serve is refused.
  const present = presenter({ api: port, pages: pagesPort }, config.desk)
  const openFile: OpenFile = async (path, agent, req) => {
    if (!(await servableFile(path))) return refused(path)
    const html = fileKind(path) === "page"
    const { files } = html ? pageBackend : docBackend
    const { url, views } = await files.bind(path, agent)
    return await present(req, html ? "pages" : "api", `${url}?in=tab`, (href) =>
      showPage("window", new URL(href), path, views),
    )
  }
  // A page's diff buttons, like a stack page's diff stats and its PRs' Diff
  // buttons for their titles and bodies: the diff in skepsis, whose comments
  // go to the agent the page is bound to when they're sent. Its URL is the
  // same for the same diff, so a second click brings the first window forward.
  const skepsisView = new SkepsisView(
    (spec, text) =>
      core.sendTo(
        "page" in spec ? pageBackend.files.binding(spec.page) : spec.agent,
        text,
        spec.cwd,
      ),
    (binding) => resolveBinding(core.directory, binding),
    textDiff,
  )
  const openDiff: OpenDiff = async (spec, req) =>
    await present(req, "api", await skepsisView.open(spec), (url) =>
      showUrl("window", url, viewWindow("skepsis", "skepsis"), true),
    )
  const pageBackend = new PageBackend(
    port,
    pagesPort,
    core.directory,
    core.trackers,
    [
      stackApp(openFile, openDiff),
      homeApp(() => core.agents(), openFile),
      diffApp(openDiff),
      noteApp(openFile),
    ],
    upgrades,
  )
  const dashboardBackend = new Dashboard({
    doc: docBackend,
    page: pageBackend,
    core,
    setupProblems: () => installProblems().filter((p) => !p.optional),
  })
  // Off for a second server on the same Rex, which would fight the first one
  // over the titles
  const tabTitles = config.titles ? new TitleSetter() : null
  const routes = {
    dashboard: dashboardBackend,
    doc: docBackend,
    page: pageBackend,
    skepsis: skepsisView,
  } satisfies Record<string, ViewRoutes>

  // One watcher for everything that follows the terminal, and one agent
  // registry. The core goes first: the others ask it about tabs (whose
  // workspace has which tracker). One that throws on a Rex update mustn't
  // keep it from the others, or take down the watcher.
  const onRex = (rex: RexState) => {
    for (const watcher of [core, dashboardBackend, ...(tabTitles ? [tabTitles] : [])]) {
      try {
        watcher.onRex(rex)
      } catch (e) {
        console.error(`ah: ${watcher.constructor.name} failed on a Rex update:`, e)
      }
    }
  }
  void watchRex(onRex)
  onRexHealth(() => dashboardBackend.setRexTrouble(rexTrouble(rexHealth())))
  if (tabTitles) {
    tabTitles.onRegistry(core.registry)
    core.subscribe((registry) => tabTitles.onRegistry(registry))
  }
  // What windows show, so an agent hears when one it opened closes
  core.watchShowing(() => ({
    files: [...docBackend.files.presence(), ...pageBackend.files.presence()],
    dashboard: dashboardBackend.presence.open(),
  }))
  // An agent starting or going away: held comments go to whoever is there
  // now, and pages show whether anyone is. The core keeps which files hold
  // any, so it reaches those that aren't open, and those from before a restart.
  const refreshThreads = () => {
    const held = (kind: FileKind) =>
      core.directory.held.flatMap((subject) =>
        subject.kind === kind ? [subject.path] : [],
      )
    docBackend.files.refresh(held("doc"))
    pageBackend.files.refresh(held("page"))
  }
  refreshThreads()
  core.subscribe(refreshThreads)
  // opencode has no hooks: its service streams its sessions' events
  void watchOpencode(core)

  // Each view lives under /view/<name>/, with relative URLs inside it so
  // views can embed each other, and the host keeps /status and assets any
  // view may use at the root
  const viewRoute = (pathname: string) => {
    const m = pathname.match(/^\/view\/([^/]+)(\/.*)?$/)
    if (!m || !Object.hasOwn(routes, m[1])) return null
    const name = m[1] as keyof typeof routes
    const view: ViewRoutes = routes[name]
    return { name, view, rest: m[2] }
  }
  const pageRoute = (pathname: string) => pathname.match(/^\/view\/page\/(.*)$/)?.[1]

  // The pages this machine's CLI shows, for desks that follow it. A desk's
  // CLI shows its pages itself.
  const shown = config.desk ? null : new ShownStreams()

  const handler = async (req: Request) => {
    const { pathname, searchParams } = new URL(req.url)
    if (pathname === "/") return redirect("/view/dashboard/")
    const inView = viewRoute(pathname)
    if (inView) {
      const { name, view, rest } = inView
      if (!rest) return redirect(`/view/${name}/`)
      return view.handle(req, rest.slice(1))
    }
    if (pathname.startsWith("/core/"))
      return core.handle(req, pathname.slice("/core/".length))
    if (pathname === "/tabtitles") return Response.json(tabTitles?.tabs ?? [])
    if (shown && pathname === "/shown" && req.method === "GET") return shown.subscribe()
    if (shown && pathname === "/shown" && req.method === "POST") {
      // The CLI's, so only from this machine: Serve adds its headers to a
      // request from the tailnet
      if (gateRequest(req.url, req.headers).proxied)
        return new Response("only from this machine\n", { status: 403 })
      const page = parseShown(await req.json().catch(() => null))
      if (!page) return new Response("invalid shown page\n", { status: 400 })
      shown.send(page)
      // With none, the CLI gives the page to $BROWSER instead
      return Response.json({ followers: shown.followers })
    }
    if (pathname === "/status") {
      const identity = searchParams.has("remote")
        ? await tailscale.refresh()
        : tailscale.current
      return Response.json({
        pid: process.pid,
        pages: dashboardBackend.pages,
        views: docBackend.files.pageCount + pageBackend.files.pageCount,
        startedAt,
        rex: rexHealth(),
        tailscale: identity && { host: identity.host },
      } satisfies Status)
    }
    if (pathname === "/github-markdown.css") return markdownCss()
    if (pathname === "/github-markdown-dark.css") return markdownDarkCss()
    if (pathname === "/chat.css") return chatCss()
    if (pathname === "/theme.css") return theme()
    return new Response("not found", { status: 404 })
  }

  // The pages port has only what html pages load
  const pagesHandler = (req: Request) => {
    const { pathname } = new URL(req.url)
    const script = pageBackend.publicScript(pathname)
    if (script) return script
    const rest = pageRoute(pathname)
    if (rest !== undefined) return pageBackend.handlePage(req, rest)
    if (pathname === "/chat.css") return chatCss()
    if (pathname === "/task_list.css") return taskListCss()
    if (pathname === "/stack.css") return stackCss()
    if (pathname === "/home.css") return homeCss()
    return new Response("not found", { status: 404 })
  }
  writePidFile(defaultFiles(), port)
  console.error(`ah: serving http://127.0.0.1:${port} (pid ${process.pid})`)
  console.error(`ah: serving html pages on http://127.0.0.1:${pagesPort}`)
  if (!config.desk)
    console.error(
      `ah: no desk (${configPath()}), so pages open at desks that follow this machine, or as URLs`,
    )
  if (!config.titles) console.error(`ah: tab titles are off (${configPath()})`)
  // The pages hosts show open here, never taking focus: the server has no
  // agent, so focusHere would say to take it. A window already showing the
  // page stays as it is.
  if (config.desk)
    for (const host of config.hosts)
      followHost(host, (url, options) =>
        openWindow(url, options, { take: false, front: null }, true),
      )
  setUp()
  const found = await identity
  if (found)
    console.error(
      `ah: accepting Tailscale Serve requests on https://${found.host}:${port} and :${pagesPort} for ${found.login}`,
    )
  else if (!config.owner && (await isTaggedNode()))
    console.error(
      `ah: this is a tagged Tailscale node and ${configPath()} has no owner, so no requests from the tailnet get in`,
    )
}

const program = new Command("ah").description(
  "Agent host: a lightweight coordination layer around coding agents and the Rex " +
    "terminal. It lets agents spin up web UIs and message back and forth with them.",
)

const server = new Command("server").description(
  "Manage the local server that hosts pages and tracks agents",
)

server
  .command("start")
  .summary("Start the server in the background")
  .description("Start the server in the background. Does nothing if it's already running.")
  .addOption(portOption("Port to serve on"))
  .action(async ({ port }) => {
    const pid = await ensureServer(port)
    if (pid !== null) console.error(`ah: already running (pid ${pid})`)
  })

server
  .command("restart")
  .summary("Restart the server")
  .description("Stop the server and start it again, for example after editing ah.")
  .addOption(portOption("Port to serve on"))
  .action(async ({ port }) => {
    const before = await status(port)
    console.error(`ah: ${await stopServer(port)}`)
    await ensureServer(port)
    // Until the pages open before reconnect, a command that shows something
    // would see none and open another window
    if (before?.pages || before?.views)
      console.error(`ah: ${await waitForPages(port, before)}`)
  })

server
  .command("serve")
  .summary("Run the server in the foreground")
  .description(
    "Run the server in the foreground, logging to the terminal. `ah server start` runs this command in the background.",
  )
  .addOption(portOption("Port to serve on"))
  .action(async ({ port }) => {
    await serve(port)
  })

server
  .command("stop")
  .description("Stop the server")
  .addOption(portOption())
  .action(async ({ port }) => {
    console.log(`ah: ${await stopServer(port)}`)
  })

server
  .command("status")
  .summary("Show whether the server is running")
  .description(
    "Show whether the server is running, with its pid, port, uptime, and log; how many pages show files; and whether it can follow Rex: the `rex events` stream, the last `rex` call, and which `rex` it runs.",
  )
  .addOption(portOption())
  .action(async ({ port }) => {
    const s = await status(port)
    if (!s) return console.log(`not running on port ${port}`)
    const up = s.startedAt === null ? "" : `, up ${duration(Date.now() - s.startedAt)}`
    console.log(`running, pid ${s.pid}, port ${port}${up}`)
    if (s.views !== null)
      console.log(`${s.views} ${s.views === 1 ? "view" : "views"} connected`)
    if (s.rex) for (const line of rexLines(s.rex)) console.log(line)
    console.log(`log: ${defaultFiles().log}`)
  })

for (const command of [tool, windows, message, workspace, doctor, server, hook, debug])
  program.addCommand(command)

// `-h` is enough; no `help` subcommand, which isn't inherited, so at every
// level
const noHelpCommand = (c: Command) => {
  c.helpCommand(false)
  for (const sub of c.commands) noHelpCommand(sub as Command)
}
noHelpCommand(program)

// A command that fails says why, as die does, without node's stack trace
await program.parseAsync().catch((e: Error) => die(`ah: ${e.message}`))
