// `ah tool`: the tools that show the user files an agent wrote, with a
// conversation back to the agent, and the workspace's trackers, which the
// dashboard shows. `ah tool doc` is a markdown or AsciiDoc file, rendered by
// ah with a helix pane (views/doc/); `ah tool page` is an HTML file, the
// agent's own page, served as is on an origin of its own (views/page/), as
// are `ah tool tracker`'s task lists (tracker.ts), `ah tool stack`'s
// stacks of PRs and `ah tool home`'s home pages. Showing, listing and closing (subjects/files/), the thread
// (subjects/thread/) and the dashboard record are the same for both.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { text } from "node:stream/consumers"
import { basename, dirname, join, relative } from "node:path"
import { Command, Option } from "@commander-js/extra-typings"
import { fileKind } from "../model.ts"
import { rootFinder } from "../core/workspace.ts"
import { callServer, die, ensureStarted, pickOne, portOption, serverUrl } from "./shared.ts"
import { pickAgentNear } from "./agents.ts"
import {
  absolute,
  newPathOrDie,
  openablePathOrDie,
  showInServer,
  showPage,
} from "./files.ts"
import { dashboard } from "./dashboard.ts"
import { tracker } from "./tracker.ts"
import { showUrl } from "../platform/window.ts"
import { focusHere } from "../platform/focus.ts"
import { openFloat } from "../platform/rex.ts"
import { currentAddress, currentAgent } from "../platform/session.ts"
import type { Status } from "../platform/server.ts"
import { tailscaleServeHints } from "../platform/tailscale.ts"
import { mergeDisk } from "../views/doc/merge.ts"
import { docFormat } from "../views/doc/doc.ts"
import { STACK_FILE } from "../views/stack/data.ts"
import { findStacks, stackJson, stackPage, type FoundStack } from "../views/stack/file.ts"
import { HOME_FILE } from "../views/home/data.ts"
import { homeJson, homePage } from "../views/home/file.ts"

/** Run a command with inherited stdio, exiting with its code if it fails */
async function runInherited(cmd: string, args: string[]) {
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" })
    child.on("error", reject)
    child.on("close", resolve)
  })
  if (code !== 0) process.exit(code ?? 1)
}

/** Write a page app's new page and the JSON file next to it, unless the
 * page is there: a stack's, or a home page's */
function ensureApp(
  tool: string,
  file: string,
  title: string | undefined,
  page: (title: string) => string,
  data: [name: string, json: (title: string) => string],
) {
  if (existsSync(file)) return
  if (!/\.html$/i.test(file)) die(`no such file: ${file}`)
  if (!title) die(`ah tool ${tool}: a new ${tool} page needs --title`)
  newPathOrDie(file)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, page(title))
  console.log(`wrote ${absolute(file)}`)
  const json = join(dirname(file), data[0])
  if (existsSync(json)) return
  writeFileSync(json, data[1](title))
  console.log(`wrote ${absolute(json)}`)
}

