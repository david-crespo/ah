import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"
import { fileSubject } from "../../model.ts"
import { LiveDoc } from "../../views/doc/doc.ts"
import { parseActivity, parseBatch, parseRequest } from "./events.ts"
import { threadKinds } from "./kinds.ts"
import { header, render, Thread } from "./thread.ts"

let dir: string
let docs: LiveDoc[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ah-thread-"))
  process.env.XDG_STATE_HOME = join(dir, "state")
})
afterEach(async () => {
  for (const doc of docs) doc.close()
  docs = []
  delete process.env.XDG_STATE_HOME
  await rm(dir, { recursive: true })
})

/** A stand-in for a session's inbox socket: what each connection wrote */
async function inbox(name = "inbox.sock") {
  const socket = join(dir, name)
  const posts: string[] = []
  const server = createServer((conn) => {
    let text = ""
    conn.on("data", (chunk) => (text += chunk))
    conn.on("end", () => {
      posts.push(text)
      conn.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject)
    server.listen(socket, resolve)
  })
  return { socket, posts, close: () => server.close() }
}

/** A thread on a markdown file, set up as the doc backend does */
const markdownThread = (file: Parameters<typeof Thread.open>[0], doc: LiveDoc) =>
  Thread.open(file, {
    kind: "doc",
    skill: async () => "ah-doc",
    kinds: threadKinds,
    port: 7420,
    broadcast: () => {},
    context: async () => {
      await doc.refresh()
      return doc.takeEdit()
    },
  })

async function markdownFile(text: string) {
  const path = join(dir, "notes.md")
  await writeFile(path, text)
  const doc = await LiveDoc.open(path)
  docs.push(doc)
  return { path, doc }
}

test("a request goes to the bound session, rendered, after the edits it follows", async () => {
  const session = await inbox()
  try {
    const { path, doc } = await markdownFile("hello world\n")
    const file = {
      subject: fileSubject(path),
      address: () => ({ harness: "claude" as const, socket: session.socket }),
    }
    const thread = await markdownThread(file, doc)
    await writeFile(path, "hello there\n")
    const { request, agentConnected } = await thread.request(
      parseRequest(
        { kind: "comment", text: "warmer", args: { selection: "there", prefix: "hello " } },
        threadKinds,
      ),
    )
    expect(agentConnected).toEqual(true)
    const lines = session.posts[0]
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(lines).toHaveLength(1)
    const content: string[] = lines[0].message.content.split("\n")
    expect(content[0]).toEqual(header({ kind: "doc", skill: "ah-doc" }, path, 7420))
    expect(content[1]).toEqual(
      'Edit notice: since the last request, the file on disk replaced "world" with "there" after "hello "',
    )
    expect(content.slice(2)).toEqual([
      `Request ${request.id}: a comment on the passage "there" (after "hello "):`,
      "warmer",
    ])
  } finally {
    session.close()
  }
})

test("a batch's requests go out together in one post when it's sent", async () => {
  const session = await inbox()
  try {
    const { path, doc } = await markdownFile("text\n")
    const file = {
      subject: fileSubject(path),
      address: () => ({ harness: "claude" as const, socket: session.socket }),
    }
    const thread = await markdownThread(file, doc)
    await thread.batch(parseBatch({ action: "open" }))
    const chat = (text: string) =>
      thread.request(parseRequest({ kind: "chat", text }, threadKinds))
    const first = await chat("one")
    const second = await chat("two")
    expect(first.batched).toBe(true)
    expect(session.posts).toEqual([])
    await thread.batch(parseBatch({ action: "send" }))
    expect(session.posts).toHaveLength(1)
    const content: string[] = JSON.parse(session.posts[0]).message.content.split("\n")
    expect(content.slice(1)).toEqual([
      "A batch: the user queued these 2 requests on the page and sent them together.",
      `Request ${first.request.id}: one`,
      `Request ${second.request.id}: two`,
    ])
    expect((await chat("three")).batched).toBe(false)
  } finally {
    session.close()
  }
})

test("without a session, a request is kept for later and activity still lands", async () => {
  const { path, doc } = await markdownFile("text\n")
  const file = { subject: fileSubject(path), address: () => null }
  const thread = await markdownThread(file, doc)
  const { request, agentConnected } = await thread.request(
    parseRequest({ kind: "chat", text: "hi" }, threadKinds),
  )
  expect(agentConnected).toEqual(false)
  await thread.activity(
    parseActivity({ phase: "done", requests: [request.id], text: "ok" }),
  )
  expect(thread.state().requests).toMatchObject([{ id: request.id, status: "done" }])
  // The log outlives the server
  const reopened = await markdownThread(file, doc)
  expect(reopened.state().entries.length).toEqual(2)
})

test("a request isn't posted to a session that's gone", async () => {
  // Claude's socket, named for its pid, can outlive the process, whose
  // session file is gone
  const stale = await inbox("99999999.sock")
  try {
    const { path, doc } = await markdownFile("text\n")
    const address = () => ({ harness: "claude" as const, socket: stale.socket })
    const thread = await markdownThread({ subject: fileSubject(path), address }, doc)
    const { agentConnected } = await thread.request(
      parseRequest({ kind: "chat", text: "hi" }, threadKinds),
    )
    expect(agentConnected).toBe(false)
    expect(stale.posts).toEqual([])
  } finally {
    stale.close()
  }
})

test("requests no agent took go to the next one, unless handled by then", async () => {
  const agent = await inbox()
  try {
    const { path, doc } = await markdownFile("text\n")
    let address: { harness: "claude"; socket: string } | null = null
    const sent: { agentConnected: boolean }[] = []
    const thread = await Thread.open(
      { subject: fileSubject(path), address: () => address },
      {
        kind: "doc",
        skill: async () => "ah-doc",
        kinds: threadKinds,
        port: 7420,
        broadcast: (m) => sent.push(JSON.parse(m)),
        context: async () => (await doc.refresh(), doc.takeEdit()),
      },
    )
    const chat = (text: string) => parseRequest({ kind: "chat", text }, threadKinds)
    const first = await thread.request(chat("one"))
    const second = await thread.request(chat("two"))
    expect([first.agentConnected, second.agentConnected]).toEqual([false, false])
    // Nothing changed: the pages aren't told again
    await thread.refresh()
    expect(sent.length).toEqual(2)
    // The second was caught up on with `pending` and started
    await thread.activity(parseActivity({ phase: "start", requests: [second.request.id] }))
    address = { harness: "claude", socket: agent.socket }
    await thread.refresh()
    expect(sent.at(-1)?.agentConnected).toEqual(true)
    expect(agent.posts.length).toEqual(1)
    expect(agent.posts[0]).toContain(first.request.id)
    expect(agent.posts[0]).not.toContain(second.request.id)
    // Sent once
    await thread.refresh()
    expect(agent.posts.length).toEqual(1)
  } finally {
    agent.close()
  }
})

test("a request no agent took is still held after a restart", async () => {
  const agent = await inbox()
  try {
    const { path, doc } = await markdownFile("text\n")
    let address: { harness: "claude"; socket: string } | null = null
    const file = { subject: fileSubject(path), address: () => address }
    const before = await markdownThread(file, doc)
    const held = await before.request(
      parseRequest({ kind: "chat", text: "one" }, threadKinds),
    )
    address = { harness: "claude", socket: agent.socket }
    const sent = await before.request(
      parseRequest({ kind: "chat", text: "two" }, threadKinds),
    )
    expect([held.agentConnected, sent.agentConnected]).toEqual([false, true])
    const after = await markdownThread(file, doc)
    await after.refresh()
    expect(agent.posts.length).toEqual(2)
    expect(agent.posts[1]).toContain(held.request.id)
    expect(agent.posts[1]).not.toContain(sent.request.id)
    await after.refresh()
    expect(agent.posts.length).toEqual(2)
  } finally {
    agent.close()
  }
})

test("a held request keeps the edit notice it came with", async () => {
  const agent = await inbox()
  try {
    const { path, doc } = await markdownFile("hello world\n")
    let address: { harness: "claude"; socket: string } | null = null
    const holds: boolean[] = []
    const thread = await Thread.open(
      { subject: fileSubject(path), address: () => address },
      {
        kind: "doc",
        skill: async () => "ah-doc",
        kinds: threadKinds,
        port: 7420,
        broadcast: () => {},
        context: async () => (await doc.refresh(), doc.takeEdit()),
        hold: (held) => holds.push(held),
      },
    )
    await writeFile(path, "hello there\n")
    await thread.request(parseRequest({ kind: "chat", text: "one" }, threadKinds))
    address = { harness: "claude", socket: agent.socket }
    await thread.refresh()
    expect(holds).toEqual([true, false])
    const content = JSON.parse(agent.posts[0].trim()).message.content
    expect(content).toContain('replaced "world" with "there"')
  } finally {
    agent.close()
  }
})

test("the header gives the reply command, with the port only when it isn't the default", () => {
  expect(header({ kind: "doc", skill: "ah-doc" }, "/d.md", 7420)).toEqual(
    "Doc requests for /d.md (load the /ah-doc skill before handling these, and answer on the page with ah message respond /d.md <phase> <request ids>):",
  )
  expect(header({ kind: "doc", skill: "ah-doc" }, "/d.md", 7499)).toContain(
    "ah message respond -p 7499 /d.md <phase>",
  )
})

test("the header quotes a path that isn't one shell word", () => {
  expect(header({ kind: "doc", skill: "ah-doc" }, "/my notes/it's.md", 7420)).toContain(
    "ah message respond '/my notes/it'\\''s.md' <phase>",
  )
})

test("a request of a kind the type no longer has renders as its kind and text", () => {
  const at = new Date(0).toISOString()
  const request = { type: "request", at, args: {} } as const
  expect(render({ ...request, id: "r1", kind: "gone", text: "hi" }, threadKinds)).toBe(
    "Request r1: gone: hi",
  )
  const args = { passage: "a line", text: "why" }
  expect(render({ ...request, id: "r2", kind: "gone", args }, threadKinds)).toBe(
    "Request r2: gone: a line: why",
  )
})
