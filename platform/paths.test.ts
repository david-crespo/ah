import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { ahStateDir, makeStateDir, rotateLog } from "./paths.ts"

test("rotateLog moves a log past its size to .old, over the last one", () => {
  const dir = mkdtempSync(join(tmpdir(), "ah-paths-"))
  const log = join(dir, "x.log")
  try {
    rotateLog(log, 4)
    writeFileSync(log, "four")
    rotateLog(log, 4)
    expect(readFileSync(log, "utf8")).toBe("four")
    writeFileSync(`${log}.old`, "before")
    writeFileSync(log, "fives")
    rotateLog(log, 4)
    expect(existsSync(log)).toBe(false)
    expect(readFileSync(`${log}.old`, "utf8")).toBe("fives")
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test("makeStateDir makes ah's state directory private, or makes one that is", () => {
  const dir = mkdtempSync(join(tmpdir(), "ah-paths-"))
  process.env.XDG_STATE_HOME = join(dir, "state")
  const mode = (path: string) => statSync(path).mode & 0o777
  try {
    makeStateDir()
    expect(mode(ahStateDir())).toBe(0o700)
    // Not the directory it's in
    expect(mode(join(dir, "state"))).not.toBe(0o700)
    chmodSync(ahStateDir(), 0o755)
    makeStateDir()
    expect(mode(ahStateDir())).toBe(0o700)
  } finally {
    delete process.env.XDG_STATE_HOME
    rmSync(dir, { recursive: true })
  }
})