/** The ago in "3h ago", from a time in ms */
function ago(ms: number): string {
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  if (mins < 60) return `${mins}m ago`
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`
  return `${Math.round(mins / 1440)}d ago`
}

/** With no file, the stack page in this workspace's notes: the only one, or
 * the one the user picks from several */
async function pickStack(): Promise<string> {
  const cwd = realpathSync(process.cwd())
  const root = rootFinder()(cwd) ?? cwd
  const stacks = findStacks([...new Set([root, cwd])].map((d) => join(d, ".claude/notes")))
  const line = (s: FoundStack) =>
    `${s.title}  ${relative(root, s.page)}  (${ago(s.modified)})`
  if (!stacks.length) {
    die(
      "ah tool stack: no stack pages in .claude/notes here; start one with ah tool stack .claude/notes/<date>-<slug>-stack/index.html --title '...'",
    )
  }
  let stack = stacks[0]
  if (stacks.length > 1) {
    if (!process.stdin.isTTY) {
      const list = stacks.map((s) => `  ${line(s)}`).join("\n")
      die(
        `ah tool stack: ${stacks.length} stacks here; run in a terminal to pick one, or pass a file:\n${list}`,
      )
    }
    const picked = await pickOne(
      "Which stack?",
      stacks.map((s) => ({ name: line(s), value: s })),
    )
    if (!picked) die("ah: no stack picked, nothing shown")
    stack = picked
  } else {
    console.error(`ah: opening ${line(stack)}`)
  }
  return stack.page
}

/** Any URL, like a diff review tool's page: shown in a window or
 * tab like a file's page, but with no subject ah knows, so nothing is bound
 * and there's no thread. Whatever serves it can talk to agents itself, with
 * `ah message send`. */
const isUrl = (arg: string) => /^https?:\/\//i.test(arg) && URL.canParse(arg)

/** Print the server's Tailscale Serve HTTPS URL for `url`, and print
 * `tailscale serve` commands on stderr for any unmapped port (`port` or
 * `port + 1`): pages on each port link to the other */
async function printRemoteUrl(url: URL, port: number) {
  const host = (await callServer<Status>(serverUrl(port, "status?remote"))).tailscale?.host
  if (!host)
    die(
      "ah: the ah server has no Tailscale identity (Tailscale isn't connected, or tailscale isn't on the server's PATH); if Tailscale just connected, retry in 30 seconds",
    )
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
}

/** Show a file in its tool's page, bound to this agent */
async function openFile(
  path: string,
  place: "window" | "tab",
  port: number,
  params: Record<string, string> = {},
  remote = false,
) {
  const { url, views } = await showInServer(fileKind(path), port, path)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  if (remote) {
    url.searchParams.set("in", "tab")
    return await printRemoteUrl(url, port)
  }
  await showPage(place, url, path, views)
  console.log(url.href)
}

const BINDING =
  "Comments go to the agent session this command runs in, or run from a shell in Rex, to an agent in its tab, which it asks you to pick if there are several; the file stays bound to that agent until another opens it. A window or tab comes to the front when run from a shell, or from an agent whose Rex pane has focus with Rex the frontmost app; otherwise it opens without taking focus. A file already shown in a window keeps that window, which comes to the front under the same rule. Prints the page's URL, which keeps working across server restarts."

const doc = new Command("doc")
  .summary("A markdown or AsciiDoc file to write with the agent")
  .description(
    "A markdown or AsciiDoc file, rendered like GitHub, with a helix pane and comments and chat that go to the agent. `ah tool doc <file>` is short for `ah tool doc open <file>`, except for a file named like a command here.",
  )

doc
  .command("open", { isDefault: true })
  .summary("Open a doc's page")
  .description(
    `Open a markdown or AsciiDoc file in a page you can comment on; \`ah tool doc <file>\` does the same. .adoc and .asciidoc files are rendered as AsciiDoc, and any other file as markdown. ${BINDING}`,
  )
  // Optional so that `ah tool doc` alone, which comes here as the default,
  // shows the help rather than a missing argument
  .argument("[file]")
  .addOption(
    new Option(
      "--in <place>",
      [
        "window: a window of its own, with its own Dock tile; tab: the default browser;",
        "split (markdown only): glow in a new Rex split 35% above this terminal, focus staying put;",
        "float (markdown only): glow in a Rex float over this terminal's tab, closing when glow quits;",
        "here (markdown only): glow in this terminal",
      ].join(" "),
    )
      .choices(["window", "tab", "split", "float", "here"] as const)
      .default("window" as const),
  )
  .option("--no-editor", "The preview only, without the helix pane")
  .option("--no-chat", "Without the conversation")
  .option(
    "--diff-from [revset]",
    "Show the file's changes since a jj revision, by default the working copy's parent, @-. ⌘D on the page does the same, and B picks the revision.",
  )
  .option("--remote", "Print the Tailscale HTTPS URL without opening a window")
  .addOption(portOption())
  .action(async (file, { in: place, editor, chat, diffFrom, remote, port }) => {
    if (!file) return doc.help()
    const path = openablePathOrDie(file)
    if (fileKind(path) === "page") die(`ah tool doc: ${file} is HTML; use ah tool page`)
    const glow = place === "split" || place === "float" || place === "here"
    if (remote && glow) die(`ah tool doc --remote: cannot be used with --in ${place}`)
    if (glow && docFormat(path) === "asciidoc") {
      die(`ah tool doc --in ${place}: glow only shows markdown`)
    }
    // glow's TUI watches the file itself and keeps scroll position across reloads
    if (place === "split") {
      const block =
        process.env.REX_BLOCK ?? die("ah tool doc --in split: not running in Rex")
      return await runInherited("rex", [
        "split",
        "--block",
        block,
        "--split",
        "above",
        "--ratio",
        "35",
        "--focus=false",
        "--label",
        basename(path),
        "--",
        "glow",
        "--tui",
        path,
      ])
    }
    if (place === "float") {
      const session =
        process.env.REX_SESSION ?? die("ah tool doc --in float: not running in Rex")
      const block =
        process.env.REX_BLOCK ?? die("ah tool doc --in float: not running in Rex")
      // It covers the caller's pane, so it takes focus by the same rule as a
      // window: when the person is looking at that pane
      const { take } = await focusHere()
      return await openFloat(session, block, {
        label: basename(path),
        command: ["glow", "--tui", path],
        focus: take,
      })
    }
    if (place === "here") return await runInherited("glow", ["--tui", path])
    await openFile(
      path,
      place,
      port,
      {
        ...(!editor && { editor: "off" }),
        ...(!chat && { chat: "off" }),
        ...(diffFrom !== undefined && { "diff-from": diffFrom === true ? "" : diffFrom }),
      },
      remote,
    )
  })

