// `ah debug`: `tabs`, which shows the workspaces the dashboard maps Rex's
// tabs to and the titles ah gives them, and `agents`. Both read the registry
// as the server last saved it, so they work with the server down.

import { styleText } from "node:util"
import { Command } from "@commander-js/extra-typings"
import type { RexState } from "../model.ts"
import { readRex } from "../platform/rex.ts"
import { readClaudeProcesses } from "../platform/session.ts"
import { emptyRegistry, loadRegistry } from "../core/registry.ts"
import { tabLabel } from "../core/tabtitle/setter.ts"
import { rootFinder } from "../core/workspace.ts"
import { isCurrent, listAgents, type AgentView } from "../core/agent_view.ts"
import { resolve } from "../views/dashboard/workspace.ts"

const tabs = new Command("tabs")
  .summary("Show Rex's tabs as ah sees them")
  .description(
    "Read Rex's state once and print it, along with how long the read took, the workspaces it maps to, and each tab's title next to the title ah computes.",
  )
  .action(async () => {
    const start = performance.now()
    const rex = await readRex()
    const totalMs = Math.round(performance.now() - start)
    const state = resolve(rex, rootFinder(), null)
    // From the registry as last saved, which can trail the server's by a
    // moment; /tabtitles has the server's own
    const registry = loadRegistry() ?? emptyRegistry()
    const titles = rex.sessions
      .flatMap((s) => s.tabs)
      .map((tab) => {
        const ah = tabLabel(
          tab.blocks.map((t) => t.id),
          registry,
        )
        return {
          id: tab.id,
          shows: tab.name,
          ah,
          same: ah === undefined || ah === tab.name,
        }
      })
    console.log(JSON.stringify({ totalMs, state, titles, rex }, null, 2))
  })

const HEADERS = ["SESSION", "HARNESS", "TAB", "LABEL", "PID", "SUMMARY"]

/** Format agents as an aligned table, sorted by tab */
export function formatAgentsTable(list: AgentView[], color = false): string {
  if (!list.length) return ""
  const rows = list
    .toSorted((a, b) => (a.tab ?? "").localeCompare(b.tab ?? ""))
    .map((s) => [
      s.session.slice(0, 8),
      s.harness,
      s.tab ?? (s.block ? "gone" : "-"),
      s.label,
      s.process ? String(s.process.pid) : "-",
      [s.busy ? "🌀" : "", s.summary ?? ""].filter(Boolean).join(" "),
    ])
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const line = (cols: string[]) =>
    cols
      .map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i])))
      .join("  ")
      .trimEnd()
  const head = color ? styleText("dim", line(HEADERS)) : line(HEADERS)
  return [head, ...rows.map(line)].join("\n")
}

const agents = new Command("agents")
  .summary("List the agents ah knows about")
  .description(
    "List agents that are in a Rex pane or still running, as reported by agent hooks and Claude.",
  )
  .option("-a, --all", "Include agents no longer in a block or running")
  .option("--json", "Print JSON")
  .action(async ({ all, json }) => {
    // Without Rex there are no tabs, only agents
    const rex: RexState | null = await readRex().catch(() => null)
    const list = listAgents(
      loadRegistry() ?? emptyRegistry(),
      readClaudeProcesses(),
      rex,
    ).filter((s) => all || isCurrent(s))
    if (json) return console.log(JSON.stringify(list, null, 2))
    const table = formatAgentsTable(list, Boolean(process.stdout.isTTY))
    if (table) console.log(table)
  })

export const debug = new Command("debug")
  .description("Inspect how ah sees Rex tabs and the agents in them")
  .addCommand(tabs)
  .addCommand(agents)
