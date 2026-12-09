// ah's views in windows of their own (platform/window.ts): the port each
// view's pages are on, and the color of a window's Dock tile, for the pages
// the CLI shows here and those a host shows (follow.ts).

import type { WindowOptions } from "../platform/window.ts"

/** Each view's port, the pages port for HTML pages and the API port for the
 * others, and its Dock tile's color */
export const VIEWS = {
  doc: { port: "api", color: "#0d9488" },
  page: { port: "pages", color: "#d97706" },
  skepsis: { port: "api", color: "#475569" },
} as const

export type ViewKind = keyof typeof VIEWS

/** The text on the tile of a window called `name`: the name's first code
 * point, upper-cased, so an emoji isn't cut in half */
export const badge = (name: string) => [...name][0]?.toUpperCase() ?? ""

/** A window of a `kind` view called `name` */
export const viewWindow = (kind: ViewKind, name: string): WindowOptions => ({
  name,
  badge: badge(name),
  color: VIEWS[kind].color,
})