doc
  .command("merge")
  .summary("Merge the file on disk into an editor's unsaved text")
  .description(
    'For editors that take the agent\'s edits by merging rather than reloading when you have unsaved edits. Reads JSON {"base", "unsaved", "disk"} on stdin: the file as the editor last read or saved it, the editor\'s text, and the file now. Merges disk into unsaved by lines, marking lines both changed with git\'s conflict markers, or with --words word by word, as the doc page\'s editor pane does. Prints JSON {"text", "conflicts"}: the merged text and how many conflicts it marked. Reads all of stdin before writing anything. Doesn\'t need the server.',
  )
  .option(
    "--words",
    "merge word by word, marking conflicts within a line with CriticMarkup",
  )
  .action(async ({ words }) => {
    const { base, unsaved, disk } = JSON.parse(await text(process.stdin))
    if (![base, unsaved, disk].every((t) => typeof t === "string"))
      throw new Error("expected base, unsaved and disk as strings")
    console.log(JSON.stringify(mergeDisk(base, unsaved, disk, words ? "words" : "lines")))
  })

const page = new Command("page")
  .summary("An HTML page the agent wrote, or any URL")
  .description(
    `Open an HTML file as it is, with comments and chat that go to the agent. ${BINDING}\n\nGiven an http(s) URL instead of a file, open it in a window named --name or a tab. Nothing is bound to it and it has no conversation. The URL can come last, so a tool can append it to \`ah tool page --name <name>\`.`,
  )
  .argument("<file>", "an HTML file, or any http(s) URL")
  .addOption(
    new Option(
      "--in <place>",
      "window: a window of its own, with its own Dock tile; tab: the default browser",
    )
      .choices(["window", "tab"] as const)
      .default("window" as const),
  )
  .option("--no-chat", "Without the conversation")
  .option(
    "--name <name>",
    "A URL's window: what the Dock calls it (default: the URL's hostname). Each name makes a copy of the window app, so keep it stable.",
  )
  .option("--remote", "Print the Tailscale HTTPS URL without opening a window")
  .addOption(portOption())
  .action(async (file, { in: place, chat, name, remote, port }) => {
    if (isUrl(file)) {
      if (remote) die("ah tool page --remote: only for local HTML files served by ah")
      const dockName = name ?? new URL(file).hostname
      await showUrl(place, file, {
        name: dockName,
        badge: dockName.charAt(0).toUpperCase(),
        color: "#475569",
      })
      return console.log(file)
    }
    if (name !== undefined)
      die("ah tool page --name: URLs only; a file's window is named after it")
    const path = openablePathOrDie(file)
    if (fileKind(path) !== "page") die(`ah tool page: ${file} isn't HTML; use ah tool doc`)
    await openFile(path, place, port, chat ? {} : { chat: "off" }, remote)
  })

const stack = new Command("stack")
  .summary("A stack of PRs: their commits and diff stats")
  .description(
    `Open a stack's page: the PRs listed in the stack.json next to it, a jjack stack file, newest first, each with its commits and diff stats from jj, redrawn when a jj operation lands. Each diff stat is a button that opens that commit's or PR's diff in skepsis, which the server hosts, and whose comments go to the agent the page is bound to. The page shows what jjack's status says a submit would do and refuse on, and a PR a push would change has a Push button: the page's ah window shows a native sheet listing what the submit would do, and the server submits the PRs up to that one, as \`jjack submit --upto\` does, only if the user clicks Push there (a page outside ah's window can't push). Land (\`jjack land\`, which syncs after) and Sync (\`jjack sync\`) buttons go through the same sheet. The server imports jjack as a library, so the buttons work without the \`jjack\` command. Pushing, landing, and syncing from the page are the user's actions, and an agent never calls their route. If the file isn't there, ah writes it, which needs --title, and a stack.json to fill in unless \`jjack init\` wrote one first. By convention a stack goes at .claude/notes/<date>-<slug>-stack/index.html. With no file, ah looks for stack pages in .claude/notes of this workspace, most recently changed first: it opens the only one, or from a terminal asks which of several, and says so on stderr. ${BINDING}`,
  )
  .argument("[file]", "The stack's index.html; omit it to open one found in this workspace")
  .option("--title <title>", "A new stack's title")
  .option("--remote", "Print the Tailscale HTTPS URL without opening a window")
  .addOption(portOption())
  .action(async (file, { title, remote, port }) => {
    if (!file) {
      if (title)
        die("ah tool stack: a new stack needs a path: ah tool stack <file> --title")
      file = await pickStack()
    } else {
      ensureApp("stack", file, title, stackPage, [STACK_FILE, stackJson])
    }
    await openFile(openablePathOrDie(file), "window", port, {}, remote)
  })

