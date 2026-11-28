// OpenCode TUI plugin for ah: reports which session this TUI is showing and
// which Rex block it runs in, so ah can bind sessions to their panes without
// guessing by cwd and prefer visibly open sessions over background ones.
//
// Install by linking this directory into ~/.config/opencode/plugins/ah.

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createRoot } from "solid-js"

const stateHome = () => process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
const stateFile = (pid: number) => join(stateHome(), "ah", "opencode-tuis", `${pid}.json`)
const endpoint = () => `http://127.0.0.1:${process.env.AH_PORT || 7420}/core/opencode-tui`

function writeState(file: string, data: object) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data))
    renameSync(tmp, file)
  } catch {
    // never interfere with the TUI
  }
}

function notify(payload: object): Promise<void> {
  return fetch(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(1000),
  })
    .then(() => {})
    .catch(() => {})
}

export default Plugin.define({
  id: "ah.tui",
  setup(context) {
    const pid = process.pid
    const block = process.env.REX_BLOCK || null
    const file = stateFile(pid)

    let lastFile = ""
    let lastPosted = ""

    const dispose = createRoot((stop) => {
      createEffect(() => {
        const route = context.ui.router.current()
        const session = route?.type === "session" ? route.sessionID : null
        const info = session ? context.data.session.get(session) : undefined
        const cwd =
          info?.location?.directory ?? context.location?.directory ?? process.cwd()
        const title = info?.title ?? null

        const fileKey = JSON.stringify([session, cwd])
        if (fileKey !== lastFile) {
          lastFile = fileKey
          writeState(file, { pid, block, session, cwd })
        }

        const postKey = JSON.stringify([session, cwd, title])
        if (postKey !== lastPosted) {
          lastPosted = postKey
          void notify({ pid, block, session, cwd, title })
        }
      })
      return stop
    })

    return async () => {
      dispose()
      try {
        rmSync(file, { force: true })
      } catch {
        // already gone
      }
      await notify({ pid, block, session: null, cwd: null, title: null, closed: true })
    }
  },
})
