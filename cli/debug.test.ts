import { expect, test } from "vitest"
import type { AgentView } from "../core/agent_view.ts"
import { formatAgentsTable } from "./debug.ts"

const agent = (overrides: Partial<AgentView>): AgentView => ({
  id: "claude:1",
  harness: "claude",
  session: "adfc1b48-0000",
  label: "ah",
  cwd: "/repo/ah",
  busy: false,
  summary: null,
  shown: true,
  ended: false,
  block: "b1",
  tab: "window:1",
  process: null,
  ...overrides,
})

test("formatAgentsTable aligns columns with headers and sorts by tab", () => {
  expect(formatAgentsTable([])).toBe("")
  const out = formatAgentsTable([
    agent({
      harness: "opencode",
      session: "ses_ddbf1234",
      label: "ah",
      tab: "window:2",
      busy: true,
      summary: "Copyable commands",
    }),
    agent({
      harness: "claude",
      session: "adfc1b489999",
      label: "dotfiles",
      tab: "window:1",
      process: { pid: 84594, status: "running", socket: null },
      summary: "Document workflow",
    }),
    agent({
      harness: "claude",
      session: "111122223333",
      label: "sk",
      tab: null,
      block: "b9",
    }),
  ])
  expect(out).toBe(
    [
      "SESSION   HARNESS   TAB       LABEL     PID    SUMMARY",
      "11112222  claude    gone      sk        -",
      "adfc1b48  claude    window:1  dotfiles  84594  Document workflow",
      "ses_ddbf  opencode  window:2  ah        -      🌀 Copyable commands",
    ].join("\n"),
  )
})
