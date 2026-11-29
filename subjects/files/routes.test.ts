import { expect, test } from "vitest"
import { resolveBinding } from "./routes.ts"
import { MemoryDirectory } from "./testing.ts"

test("resolveBinding finds the agent and notes where it can be reached", () => {
  const directory = new MemoryDirectory()
  const address = { harness: "claude" as const, socket: "/s/1.sock" }
  const agent = {
    harness: "claude" as const,
    session: "s1",
    block: "block:1",
    process: null,
  }
  expect(resolveBinding(directory, { address, agent })).toEqual("block:1")
  expect(directory.addresses.get("block:1")).toEqual(address)
  // An agent picked from a shell's tab, by id
  expect(resolveBinding(directory, { address: null, agentId: "block:2" })).toEqual(
    "block:2",
  )
  expect(directory.addresses.has("block:2")).toEqual(false)
  expect(resolveBinding(directory, { address })).toEqual(null)
})
