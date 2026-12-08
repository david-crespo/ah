import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { servable, servableFile } from "./servable.ts"

const home = "/Users/x"

test.each([
  ["/Users/x/repos/ah/README.md", true],
  ["/Users/x/repos/ah/.claude/notes/a.md", true],
  ["/Users/x/notes.md", true],
  ["/Users/x/repos/site/assets/app.js", true],
  ["/private/tmp/claude-501/page.html", true],
  ["/private/var/folders/ab/T/ah-1/report.html", true],
  ["/Users/xavier/report.html", true],
  ["/Users/x/.ssh/id_ed25519", false],
  ["/Users/x/.ssh/config", false],
  ["/Users/x/.config/gh/hosts.yml", false],
  ["/Users/x/.local/state/ah/url-key", false],
  ["/Users/x/.zsh_history", false],
  ["/Users/x/.npmrc", false],
  ["/Users/x/.claude/plans/a.md", false],
  ["/Users/x/Library/Application Support/Firefox/cookies.sqlite", false],
  ["/Users/x/repos/ah/.ssh/notes.md", false],
  ["/Volumes/backup/.gnupg/pubring.kbx", false],
  ["/private/tmp/.aws/credentials", false],
  ["/Users/x/repos/ah/.env", false],
  ["/Users/x/repos/ah/.env.local", false],
  ["/Users/x/repos/ah/.netrc", false],
  ["/Users/x/repos/ah/.npmrc", false],
  ["/Users/x/repos/ah/id_rsa", false],
  ["/Users/x/repos/ah/keys/id_dsa", false],
  ["/Users/x/repos/ah/keys/id_ecdsa", false],
  ["/private/tmp/id_ed25519", false],
  ["/Users/x/repos/ah/cert.pem", false],
  ["/Users/x/repos/ah/server.key", false],
  ["/Users/x/repos/ah/client.p12", false],
  ["/Users/x/repos/ah/.SSH/notes.md", false],
  ["/Users/x/repos/ah/ID_RSA", false],
])("%s: %s", (path, expected) => {
  expect(servable(path, home)).toEqual(expected)
})

test("a file to serve is a file, and ah may serve its real path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ah-servable-"))
  try {
    await mkdir(join(dir, "keys"))
    await writeFile(join(dir, "page.html"), "")
    await writeFile(join(dir, "keys", "id_ed25519"), "secret")
    await symlink("page.html", join(dir, "link.html"))
    await symlink("keys/id_ed25519", join(dir, "notes.md"))
    expect(await servableFile(join(dir, "page.html"))).toMatch(/\/page\.html$/)
    expect(await servableFile(join(dir, "link.html"))).toMatch(/\/page\.html$/)
    for (const path of ["notes.md", "keys", "missing.html", "keys/id_ed25519"])
      expect(await servableFile(join(dir, path)), path).toEqual(null)
  } finally {
    await rm(dir, { recursive: true })
  }
})
