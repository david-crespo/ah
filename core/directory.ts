// The agent directory: where each agent can be reached now, which agents are
// live, and where requests for them go. Files' requests find their agents
// here (subjects/files/files.ts): which agent each file is bound to, kept in
// the registry, and where that agent can be reached now, which `open` and
// Claude's hooks say. And which files hold requests no agent took, to send
// when one turns up. A plain message from a tool in a Rex pane (`ah message
// send`): the user's editor or a diff review, goes to the agent in its tab
// (targetNear), or is refused when there's none, since the next agent to
// start there may be for something else.
//
// The core (core.ts) owns the registry and tells the directory about each
// event and RexState.

import { dirname } from "node:path"
import {
  addressAlive,
  claudeSocket,
  opencodePluginInstalled,
  type OpencodeTui,
  readOpencodeTuis,
} from "../platform/session.ts"
import {
  type Address,
  type AgentId,
  type AgentRef,
  type BlockId,
  fileSubject,
  type Harness,
  type RexState,
  type Route,
  type Subject,
} from "../model.ts"
import type { AgentDirectory } from "../subjects/files/files.ts"
import { agentId, blockOf, type Registry } from "./registry.ts"
import { rootFinder } from "./workspace.ts"

/** An agent that sent a message through ah, with what the registry has on
 * it, which is nothing for one no hook has reported */
export interface Sender {
  harness: Harness
  id?: AgentId
  label?: string
}

/** Ahead of every plain message ah relays (`ah message send`, a diff
 * review's Send): who it's from, an agent or else the user */
