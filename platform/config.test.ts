import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, expect, test } from "vitest"
import { configPath, readConfig } from "./config.ts"

const dir = mkdtempSync(join(tmpdir(), "ah-config-"))
const file = join(dir, "config.json")
const write = (text: string) => writeFileSync(file, text)
const saved = process.env.XDG_CONFIG_HOME

afterEach(() => {
  rmSync(file, { force: true })
  if (saved === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = saved
})

afterAll(() => rmSync(dir, { recursive: true }))

test("the file is under XDG_CONFIG_HOME", () => {
  process.env.XDG_CONFIG_HOME = dir
  expect(configPath()).toBe(join(dir, "ah", "config.json"))
})

const defaults = {
  desk: process.platform === "darwin",
  titles: true,
  owner: null,
  hosts: [],
}

test("with no file, the desk is on only on a Mac, tab titles are on, and there's no owner or host", () => {
  expect(readConfig(file)).toEqual(defaults)
})

test("the file sets the desk", () => {
  write(JSON.stringify({ desk: false }))
  expect(readConfig(file).desk).toBe(false)
  write(JSON.stringify({ desk: true }))
  expect(readConfig(file).desk).toBe(true)
  write("{}")
  expect(readConfig(file).desk).toBe(process.platform === "darwin")
})

test("the file turns off tab titles", () => {
  write(JSON.stringify({ titles: false }))
  expect(readConfig(file)).toEqual({ ...defaults, titles: false })
})

test("the file sets the owner", () => {
  write(JSON.stringify({ owner: "alice@example.com" }))
  expect(readConfig(file)).toEqual({ ...defaults, owner: "alice@example.com" })
})

test("the file lists hosts to follow", () => {
  const hosts = [
    "https://vm.example.ts.net:7420",
    "https://other.example.ts.net:8000",
    // With its pages on the last port
    "https://top.example.ts.net:65534",
  ]
  write(JSON.stringify({ hosts }))
  expect(readConfig(file)).toEqual({ ...defaults, hosts })
})

const origin = "should be an https origin with a port"

test.each([
  ["not JSON", "{desk: false}", "isn't valid JSON"],
  ["not an object", "[]", "should be a JSON object"],
  ["null", "null", "should be a JSON object"],
  ["a wrong type", '{"desk": "no"}', "desk should be a boolean"],
  ["a wrong type for titles", '{"titles": 0}', "titles should be a boolean"],
  ["a wrong type for owner", '{"owner": null}', "owner should be a string"],
  ["an empty owner", '{"owner": ""}', "owner can't be empty"],
  ["an unknown key", '{"desks": false}', 'unknown key "desks"'],
  [
    "hosts as a string",
    '{"hosts": "https://a.ts.net:7420"}',
    "hosts should be an array of strings",
  ],
  [
    "a host that isn't a string",
    '{"hosts": [7420]}',
    "hosts should be an array of strings",
  ],
  ["a host that isn't a URL", '{"hosts": ["a.ts.net:7420"]}', origin],
  ["an empty host", '{"hosts": [""]}', origin],
  ["a host over http", '{"hosts": ["http://a.ts.net:7420"]}', origin],
  ["a host with no port", '{"hosts": ["https://a.ts.net"]}', origin],
  ["a host with a path", '{"hosts": ["https://a.ts.net:7420/view/"]}', origin],
  ["a host with a trailing slash", '{"hosts": ["https://a.ts.net:7420/"]}', origin],
  ["a host with a query", '{"hosts": ["https://a.ts.net:7420?x"]}', origin],
  ["a host with a hash", '{"hosts": ["https://a.ts.net:7420#x"]}', origin],
  ["a host with credentials", '{"hosts": ["https://u:p@a.ts.net:7420"]}', origin],
  ["a host on port 0", '{"hosts": ["https://a.ts.net:0"]}', origin],
  [
    "a host on 443, which its origin leaves out",
    '{"hosts": ["https://a.ts.net:443"]}',
    origin,
  ],
  ["a host with its pages on 443", '{"hosts": ["https://a.ts.net:442"]}', origin],
  ["a host with its pages past 65535", '{"hosts": ["https://a.ts.net:65535"]}', origin],
  [
    "a host twice",
    '{"hosts": ["https://a.ts.net:7420", "https://b.ts.net:7420", "https://a.ts.net:7420"]}',
    'hosts has "https://a.ts.net:7420" twice',
  ],
])("a file that's %s is an error that says where and why", (_, text, problem) => {
  write(text)
  expect(() => readConfig(file)).toThrow(file)
  expect(() => readConfig(file)).toThrow(problem)
})

test("a file that can't be read is an error", () => {
  // A directory where the file should be
  expect(() => readConfig(dir)).toThrow(dir)
})