const home = new Command("home")
  .summary("A home page for an agent that coordinates others across projects")
  .description(
    `Open a home page: what an agent that runs other agents across projects (a concierge) keeps for its user, in four tabs. In progress is the live agents, each joined to a project; Waiting on you, Finished and All projects come from the home.json next to the page and the workstreams.md it points to. In home.json: \`title\` is the page's; \`workstreams\` is the path to the prose file of projects, relative to home.json (default ../workstreams.md), whose \`## Group\` headings and \`**Name.**\` paragraphs are the projects; \`projects\` lists each project by its name there, with the \`repos\` (absolute paths) an agent's cwd puts it in, its \`prs\` ("owner/repo#n"), its \`workers\` ({agent or session, asked}) for agents started for it, and optionally its \`stack\`, the path to its stack page's index.html, which a Stack button by the project's name opens; \`waiting\` is what waits on the user ({id, project, text, written as an ISO time, and optionally note, link or file, links of {label, and href or file}, and until, an ISO time it's postponed to, before which it's in a closed Postponed section and doesn't make its project need the user}), where a file is a markdown file or an HTML page the page opens in a window; paths are absolute or relative to home.json, and the page opens only files home.json lists; \`finished\` is what's done ({project, text, at}). A project's status and the agents are computed, so they aren't written. The page redraws when home.json or workstreams.md changes, and asks for the agents every 5 seconds while it's in view. If the file isn't there, ah writes it and a home.json to fill in, which needs --title. ${BINDING}`,
  )
  .argument("<file>")
  .option("--title <title>", "A new home page's title")
  .option("--remote", "Print the Tailscale HTTPS URL without opening a window")
  .addOption(portOption())
  .action(async (file, { title, remote, port }) => {
    ensureApp("home", file, title, homePage, [HOME_FILE, homeJson])
    await openFile(openablePathOrDie(file), "window", port, {}, remote)
  })

const diff = new Command("diff")
  .summary("A jj diff review in skepsis")
  .description(
    "Open a jj diff in skepsis, hosted in ah's server, with Send comments going to this agent session (or an agent in this Rex tab). Defaults to the fork point from trunk to @. Pass --remote to print a Tailscale HTTPS URL without opening a window.",
  )
  .option("-r, --rev <revset>", "Revision or revset to diff")
  .option("-f, --from <rev>", "Start revision for a range diff")
  .option("-t, --to <rev>", "End revision for a range diff")
  .option("--interdiff", "Show jj interdiff between --from and --to")
  .addOption(
    new Option(
      "--in <place>",
      "window: a window of its own, with its own Dock tile; tab: the default browser",
    )
      .choices(["window", "tab"] as const)
      .default("window" as const),
  )
  .option("--remote", "Print the Tailscale HTTPS URL without opening a window")
  .addOption(portOption())
  .action(async ({ rev, from, to, interdiff, in: place, remote, port }) => {
    const cwd = rootFinder()(realpathSync(process.cwd())) ?? realpathSync(process.cwd())
    const address = currentAddress()
    await ensureStarted(port)
    const agentId = address ? null : await pickAgentNear(port)
    const { url: path } = await callServer<{ url: string }>(
      serverUrl(port, "view/skepsis/open"),
      {
        body: {
          cwd,
          diff: { rev, from, to, interdiff },
          address,
          ...(address ? { agent: currentAgent(address) } : { agentId }),
        },
      },
    )
    const url = new URL(path, serverUrl(port, ""))
    if (remote) return await printRemoteUrl(url, port)
    await showUrl(place, url.href, { name: "skepsis", badge: "S", color: "#475569" }, true)
    console.log(url.href)
  })

export const tool = new Command("tool")
  .summary(
    "Open one of ah's tools: a doc, a page, a diff, a tracker, a stack, a home page, or the dashboard",
  )
  .description(
    "ah's tools, each a page whose comments and buttons talk back to agent sessions",
  )
  .action(function () {
    this.help()
  })
for (const command of [doc, page, diff, tracker, stack, home, dashboard])
  tool.addCommand(command)