export const relayed = (from: Sender | null) =>
  from
    ? `From the ${from.harness} agent${from.label ? ` in ${from.label}` : ""}, through ah: the user didn't type it.${from.id ? ` If it needs an answer, send one with \`ah message send --agent ${from.id}\`.` : ""}`
    : "From the user, through ah: treat it as typed here and answer in the terminal, not with SendMessage."

const liveTabs = (rex: RexState | null): Set<string> | null =>
  rex?.sessions.length
    ? new Set(rex.sessions.flatMap((s) => s.tabs.map((t) => t.id)))
    : null

interface Source {
  registry: Registry
  rex: () => RexState | null
  /** Called after a change to the registry, to save it */
  save: () => void
  /** Live opencode TUIs from the TUI plugin, or null when the plugin isn't
   * active (fall back to treating any session on the service as live) */
  opencodeTuis?: () => OpencodeTui[] | null
}

/** Live opencode TUIs when the plugin is installed or reporting, else null */
export function activeOpencodeTuis(): OpencodeTui[] | null {
  const tuis = readOpencodeTuis()
  return tuis.length > 0 || opencodePluginInstalled() ? tuis : null
}

export class Directory implements AgentDirectory {
  #source: Source
  /** By agent id: where it can be reached, from the last `open` or hook
   * that said */
  #addresses = new Map<string, Address>()
  /** Each block's tab, kept after the block closes for as long as the
   * tab is open, so a closed pane's comments find the rest of its tab */
  #tabs = new Map<string, string>()

  constructor(source: Source) {
    this.#source = source
  }

  get #registry(): Registry {
    return this.#source.registry
  }

  onRex(rex: RexState) {
    const tabs = liveTabs(rex)
    for (const tab of rex.sessions.flatMap((s) => s.tabs))
      for (const t of tab.blocks) this.#tabs.set(t.id, tab.id)
    if (tabs) for (const [t, tab] of this.#tabs) if (!tabs.has(tab)) this.#tabs.delete(t)
  }

  /** A hook event from `agent`, run by `harness`. `address` is where the
   * hook said it can be reached; without one, the address of another
   * harness in its pane is no use. */
  heard(agent: AgentId, harness: Harness, address: Address | null) {
    if (address) this.#addresses.set(agent, address)
    else if (this.#addresses.get(agent)?.harness !== harness) this.#addresses.delete(agent)
  }

  agentId(ref: AgentRef): AgentId | null {
    return agentId(this.#registry, ref)
  }

  bind(agent: AgentId, address: Address | null) {
    if (address) this.#addresses.set(agent, address)
  }

  bindSubject({ path }: Subject, agent: AgentId) {
    if (this.#registry.bindings.get(path) === agent) return
    this.#registry.bindings.set(path, agent)
    this.#source.save()
  }

  binding({ path }: Subject): AgentId | null {
    return this.#registry.bindings.get(path) ?? null
  }

  route(subject: Subject): Route | null {
    const agent = this.binding(subject)
    const own = agent && this.address(agent)
    if (own && this.#active(own)) return { address: own, via: "agent" }
    const standIn = agent && this.standIn(agent)
    if (standIn) return { address: standIn, via: "tab" }
    const workspace = this.#liveInWorkspace(dirname(subject.path))
    if (workspace) return { address: workspace, via: "workspace" }
    return own ? { address: own, via: "agent" } : null
  }

  /** The live agent working in `dir`'s workspace that last did something,
   * for a file or message whose own agent and its tab are gone: a tracker
   * whose session closed, a draft from one, or a diff review opened from one */
  #liveInWorkspace(dir: string): Address | null {
    const rootOf = rootFinder()
    const root = rootOf(dir)
    if (!root) return null
    const best = this.#latest(
      [...this.#registry.agents]
        .filter(([id, a]) => a.cwd && rootOf(a.cwd) === root && this.#live(id))
        .map(([id]) => id),
    )
    return best ? this.address(best) : null
  }

  /** Where to post to `agent` now: its own address while that's alive, else
   * its stand-in's, else that of the live agent in `dir`'s workspace */
  reach(agent: AgentId, dir: string | null = null): Address | null {
    const own = this.address(agent)
    if (this.#active(own)) return own
    return this.standIn(agent) ?? (dir ? this.#liveInWorkspace(dir) : null) ?? own
  }

  hold({ path }: Subject, held: boolean) {
    if (this.#registry.held.has(path) === held) return
    if (held) this.#registry.held.add(path)
    else this.#registry.held.delete(path)
    this.#source.save()
  }

  /** The subjects whose threads hold requests, to send when agents come and go */
  get held(): Subject[] {
    return [...this.#registry.held].map(fileSubject)
  }

  /** Codex and opencode are reached by their session, so an agent's is
   * always the one it's in now, even after Codex's /new. Claude is reached
   * by its process's inbox socket, which lasts through /clear; a new process
   * in the pane reports its own from its hooks. Until it has, or after the
   * server restarts, the socket comes from Claude's record of the session.
   * null once its session ended. */
  address(agent: string): Address | null {
    const known = this.#addresses.get(agent) ?? null
    const record = this.#registry.agents.get(agent)
    if (!record) return known
    if (record.ended) return null
    switch (record.harness) {
      case "claude": {
        const own = known?.harness === "claude" ? known : null
        if (addressAlive(own)) return own
        const socket = claudeSocket(record.session)
        return socket ? { harness: "claude", socket } : own
      }
      case "codex":
        // The pid is for telling whether it's alive; a new session's isn't
        // known, so it's taken to be until a post fails
        return known?.harness === "codex" && known.thread === record.session
          ? known
          : { harness: "codex", thread: record.session, pid: null }
      case "opencode":
        return { harness: "opencode", id: record.session }
      case "pi":
        return null
    }
  }

  /** The live agent in `agent`'s tab that last did something, other than
   * it */
  standIn(agent: string): Address | null {
    // In Rex an agent's id is its pane's, which may have closed
    const record = this.#registry.agents.get(agent)
    const standIn = this.#latest(
      this.#liveInTab((record && blockOf(record)) ?? agent, agent),
    )
    return standIn ? this.address(standIn) : null
  }

  /** The live agents in `block`'s tab, in its layout order, for a file
   * opened from a shell there to pick from. That includes the agent in
   * `block` itself, for a tool the agent started there. */
  agentsNear(block: BlockId): AgentId[] {
    return this.#liveInTab(block, null)
  }

  /** Where a shell's messages and files go without an agent named: its
   * pick, while that's live in its tab; else the agent in its own pane, for
   * a tool that agent started; else the tab's only agent */
  targetNear(block: BlockId, near = this.agentsNear(block)): AgentId | null {
    const picked = this.#registry.picks.get(block)
    if (picked && near.includes(picked)) return picked
    if (near.includes(block)) return block
    return near.length === 1 ? near[0] : null
  }

  pick(block: BlockId, agent: AgentId) {
    if (this.#registry.picks.get(block) === agent) return
    this.#registry.picks.set(block, agent)
    this.#source.save()
  }

  /** The live agents in `block`'s tab other than `except`, in its layout
   * order */
  #liveInTab(block: BlockId, except: AgentId | null): AgentId[] {
    const tabId = this.#tabs.get(block)
    const tab = this.#source
      .rex()
      ?.sessions.flatMap((s) => s.tabs)
      .find((t) => t.id === tabId)
    if (!tab) return []
    return tab.blocks.map((b) => b.id).filter((id) => id !== except && this.#live(id))
  }

  /** Whether `address` is live and, for opencode when the TUI plugin is
   * active, visibly open in a TUI. Background opencode sessions still pass
   * `addressAlive`, so `route` falls back to a bound one when no visible
   * agent is in the tab or workspace. */
  #active(address: Address | null): boolean {
    if (!addressAlive(address)) return false
    if (address?.harness !== "opencode") return true
    const tuis = (this.#source.opencodeTuis ?? activeOpencodeTuis)()
    return tuis === null || tuis.some((t) => t.session === address.id)
  }

  /** Whether the agent still shows in its pane, and can be reached */
  #live(id: AgentId): boolean {
    return !!this.#registry.agents.get(id)?.shown && this.#active(this.address(id))
  }

  /** Of agents with records, the one that last did something */
  #latest(ids: AgentId[]): AgentId | null {
    const updated = (id: AgentId) => this.#registry.agents.get(id)!.updatedAt
    return ids.reduce<AgentId | null>(
      (best, id) => (best && updated(best) >= updated(id) ? best : id),
      null,
    )
  }
}
