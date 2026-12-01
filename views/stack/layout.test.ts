import { expect, test } from "vitest"
import type { Pr, Shared } from "./data.ts"
import type { GithubPr } from "./github.ts"
import {
  arrangeRows,
  COPY_ICON,
  formatMessage,
  isCollapsed,
  nameable,
  tipAndBranch,
} from "./layout.ts"

const gh = (state: GithubPr["state"]) => ({ state }) as GithubPr
const pr = (n: number, rest: Partial<Pr> = {}) =>
  ({ n, tip: `b${n}`, missing: false, merged: false, commits: [], ...rest }) as Pr
const commit = { change: "c" } as Pr["commits"][number]
const shared = { head: "s", commits: [commit] } as Shared

test("a PR whose tip is gone goes last once GitHub has merged or closed it", () => {
  // As data.ts orders them: missing first, then the graph, then PRs with no
  // commits of their own
  const rows = [
    pr(5, { missing: true }),
    pr(1, { missing: true }),
    pr(4, { missing: true }),
    pr(3, { commits: [commit] }),
    shared,
    pr(2),
  ]
  const github = { b1: gh("MERGED"), b4: gh("CLOSED"), b5: gh("OPEN") }
  const order = (r: Pr | Shared) => ("n" in r ? r.n : r.head)
  expect(arrangeRows(rows, github).map(order)).toEqual([5, 3, "s", 4, 2, 1])
  // Before GitHub answers, it stays where data.ts put it
  expect(arrangeRows(rows, {}).map(order)).toEqual([5, 1, 4, 3, "s", 2])
})

test("a merged PR starts collapsed, and the user's choice wins either way", () => {
  const open = pr(1)
  expect(isCollapsed(undefined, open, gh("MERGED"))).toBe(true)
  expect(isCollapsed(undefined, open, gh("OPEN"))).toBe(false)
  expect(isCollapsed(undefined, open, gh("CLOSED"))).toBe(false)
  expect(isCollapsed(undefined, open, undefined)).toBe(false)
  // Marked merged by jjack sync, before GitHub answers
  expect(isCollapsed(undefined, pr(1, { merged: true }), undefined)).toBe(true)
  expect(isCollapsed(false, open, gh("MERGED"))).toBe(false)
  expect(isCollapsed(true, open, gh("OPEN"))).toBe(true)
})

test("a PR's branch shows by its tip, underlined when it's named for an unopened PR's title", () => {
  const slug = "spr/api-better-error-messages-for-responses"
  // A change ID's PR, not opened: named for its title, and it can be named
  const fresh = pr(2, { tip: "kxqzwmvt", tipKind: "change", pr: null })
  expect(nameable(fresh)).toBe(true)
  expect(tipAndBranch(fresh, slug)).toBe(
    `<span class="mono">kxqzwmvt <span class="branch from-title" title="The branch a push opens this PR from, named for its title. The PR keeps it once it's open.">→ ${slug}</span></span>`,
  )
  // A bookmark's PR, not opened: named for the bookmark
  const bookmarked = pr(2, { tip: "range-errors", tipKind: "bookmark", pr: null })
  expect(nameable(bookmarked)).toBe(false)
  expect(tipAndBranch(bookmarked, "spr/range-errors")).toBe(
    '<span class="mono">range-errors</span>',
  )
  // An open PR keeps its branch, whatever its tip is
  const open = pr(1, { tip: "kxqzwmvt", tipKind: "change", pr: 5 })
  expect(nameable(open)).toBe(false)
  expect(tipAndBranch(open, slug)).toBe(
    `<span class="mono">kxqzwmvt <span class="branch" title="The PR's branch">→ ${slug}</span></span>`,
  )
  // Before jjack says, only the tip
  expect(tipAndBranch(fresh, undefined)).toBe('<span class="mono">kxqzwmvt</span>')
})

test("formatMessage puts backticked spans in code and adds a copy button for commands", () => {
  const merged =
    "The pull request of 'a', #5, has merged. Run `jjack sync stack.json` to abandon its changes."
  expect(formatMessage(merged)).toBe(
    `The pull request of 'a', #5, has merged. Run <span class="cmd"><code>jjack sync stack.json</code><button type="button" class="copy-cmd" data-copy="jjack sync stack.json" title="Copy command" aria-label="Copy command">${COPY_ICON}</button></span> to abandon its changes.`,
  )
  // Non-command backticks get code without a copy button; HTML in commands is escaped
  const mixed =
    "Has a `Pull Request:` line; run `jjack close stack.json --pr <tip>` or `jj describe`."
  const html = formatMessage(mixed)
  expect(html).toContain("Has a <code>Pull Request:</code> line;")
  expect(html).toContain(
    '<code>jjack close stack.json --pr &lt;tip&gt;</code><button type="button" class="copy-cmd" data-copy="jjack close stack.json --pr &lt;tip&gt;"',
  )
  expect(html).toContain(
    '<code>jj describe</code><button type="button" class="copy-cmd" data-copy="jj describe"',
  )
})
