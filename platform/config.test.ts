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

test("with no file, the desk is on only on a Mac, and tab titles are on", () => {
  expect(readConfig(file)).toEqual({ desk: process.platform === "darwin", titles: true })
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
  expect(readConfig(file)).toEqual({ desk: process.platform === "darwin", titles: false })
})

test.each([
  ["not JSON", "{desk: false}", "isn't valid JSON"],
  ["not an object", "[]", "should be a JSON object"],
  ["null", "null", "should be a JSON object"],
  ["a wrong type", '{"desk": "no"}', "desk should be a boolean"],
  ["a wrong type for titles", '{"titles": 0}', "titles should be a boolean"],
  ["an unknown key", '{"desks": false}', 'unknown key "desks"'],
])("a file that's %s is an error that says where and why", (_, text, problem) => {
  write(text)
  expect(() => readConfig(file)).toThrow(file)
  expect(() => readConfig(file)).toThrow(problem)
})

test("a file that can't be read is an error", () => {
  // A directory where the file should be
  expect(() => readConfig(dir)).toThrow(dir)
})
