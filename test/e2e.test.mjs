import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes, webcrypto } from "node:crypto"
import { once } from "node:events"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, before, beforeEach, test } from "node:test"
import fc from "fast-check"
import { getPlatformProxy } from "wrangler"

const root = resolve(import.meta.dirname, "..")
const cliPath = join(root, "cli/target/debug/keep")
const wranglerPath = join(root, "node_modules/.bin/wrangler")

let work
let origin
let server
let serverLog = ""

let browserClient = 0

beforeEach(() => { browserClient += 1 })

function browserRequest(url, options = {}) {
  const headers = new Headers(options.headers)
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", `192.0.2.${browserClient}`)
  return fetch(url, { ...options, headers })
}

function keep(args, input) {
  const result = spawnSync(cliPath, args, {
    cwd: work,
    input,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
    env: { ...process.env, HOME: work, XDG_CONFIG_HOME: join(work, ".config"), KEEP_URL: origin },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function upload(args, input) {
  const result = keep(args, input)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function decryptLikeBrowser(sealed, key) {
  assert.equal(sealed.subarray(0, 8).toString(), "keep-v2\n")
  const parts = []
  let offset = 15
  for (let index = 0; ; index++) {
    const end = Math.min(offset + 1048576 + 16, sealed.length)
    const iv = Buffer.alloc(12)
    sealed.copy(iv, 0, 8, 15)
    iv.writeUInt32BE(index, 7)
    iv[11] = end === sealed.length ? 1 : 0
    parts.push(Buffer.from(await webcrypto.subtle.decrypt({ name: "AES-GCM", iv }, key, sealed.subarray(offset, end))))
    if (end === sealed.length) {
      return Buffer.concat(parts)
    }
    offset = end
  }
}

function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolvePort(port))
    })
  })
}

async function waitForServer() {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      const response = await browserRequest(`${origin}/health`)
      if (response.ok) {
        return
      }
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error(`wrangler dev did not start:\n${serverLog}`)
}

before(async () => {
  work = mkdtempSync(join(tmpdir(), "keep-e2e-"))
  const build = spawnSync("cargo", ["build", "--locked", "--manifest-path", join(root, "cli/Cargo.toml")], {
    encoding: "utf8",
  })
  assert.equal(build.status, 0, build.stderr)

  const state = join(work, "state")
  const { env, dispose } = await getPlatformProxy({
    configPath: join(root, "wrangler.toml"),
    persist: { path: join(state, "v3") },
    remoteBindings: false,
  })
  try {
    await env.FILES.put("old-file", "archived file\n", {
      customMetadata: {
        filename: "archive.txt",
        createdAt: "2026-01-25T10:00:00.000Z",
        deleteToken: "old-file-delete-token",
      },
    })
    await env.FILES.put("expired-once", "never downloaded\n", {
      customMetadata: {
        filename: "unused-token.txt",
        expiresAt: "2026-01-25T10:00:00.000Z",
        once: "true",
        deleteToken: "expired-once-delete-token",
      },
    })
    await env.FILES.put("expired-file", "temporary token\n", {
      customMetadata: {
        filename: "token.env",
        expiresAt: "2026-01-25T10:00:00.000Z",
        deleteToken: "expired-file-delete-token",
      },
    })
  } finally {
    await dispose()
  }
  const port = await freePort()
  origin = `http://127.0.0.1:${port}`
  const devArgs = [
    "dev",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--local-upstream",
    `127.0.0.1:${port}`,
    "--persist-to",
    state,
    "--show-interactive-dev-session=false",
    "--test-scheduled",
  ]
  server = spawn(wranglerPath, devArgs, { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } })
  server.stdout.on("data", (chunk) => (serverLog += chunk))
  server.stderr.on("data", (chunk) => (serverLog += chunk))
  await waitForServer()
})

after(() => {
  server?.kill()
  rmSync(work, { recursive: true, force: true })
})

test("waits for the server before retrying a throttled download", async () => {
  for (const format of ["seconds", "date", "invalid"]) {
    const requests = []
    let retryAt
    const fixture = createHttpServer((request, response) => {
      if (request.method === "HEAD") {
        response.end()
        return
      }
      requests.push(Date.now())
      if (requests.length === 1) {
        retryAt = Math.floor(Date.now() / 1000) * 1000 + 2000
        let value = new Date(retryAt).toUTCString()
        if (format === "seconds") {
          value = "1"
          retryAt = Date.now() + 1000
        } else if (format === "invalid") {
          value = "later"
          retryAt = Date.now() + 500
        }
        response.writeHead(429, { "retry-after": value }).end("Please wait\n")
      } else {
        response.end("download ready\n")
      }
    })
    fixture.listen(0, "127.0.0.1")
    await once(fixture, "listening")
    try {
      const url = `http://127.0.0.1:${fixture.address().port}/retry`
      const child = spawn(cliPath, ["get", url, "-o", "-"], { cwd: work, timeout: 20_000 })
      let output = ""
      let errors = ""
      child.stdout.on("data", (data) => (output += data))
      child.stderr.on("data", (data) => (errors += data))
      const [status] = await once(child, "close")
      assert.equal(status, 0, errors)
      assert.equal(output, "download ready\n")
      assert.equal(requests.length, 2)
      assert.ok(requests[1] >= retryAt - 50, `${format}: retried before the server allowed it`)
    } finally {
      fixture.closeAllConnections()
      await new Promise((resolveClose) => fixture.close(resolveClose))
    }
  }
})

test("uploads a file and downloads the same bytes under its name", async () => {
  const filename = "Dirk's résumé (final) #1.txt"
  writeFileSync(join(work, filename), "quarterly numbers\n")
  const link = upload([filename])
  assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-z]{8}$/)

  const headers = await browserRequest(`${link}/raw`, { method: "HEAD" })
  assert.equal(headers.status, 200)
  assert.equal(headers.headers.get("content-length"), String(Buffer.byteLength("quarterly numbers\n")))
  assert.equal((await headers.arrayBuffer()).byteLength, 0)

  const downloads = join(work, "downloads")
  mkdirSync(downloads)
  const saved = keep(["get", link, "-o", downloads])
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(saved.stdout.trim(), join(downloads, filename))
  assert.equal(readFileSync(join(downloads, filename), "utf8"), "quarterly numbers\n")
})

test("preserves destinations created during a download and keeps the completed file", async () => {
  for (const mode of ["file", "directory", "symlink"]) {
    if (mode === "symlink" && process.platform === "win32") continue
    const filename = `race-${mode}.txt`
    const destination = join(work, filename)
    const original = "created by another application\n"
    const payload = "downloaded bytes\n"
    const linked = join(work, "symlink-target.txt")
    const fixture = createHttpServer((request, response) => {
      response.writeHead(200, {
        "content-length": Buffer.byteLength(payload),
        "content-disposition": `attachment; filename*=UTF-8''${filename}`,
      })
      if (request.method === "HEAD") return response.end()
      if (mode === "directory") mkdirSync(destination)
      else if (mode === "symlink") {
        writeFileSync(linked, original)
        symlinkSync(linked, destination)
      } else writeFileSync(destination, original)
      response.end(payload)
    })
    fixture.listen(0, "127.0.0.1")
    await once(fixture, "listening")
    try {
      const url = `http://127.0.0.1:${fixture.address().port}/download`
      const child = spawn(cliPath, ["get", url, "-o", destination], { cwd: work, timeout: 20_000 })
      let output = ""
      let errors = ""
      child.stdout.on("data", (data) => (output += data))
      child.stderr.on("data", (data) => (errors += data))
      const [status] = await once(child, "close")
      assert.equal(status, 1)
      assert.equal(output, "")
      assert.match(errors, /completed download is at/)
      assert.equal(readFileSync(join(work, `.${filename}.part`), "utf8"), payload)
      if (mode === "directory") assert.ok(lstatSync(destination).isDirectory())
      else assert.equal(readFileSync(destination, "utf8"), original)
      if (mode === "symlink") assert.ok(lstatSync(destination).isSymbolicLink())
    } finally {
      fixture.closeAllConnections()
      await new Promise((resolveClose) => fixture.close(resolveClose))
    }
  }
})

test("preserves file types for dotted, hidden and extensionless filenames", async () => {
  const filenames = [
    ["report.final.JSON", "application/json"],
    ["backup....csv", "text/csv"],
    [".txt", "text/plain"],
    ["log", "text/plain"],
    ["README", "application/octet-stream"],
    ["notes.", "application/octet-stream"],
  ]
  for (const [filename, type] of filenames) {
    const uploaded = await browserRequest(`${origin}/${filename}`, { method: "PUT", body: "original bytes", headers: { "content-type": "application/octet-stream" } })
    assert.equal(uploaded.status, 201)
    const link = (await uploaded.text()).trim()
    const downloaded = await browserRequest(link)
    assert.equal(downloaded.headers.get("content-type"), type)
    assert.equal(await downloaded.text(), "original bytes")
    const deleted = await browserRequest(link, { method: "DELETE", headers: { authorization: `Bearer ${uploaded.headers.get("x-delete-token")}` } })
    assert.equal(deleted.status, 204)
  }
})

test("uploads stdin under a chosen name", async () => {
  const link = upload(["-n", "build.log"], "step 1 ok\nstep 2 ok\n")

  const fetched = keep(["get", link, "-o", "-"])
  assert.equal(fetched.stdout, "step 1 ok\nstep 2 ok\n")
  const response = await browserRequest(link)
  assert.match(response.headers.get("content-disposition"), /build\.log/)
})

test("saves clipboard preferences without changing scripted uploads", async () => {
  try {
    const changed = keep(["config", "--copy", "false", "--clipboard", "false", "--preview", "false"])
    assert.equal(changed.status, 0, changed.stderr)
    const current = keep(["config"])
    assert.match(current.stdout, /copy: false\nclipboard: false\npreview: false/)

    const link = upload(["--name", "piped.log"], "build passed\n")
    assert.equal(keep(["get", link, "-o", "-"]).stdout, "build passed\n")
  } finally {
    assert.equal(keep(["config", "--copy", "true", "--clipboard", "true", "--preview", "true"]).status, 0)
  }
})

test("uploads with --no-copy without changing saved preferences", () => {
  const preferences = keep(["config"]).stdout
  writeFileSync(join(work, "clipboard-safe.txt"), "leave my clipboard alone\n")
  const link = upload(["--no-copy", "-e", "clipboard-safe.txt"])
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "leave my clipboard alone\n")
  const piped = upload(["--no-copy", "-", "-n", "clipboard-safe.log"], "build passed\n")
  assert.equal(keep(["get", piped, "-o", "-"]).stdout, "build passed\n")
  assert.equal(keep(["config"]).stdout, preferences)
})

test("encrypts on this machine and decrypts on download", async () => {
  writeFileSync(join(work, "secret.env"), "API_KEY=hunter2\n")
  const link = upload(["-e", "secret.env"])
  assert.match(link, /#[A-Za-z0-9_-]{43}$/)

  const stored = await browserRequest(link.split("#")[0])
  assert.doesNotMatch(await stored.text(), /hunter2/)
  assert.doesNotMatch(stored.headers.get("content-disposition"), /secret/)
  const page = await (await browserRequest(link.split("#")[0], { headers: { accept: "text/html" } })).text()
  assert.doesNotMatch(page, /secret/)
  assert.match(page, /<h1>Encrypted file<\/h1>/)
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "API_KEY=hunter2\n")
  assert.equal(keep(["get", link.slice(origin.length + 1), "-o", "-"]).stdout, "API_KEY=hunter2\n")

  const downloads = join(work, "secret-downloads")
  mkdirSync(downloads)
  const saved = keep(["get", link, "-o", downloads])
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(readFileSync(join(downloads, "secret.env"), "utf8"), "API_KEY=hunter2\n")
})

test("keeps encrypted files compatible with browser decryption and rejects changed ciphertext", async () => {
  const input = randomBytes(2.5 * 1024 * 1024)
  const link = upload(["-e", "-n", "release.env"], input)
  const [address, fragment] = link.split("#")
  const sealed = Buffer.from(await (await browserRequest(address)).arrayBuffer())
  const key = await webcrypto.subtle.importKey("raw", Buffer.from(fragment, "base64url"), "AES-GCM", false, ["encrypt", "decrypt"])
  assert.deepEqual(await decryptLikeBrowser(sealed, key), input)
  const page = await (await browserRequest(address, { headers: { accept: "text/html" } })).text()
  const sealedName = Buffer.from(page.match(/data-encrypted-name="([^"]+)"/)[1], "base64url")
  const name = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: sealedName.subarray(0, 12) }, key, sealedName.subarray(12))
  assert.equal(Buffer.from(name).toString(), "release.env")

  sealed[sealed.length - 1] ^= 1
  const changed = await browserRequest(`${origin}/changed.env`, { method: "PUT", body: sealed, headers: { "x-encrypted": "true" } })
  const changedLink = `${(await changed.text()).trim()}#${fragment}`
  const destination = join(work, "changed-copy.env")
  const rejected = keep(["get", changedLink, "-o", destination])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /could not decrypt/)
  assert.equal(existsSync(destination), false)

  const truncated = await browserRequest(`${origin}/truncated.env`, { method: "PUT", body: sealed.subarray(0, 15 + 2 * (1048576 + 16)), headers: { "x-encrypted": "true" } })
  const truncatedLink = `${(await truncated.text()).trim()}#${fragment}`
  const cut = keep(["get", truncatedLink, "-o", destination])
  assert.equal(cut.status, 1)
  assert.match(cut.stderr, /could not decrypt/)
  assert.equal(existsSync(destination), false)

  const iv = randomBytes(12)
  const olderFormat = Buffer.concat([iv, Buffer.from(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, Buffer.from("uploaded by an older keep\n")))])
  const older = await browserRequest(`${origin}/older.env`, { method: "PUT", body: olderFormat, headers: { "x-encrypted": "true" } })
  const olderLink = `${(await older.text()).trim()}#${fragment}`
  assert.equal(keep(["get", olderLink, "-o", "-"]).stdout, "uploaded by an older keep\n")

  const empty = upload(["-e", "-n", "empty.txt"], "")
  const downloaded = keep(["get", empty, "-o", "-"])
  assert.equal(downloaded.status, 0, downloaded.stderr)
  assert.equal(downloaded.stdout, "")
})

test("uploads medium files, plain and encrypted, and downloads the original bytes", () => {
  const payload = randomBytes(48 * 1024 * 1024)
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
  writeFileSync(join(work, "medium.bin"), payload)
  for (const encrypt of [false, true]) {
    const args = encrypt ? ["-e"] : []
    const link = upload([...args, "--expires", "1d", "--once", "medium.bin"])
    const destination = join(work, `medium-copy-${encrypt}.bin`)
    const saved = keep(["get", link, "-o", destination])
    assert.equal(saved.status, 0, saved.stderr)
    assert.equal(digest(readFileSync(destination)), digest(payload))
    assert.equal(keep(["rm", link]).status, 0)
  }
})

test("uploads large files in parts, downloads them intact and deletes them", () => {
  const payload = randomBytes(70 * 1024 * 1024)
  writeFileSync(join(work, "big.bin"), payload)
  const link = upload(["big.bin"])

  const saved = keep(["get", link, "-o", join(work, "big-copy.bin")])
  assert.equal(saved.status, 0, saved.stderr)
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
  assert.equal(digest(readFileSync(join(work, "big-copy.bin"))), digest(payload))
  const removed = keep(["rm", link])
  assert.equal(removed.status, 0, removed.stderr)
  const fetched = keep(["get", link, "-o", "-"])
  assert.equal(fetched.status, 1)
  assert.match(fetched.stderr, /Not found/)
  assert.doesNotMatch(keep(["ls"]).stdout, new RegExp(link))
})

test("encrypts files around multipart boundaries and downloads the original bytes", async () => {
  const sizes = [
    32 * 1024 * 1024 - 1,
    32 * 1024 * 1024,
    32 * 1024 * 1024 + 1,
    64 * 1024 * 1024,
    64 * 1024 * 1024 + 1,
    70 * 1024 * 1024,
  ]
  for (const size of sizes) {
    const payload = randomBytes(size)
    writeFileSync(join(work, "big-secret.bin"), payload)
    const link = upload(["-e", "--expires", "1d", "--once", "big-secret.bin"])
    assert.match(keep(["ls"]).stdout.split("\n").find((line) => line.includes(link)), /one download or expires .*whichever comes first/)

    const saved = keep(["get", link, "-o", join(work, `big-secret-copy-${size}.bin`)])
    assert.equal(saved.status, 0, saved.stderr)
    const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
    assert.equal(digest(readFileSync(join(work, `big-secret-copy-${size}.bin`))), digest(payload))
    assert.equal(keep(["rm", link]).status, 0)
    await new Promise((resolveWait) => setImmediate(resolveWait))
  }
})

test("serves byte ranges so interrupted downloads can resume", async () => {
  const payload = randomBytes(3 * 1024 * 1024)
  writeFileSync(join(work, "talk.mp4"), payload)
  const link = upload(["talk.mp4"])

  const start = await browserRequest(`${link}/raw`, { headers: { range: "bytes=0-99" } })
  assert.equal(start.status, 206)
  assert.equal(start.headers.get("content-range"), `bytes 0-99/${payload.length}`)
  assert.deepEqual(Buffer.from(await start.arrayBuffer()), payload.subarray(0, 100))
  const whole = await browserRequest(`${link}/raw`)
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.get("accept-ranges"), "bytes")
  await whole.arrayBuffer()

  writeFileSync(join(work, "talk-copy.mp4"), payload.subarray(0, 1234567))
  const resumed = spawnSync("curl", ["-fsS", "-C", "-", "-o", "talk-copy.mp4", `${link}/raw`], { cwd: work, encoding: "utf8" })
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.deepEqual(readFileSync(join(work, "talk-copy.mp4")), payload)
})

test("uploads large piped output in parts, plain and encrypted", () => {
  const payload = randomBytes(70 * 1024 * 1024)
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
  for (const args of [["-n", "dump.sql"], ["-e", "-n", "dump.sql"]]) {
    const link = upload([...args, "--expires", "1d", "--once", "-"], payload)
    assert.match(keep(["ls"]).stdout.split("\n").find((line) => line.includes(link)), /one download or expires .*whichever comes first/)
    const downloads = mkdtempSync(join(work, "piped-"))
    const saved = keep(["get", link, "-o", downloads])
    assert.equal(saved.status, 0, saved.stderr)
    assert.equal(digest(readFileSync(join(downloads, "dump.sql"))), digest(payload))
    assert.equal(keep(["rm", link]).status, 0)
  }
})

test("deletes an upload and forgets it", () => {
  writeFileSync(join(work, "oops.txt"), "uploaded by mistake\n")
  const link = upload(["oops.txt"])
  assert.match(keep(["ls"]).stdout, new RegExp(link))

  const code = link.slice(origin.length + 1)
  assert.equal(keep(["get", code, "-o", "-"]).stdout, "uploaded by mistake\n")
  const removed = keep(["rm", code])
  assert.equal(removed.status, 0, removed.stderr)
  const fetched = keep(["get", link, "-o", "-"])
  assert.equal(fetched.status, 1)
  assert.match(fetched.stderr, /Not found/)
  assert.doesNotMatch(keep(["ls"]).stdout, new RegExp(link))
})

test("stops serving uploads after their expiry and removes them from storage", async () => {
  writeFileSync(join(work, "deploy.env"), "DEPLOY_TOKEN=temporary\n")
  const link = upload(["--expires", "1d", "deploy.env"])
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "DEPLOY_TOKEN=temporary\n")
  const page = await (await browserRequest(link, { headers: { accept: "text/html" } })).text()
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  assert.match(page, new RegExp(`expires ${tomorrow} \\d{2}:\\d{2} UTC`))

  const listed = keep(["ls"]).stdout
  assert.match(listed, new RegExp(`${link}  expires ${tomorrow} \\d{2}:\\d{2} UTC`))
  const settings = keep(["config"]).stdout.match(/settings: (.+)/)[1]
  const history = join(dirname(settings), "uploads.jsonl")
  const lapsed = { link: `${origin}/lapsed01`, filename: "old-token.env", size: 9, deleteToken: "x", expiresAt: "2026-01-25T10:00:00.000Z" }
  writeFileSync(history, `${readFileSync(history, "utf8")}${JSON.stringify(lapsed)}\n`)
  assert.match(keep(["ls"]).stdout, new RegExp(`${lapsed.link}  expired`))
  assert.equal(keep(["rm", lapsed.link]).status, 0)

  const rejected = keep(["--expires", "soon", "deploy.env"])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /like 30m, 12h or 7d/)

  const expired = `${origin}/expired-file`
  assert.equal((await browserRequest(expired)).status, 404)
  assert.equal((await browserRequest(expired, { headers: { accept: "text/html" } })).status, 404)
  assert.match(keep(["get", expired, "-o", "-"]).stderr, /Not found/)

  assert.equal((await browserRequest(`${origin}/__scheduled`)).status, 200)
  const removed = await browserRequest(expired, {
    method: "DELETE",
    headers: { authorization: "Bearer expired-file-delete-token" },
  })
  assert.equal(removed.status, 404)
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "DEPLOY_TOKEN=temporary\n")
})

test("deletes a once-only upload after its first download without previews using it up", async () => {
  writeFileSync(join(work, "recovery-codes.txt"), "1234-5678\n")
  const link = upload(["--expires", "once", "recovery-codes.txt"])
  assert.match(keep(["ls"]).stdout, new RegExp(`${link}  until the first download`))

  const unfurl = await (await browserRequest(link, { headers: { "user-agent": "Slackbot-LinkExpanding 1.0", accept: "*/*" } })).text()
  assert.match(unfurl, /deleted after the first download/)
  assert.doesNotMatch(unfurl, /1234-5678/)
  assert.doesNotMatch(unfurl, /\/preview/)
  assert.equal((await browserRequest(link, { headers: { accept: "text/html" } })).status, 200)
  assert.equal((await browserRequest(`${link}/raw`, { method: "HEAD" })).status, 200)

  assert.equal(keep(["get", link, "-o", "-"]).stdout, "1234-5678\n")
  let gone = false
  for (let attempt = 0; attempt < 20 && !gone; attempt++) {
    gone = (await browserRequest(`${link}/raw`, { method: "HEAD" })).status === 404
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  assert.equal(gone, true)
  assert.match(keep(["get", link, "-o", "-"]).stderr, /Not found/)

  for (const size of [0, 4 * 1024 * 1024, 8 * 1024 * 1024]) {
    const payload = Buffer.alloc(size, 42)
    const shared = await browserRequest(`${origin}/single-download.bin`, {
      method: "PUT",
      headers: { "x-once": "true" },
      body: payload,
    })
    assert.equal(shared.status, 201)
    const address = (await shared.text()).trim()
    const first = await browserRequest(`${address}/raw`)
    const downloads = await Promise.all(Array.from({ length: 7 }, async () => {
      const response = await browserRequest(`${address}/raw`)
      return { status: response.status, contents: Buffer.from(await response.arrayBuffer()) }
    }))
    downloads.push({ status: first.status, contents: Buffer.from(await first.arrayBuffer()) })
    const successful = downloads.filter((result) => result.status === 200)
    assert.equal(successful.length, 1)
    assert.deepEqual(successful[0].contents, payload)
    assert.equal(downloads.filter((result) => result.status === 404).length, 7)
    assert.equal((await browserRequest(address, { method: "HEAD" })).status, 404)
  }
})

test("shares several files, validates the whole batch, and deletes several links", async () => {
  writeFileSync(join(work, "batch-one.txt"), "first file\n")
  writeFileSync(join(work, "batch two.txt"), "second file\n")
  const before = keep(["ls"]).stdout
  for (const args of [
    ["batch-one.txt", "missing-file.txt"],
    ["batch-one.txt", "downloads"],
    ["-n", "same.txt", "batch-one.txt", "batch two.txt"],
    ["batch-one.txt", "-"],
  ]) {
    const rejected = keep(args, "ignored pipe")
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.equal(rejected.stdout, "")
    assert.equal(keep(["ls"]).stdout, before)
  }
  const shared = keep(["batch-one.txt", "batch two.txt"], "ignored pipe")
  assert.equal(shared.status, 0, shared.stderr)
  assert.equal(shared.stderr, "")
  const links = shared.stdout.trim().split("\n")
  assert.equal(links.length, 2)
  assert.equal(keep(["get", links[0], "-o", "-"]).stdout, "first file\n")
  assert.equal(keep(["get", links[1], "-o", "-"]).stdout, "second file\n")
  const rejected = keep(["rm", links[0], "unknown0"])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /machine that uploaded it/)
  assert.equal((await browserRequest(links[0], { method: "HEAD" })).status, 200)
  assert.equal(keep(["rm", links[0], links[1].split("/").at(-1)]).status, 0)
  for (const link of links) {
    assert.equal((await browserRequest(link, { method: "HEAD" })).status, 404)
    assert.ok(!keep(["ls"]).stdout.includes(link))
  }
})

test("accepts explicit stdin and saves captured downloads to available filenames", () => {
  const link = upload(["-", "-n", "captured.txt"], "from stdin\n")
  const first = keep(["get", link])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stdout, "captured.txt\n")
  assert.equal(readFileSync(join(work, "captured.txt"), "utf8"), "from stdin\n")
  const second = keep(["get", link])
  assert.equal(second.status, 0, second.stderr)
  assert.equal(second.stdout, "captured (1).txt\n")
  assert.equal(readFileSync(join(work, "captured (1).txt"), "utf8"), "from stdin\n")
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "from stdin\n")
  assert.equal(keep(["rm", link]).status, 0)
})

test("rejects invalid expiry without waiting for piped input", async () => {
  const child = spawn(cliPath, ["--expires", "soon", "-"], {
    cwd: work,
    timeout: 3000,
    env: { ...process.env, HOME: work, KEEP_URL: origin },
  })
  let errors = ""
  child.stderr.on("data", (data) => (errors += data))
  const [status, signal] = await once(child, "close")
  assert.equal(signal, null)
  assert.equal(status, 1)
  assert.match(errors, /use minutes, hours or days/)
})

test("combines a deadline and one download without consuming it on key or destination errors", async () => {
  const link = upload(["-e", "--expires", "1d", "--once", "-n", "one-time.txt", "-"], "read only once\n")
  const address = link.split("#")[0]
  const page = await (await browserRequest(address, { headers: { accept: "text/html" } })).text()
  assert.match(page, /deleted after the first download/)
  assert.match(page, /expires .* UTC/)
  assert.match(page, /whichever comes first/)
  assert.match(keep(["ls"]).stdout.split("\n").find((line) => line.includes(link)), /one download or expires .*whichever comes first/)
  writeFileSync(join(work, "existing.txt"), "leave this alone\n")
  const attempts = [
    [address, "-o", "-"],
    [`${address}#incomplete`, "-o", "-"],
    [`${address}#${randomBytes(32).toString("base64url")}`, "-o", "-"],
    [link, "-o", "existing.txt"],
    [link, "-o", "missing-directory/file.txt"],
  ]
  for (const args of attempts) {
    const rejected = keep(["get", ...args])
    assert.equal(rejected.status, 1)
    assert.equal(rejected.stdout, "")
    assert.equal((await browserRequest(address, { method: "HEAD" })).status, 200)
  }
  assert.equal(readFileSync(join(work, "existing.txt"), "utf8"), "leave this alone\n")
  const saved = keep(["get", link])
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(readFileSync(join(work, saved.stdout.trim()), "utf8"), "read only once\n")
  assert.equal((await browserRequest(address, { method: "HEAD" })).status, 404)
  assert.equal((await browserRequest(`${origin}/expired-once`, { method: "HEAD" })).status, 404)
  assert.equal((await browserRequest(`${origin}/expired-once`)).status, 404)
})

test("slows down an address that keeps looking up files", async () => {
  writeFileSync(join(work, "team-notes.txt"), "standup at ten\n")
  const link = upload(["team-notes.txt"])
  const from = (address, url) => fetch(url, { headers: { "cf-connecting-ip": address } })

  for (let guess = 0; guess < 100; guess++) {
    const missing = await from("203.0.113.7", `${origin}/guess${String(guess).padStart(3, "0")}`)
    assert.equal(missing.status, 404)
    await missing.arrayBuffer()
  }
  const blocked = await from("203.0.113.7", `${link}/raw`)
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers.get("retry-after"), "60")
  await blocked.arrayBuffer()
  assert.equal(await (await from("198.51.100.9", `${link}/raw`)).text(), "standup at ten\n")
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "standup at ten\n")
})

test("works with plain curl", () => {
  const curl = (args) => spawnSync("curl", ["-fsS", ...args], { cwd: work, encoding: "utf8" })
  writeFileSync(join(work, "notes.md"), "# notes\n")
  const uploaded = curl(["-D", "headers.txt", "-T", "notes.md", origin])
  assert.equal(uploaded.status, 0, uploaded.stderr)
  const link = uploaded.stdout.trim()
  const token = readFileSync(join(work, "headers.txt"), "utf8").match(/x-delete-token: (\S+)/i)[1]

  const downloads = join(work, "curl-downloads")
  mkdirSync(downloads)
  assert.equal(spawnSync("curl", ["-fsSOJ", link], { cwd: downloads }).status, 0)
  assert.equal(readFileSync(join(downloads, "notes.md"), "utf8"), "# notes\n")

  assert.notEqual(curl(["-X", "DELETE", "-H", "Authorization: Bearer nope", link]).status, 0)
  assert.equal(curl(["-X", "DELETE", "-H", `Authorization: Bearer ${token}`, link]).status, 0)
  assert.notEqual(curl([link]).status, 0)
})

test("serves pages to browsers and usage to terminals", async () => {
  const html = { headers: { accept: "text/html" } }
  const home = await browserRequest(origin, html)
  assert.equal(home.status, 200)
  const homeMarkup = await home.text()
  assert.match(homeMarkup, /Share files from your terminal with a link\./)
  assert.match(homeMarkup, /<p hidden id="automation">Agents and automation: pass --no-copy on every upload/)
  const terminalHelp = await (await browserRequest(origin)).text()
  assert.match(terminalHelp, /curl -i -T/)
  assert.match(terminalHelp, /Agents and automation: pass --no-copy on every upload/)

  writeFileSync(join(work, "page.txt"), "page\n")
  const page = await browserRequest(upload(["page.txt"]), html)
  const pageBody = await page.text()
  assert.match(pageBody, /page\.txt/)
  assert.match(pageBody, /Download/)

  const encrypted = await browserRequest(upload(["-e", "page.txt"]).split("#")[0], html)
  assert.match(await encrypted.text(), /missing the key/)

  const missing = await browserRequest(`${origin}/nothing00`, html)
  assert.equal(missing.status, 404)
  assert.match(await missing.text(), /Nothing is kept at this address/)
})

test("shows the original upload date for migrated files and keeps them downloadable", async () => {
  const link = `${origin}/old-file`
  const page = await browserRequest(link, { headers: { accept: "text/html" } })
  assert.equal(page.status, 200)
  assert.match(await page.text(), /2026-01-25/)
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "archived file\n")
  const removed = await browserRequest(link, {
    method: "DELETE",
    headers: { authorization: "Bearer old-file-delete-token" },
  })
  assert.equal(removed.status, 204)
  assert.equal((await browserRequest(link)).status, 404)
})

test("unfurls the homepage and public text files without changing downloads", async () => {
  const crawler = { headers: { "user-agent": "WhatsApp/2.24.1", accept: "*/*" } }
  const home = await browserRequest(origin, crawler)
  assert.match(home.headers.get("content-type"), /text\/html/)
  const body = await home.text()
  assert.match(body, /name="description"/)
  const image = body.match(/property="og:image" content="([^"]+)"/)[1]
  const imageResponse = await browserRequest(image, crawler)
  assert.equal(imageResponse.status, 200)
  assert.equal(imageResponse.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), readFileSync(join(root, "public/social/keep.png")))

  const filename = "Résumé & release notes.txt"
  const link = upload(["-n", filename], "Build complete. All checks passed.\n")
  const page = await (await browserRequest(link, crawler)).text()
  assert.match(page, /Résumé &amp; release notes\.txt · keep/)
  assert.match(page, /Build complete\. All checks passed\./)
  assert.match(page, /name="robots" content="noindex, nofollow"/)
  assert.equal(keep(["get", link, "-o", "-"]).stdout, "Build complete. All checks passed.\n")
  const robots = await (await browserRequest(`${origin}/robots.txt`)).text()
  assert.match(robots, /Sitemap:/)
  const sitemap = await (await browserRequest(`${origin}/sitemap.xml`)).text()
  assert.match(sitemap, new RegExp(`<loc>${origin}/</loc>`))
  assert.doesNotMatch(sitemap, new RegExp(link))
})

test("shares an image thumbnail with its filename and hides encrypted image contents", async () => {
  const crawler = { headers: { "user-agent": "facebookexternalhit/1.1", accept: "*/*" } }
  const filename = "Holiday photo é.png"
  const bytes = readFileSync(join(root, "public/social/file.png"))
  writeFileSync(join(work, filename), bytes)
  const link = upload([filename])
  const page = await (await browserRequest(link, crawler)).text()
  assert.match(page, /Holiday photo é\.png · keep/)
  const image = page.match(/property="og:image" content="([^"]+)"/)[1]
  const preview = await browserRequest(image, crawler)
  assert.equal(preview.headers.get("content-type"), "image/png")
  assert.match(preview.headers.get("content-disposition"), /^inline/)
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), bytes)

  const encrypted = upload(["-e", filename])
  const sealedPage = await (await browserRequest(encrypted.split("#")[0], crawler)).text()
  assert.match(sealedPage, /Encrypted file · keep/)
  assert.doesNotMatch(sealedPage, /Holiday photo/)
  assert.doesNotMatch(sealedPage, new RegExp(encrypted.split("#")[1]))
  const sealedImage = sealedPage.match(/property="og:image" content="([^"]+)"/)[1]
  const card = await browserRequest(sealedImage, crawler)
  assert.deepEqual(Buffer.from(await card.arrayBuffer()), readFileSync(join(root, "public/social/encrypted.png")))
  assert.equal((await browserRequest(`${encrypted.split("#")[0]}/preview`, crawler)).status, 404)

  const downloads = join(work, "encrypted-downloads")
  mkdirSync(downloads)
  const saved = keep(["get", encrypted, "-o", downloads])
  assert.equal(saved.status, 0, saved.stderr)
  assert.deepEqual(readFileSync(join(downloads, filename)), bytes)
  assert.equal(keep(["rm", link]).status, 0)
  assert.equal((await browserRequest(image, crawler)).status, 404)
})

test("offers to play public videos on their page and keeps once-only and encrypted videos download-only", async () => {
  const browser = { headers: { accept: "text/html" } }
  writeFileSync(join(work, "demo.mp4"), randomBytes(4096))
  const link = upload(["demo.mp4"])
  const response = await browserRequest(link, browser)
  assert.match(response.headers.get("content-security-policy"), /media-src 'self'/)
  const page = await response.text()
  const source = page.match(/<video id="player" src="([^"]+)" controls playsinline preload="none" hidden>/)[1]
  assert.match(page, /<a id="toggle" href="\?watch">Watch here<\/a>/)
  const part = await browserRequest(`${origin}${source}`, { headers: { range: "bytes=0-99" } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get("content-type"), "video/mp4")
  await part.arrayBuffer()

  const sealed = await browserRequest(`${origin}/demo.mp4`, { method: "PUT", body: randomBytes(64), headers: { "x-encrypted": "true" } })
  for (const downloadOnlyLink of [upload(["--once", "demo.mp4"]), (await sealed.text()).trim()]) {
    const downloadOnly = await (await browserRequest(downloadOnlyLink, browser)).text()
    assert.match(downloadOnly, />Download</)
    assert.doesNotMatch(downloadOnly, /<video|Watch here/)
  }
})

test("resumes interrupted downloads without mixing files or replaying downloaded bytes", async () => {
  const payload = randomBytes(3 * 1024 * 1024)
  const link = upload(["-n", "resume.bin"], payload)
  const split = 1024 * 1024
  for (const mode of ["file", "stdout", "changed", "wrong-range", "ignored-range", "once"]) {
    const source = mode === "once" ? upload(["--expires", "once", "-n", "one-download.bin"], payload) : link
    const ranges = []
    let transferred = 0
    const fixture = createHttpServer(async (request, response) => {
      if (request.method === "HEAD") {
        const metadata = await browserRequest(source, { method: "HEAD", headers: { "cf-connecting-ip": "198.51.100.42" } })
        response.writeHead(metadata.status, Object.fromEntries(metadata.headers)).end()
        return
      }
      ranges.push(request.headers.range)
      const headers = { "cf-connecting-ip": "198.51.100.42" }
      if (request.headers.range && mode !== "ignored-range") headers.range = request.headers.range
      const upstream = await browserRequest(source, { headers })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      const outgoing = Object.fromEntries(upstream.headers)
      if (ranges.length > 1 && mode === "changed") outgoing.etag = '"replacement"'
      if (ranges.length > 1 && mode === "wrong-range") outgoing["content-range"] = `bytes 0-${bytes.length - 1}/${payload.length}`
      response.writeHead(upstream.status, outgoing)
      if (ranges.length === 1) {
        transferred += split
        response.write(bytes.subarray(0, split))
        setTimeout(() => response.destroy(), 30)
      } else {
        transferred += bytes.length
        response.end(bytes)
      }
    })
    fixture.listen(0, "127.0.0.1")
    await once(fixture, "listening")
    try {
      const destination = join(work, `resume-${mode}.bin`)
      const output = mode === "stdout" ? "-" : destination
      const url = `http://127.0.0.1:${fixture.address().port}/download`
      const child = spawn(cliPath, ["get", url, "-o", output], { cwd: work, timeout: 20_000 })
      const chunks = []
      let errors = ""
      child.stdout.on("data", (data) => chunks.push(data))
      child.stderr.on("data", (data) => (errors += data))
      const [status] = await once(child, "close")
      if (mode === "file" || mode === "stdout") {
        assert.equal(status, 0, errors)
        const saved = mode === "stdout" ? Buffer.concat(chunks) : readFileSync(destination)
        assert.deepEqual(saved, payload)
        assert.equal(transferred, payload.length)
      } else {
        assert.equal(status, 1)
        assert.equal(existsSync(destination), false)
        assert.equal(existsSync(join(work, `.resume-${mode}.bin.part`)), false)
      }
      if (mode === "once") {
        assert.deepEqual(ranges, [undefined])
      } else {
        assert.deepEqual(ranges, [undefined, `bytes=${split}-`])
      }
    } finally {
      fixture.closeAllConnections()
      await new Promise((resolveClose) => fixture.close(resolveClose))
    }
  }
})

let propertyAddress = 0

function fromNewAddress(url, options = {}) {
  propertyAddress += 1
  const headers = new Headers(options.headers)
  headers.set("cf-connecting-ip", `2001:db8:${(propertyAddress >> 16).toString(16)}:${(propertyAddress & 0xffff).toString(16)}::1`)
  return fetch(url, { ...options, headers })
}

function keepAsync(args, { home, cwd = home, keepUrl = origin, input } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(cliPath, args, {
      cwd,
      timeout: 60_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), KEEP_URL: keepUrl },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data) => (stdout += data))
    child.stderr.on("data", (data) => (stderr += data))
    child.on("close", (status) => resolveRun({ status, stdout, stderr }))
    child.stdin.end(input)
  })
}

function freshHome() {
  return mkdtempSync(join(work, "property-"))
}

async function share(body, filename = "property.bin", headers = {}) {
  const response = await fromNewAddress(`${origin}/${encodeURIComponent(filename)}`, { method: "PUT", body, headers })
  assert.equal(response.status, 201, await response.clone().text())
  return { link: (await response.text()).trim(), token: response.headers.get("x-delete-token") }
}

const awkwardNamePieces = fc.oneof(
  fc.string({ unit: "binary", minLength: 1, maxLength: 6 }),
  fc.constantFrom(" ", "'", '"', "\\", ";", "%", "%2F", "*", "(", ")", "#", "?", "&", "+", "=", "~", ".", "..", "-", "\t", "é", "日本", "🗂", "\u202e"),
)

const awkwardName = fc
  .array(awkwardNamePieces, { minLength: 1, maxLength: 6 })
  .map((pieces) => pieces.join(""))
  .filter((name) => name === name.toWellFormed() && !/[/\0]/.test(name) && name !== "." && name !== ".." && Buffer.byteLength(name) <= 200)

function dispositionName(header) {
  const encoded = header.match(/filename\*=UTF-8''([^;]*)$/)
  assert.ok(encoded, header)
  return decodeURIComponent(encoded[1])
}

test("property: downloads carry the shared name, a safe disposition and the shared type", async () => {
  const suppliedTypes = fc.constantFrom(undefined, "application/octet-stream", "text/plain; charset=utf-8", "text/html", "image/png", "application/x-custom")
  await fc.assert(
    fc.asyncProperty(awkwardName, suppliedTypes, fc.uint8Array({ maxLength: 64 }), async (filename, supplied, body) => {
      const headers = supplied ? { "content-type": supplied } : {}
      const { link } = await share(body, filename, headers)
      const response = await fromNewAddress(`${link}/raw`)
      assert.equal(response.status, 200)
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body)
      const disposition = response.headers.get("content-disposition")
      assert.match(disposition, /^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''/)
      assert.doesNotMatch(disposition.match(/^attachment; filename="(.*)"; filename\*/)[1], /["\\]/)
      assert.equal(dispositionName(disposition), filename)
      assert.equal(response.headers.get("x-content-type-options"), "nosniff")
      assert.equal(response.headers.get("x-robots-tag"), "noindex")
      if (supplied && supplied !== "application/octet-stream") {
        assert.equal(response.headers.get("content-type"), supplied)
      }
      const page = await fromNewAddress(link, { headers: { accept: "text/html" } })
      assert.equal(page.headers.get("cache-control"), "no-transform")
      const html = await page.text()
      const escaped = filename.replace(/[&<>"']/g, (character) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[character]};`)
      assert.ok(html.includes(`<h1>${escaped}</h1>`), escaped)
    }),
    { numRuns: 25 },
  )
})

test("property: expiry values set the matching deadline or are refused", async () => {
  const units = { m: 60_000, h: 3_600_000, d: 86_400_000 }
  const valid = fc.tuple(fc.integer({ min: 1, max: 999_999 }), fc.constantFrom("m", "h", "d")).map(([amount, unit]) => `${amount}${unit}`)
  const anything = fc.string({ unit: fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCharCode(code)), minLength: 1, maxLength: 9 })
  await fc.assert(
    fc.asyncProperty(fc.oneof(valid, anything, fc.constant("once")), async (expires) => {
      const sent = Date.now()
      const response = await fromNewAddress(`${origin}/expiring.txt`, { method: "PUT", body: "soon gone", headers: { "x-expires": expires } })
      await response.arrayBuffer()
      const parsed = expires.match(/^([1-9]\d{0,5})([mhd])$/)
      if (expires === "once") {
        assert.equal(response.status, 201)
        assert.equal(response.headers.get("x-expires-at"), null)
        return
      }
      if (!parsed) {
        assert.equal(response.status, 400, expires)
        return
      }
      assert.equal(response.status, 201)
      const deadline = Date.parse(response.headers.get("x-expires-at"))
      const expected = sent + Number(parsed[1]) * units[parsed[2]]
      assert.ok(Math.abs(deadline - expected) < 10_000, `${expires}: ${response.headers.get("x-expires-at")}`)
    }),
    { numRuns: 60 },
  )
})

test("property: byte ranges return exactly the requested bytes", async () => {
  const request = fc.uint8Array({ minLength: 1, maxLength: 300 }).chain((body) =>
    fc.tuple(
      fc.constant(body),
      fc.oneof(
        fc.tuple(fc.nat(body.length - 1), fc.nat(400)).map(([start, extra]) => ({ header: `bytes=${start}-${start + extra}`, start, end: Math.min(start + extra, body.length - 1) })),
        fc.nat(body.length - 1).map((start) => ({ header: `bytes=${start}-`, start, end: body.length - 1 })),
        fc.integer({ min: 1, max: 400 }).map((suffix) => ({ header: `bytes=-${suffix}`, start: Math.max(body.length - suffix, 0), end: body.length - 1 })),
      ),
    ),
  )
  await fc.assert(
    fc.asyncProperty(request, async ([body, range]) => {
      const { link } = await share(body)
      const response = await fromNewAddress(`${link}/raw`, { headers: { range: range.header } })
      const received = new Uint8Array(await response.arrayBuffer())
      assert.equal(response.status, 206, range.header)
      assert.equal(response.headers.get("content-range"), `bytes ${range.start}-${range.end}/${body.length}`)
      assert.equal(response.headers.get("content-length"), String(range.end - range.start + 1))
      assert.deepEqual(received, body.subarray(range.start, range.end + 1))
    }),
    { numRuns: 40 },
  )
})

test("property: only the delete token deletes a file", async () => {
  const attempt = fc.oneof(
    fc.constant({ kind: "right" }),
    fc.string({ maxLength: 40 }).map((value) => ({ kind: "other", value })),
    fc.nat().map((index) => ({ kind: "changed", index })),
    fc.nat().map((index) => ({ kind: "shortened", index })),
    fc.constantFrom({ kind: "longer" }, { kind: "uppercase" }),
  )
  const scheme = fc.constantFrom("Bearer ", "bearer ", "BEARER  ")
  const tokenFor = (token, chosen) => {
    const index = (chosen.index ?? 0) % token.length
    if (chosen.kind === "other") return chosen.value
    if (chosen.kind === "changed") return `${token.slice(0, index)}${token[index] === "a" ? "b" : "a"}${token.slice(index + 1)}`
    if (chosen.kind === "shortened") return token.slice(0, index)
    if (chosen.kind === "longer") return `${token}0`
    if (chosen.kind === "uppercase") return token.toUpperCase()
    return token
  }
  await fc.assert(
    fc.asyncProperty(attempt, scheme, async (chosen, prefix) => {
      const { link, token } = await share("delete me")
      const given = tokenFor(token, chosen)
      const response = await fromNewAddress(link, { method: "DELETE", headers: { authorization: `${prefix}${given}` } })
      await response.arrayBuffer()
      const after = await fromNewAddress(`${link}/raw`, { method: "HEAD" })
      if (given === token) {
        assert.equal(response.status, 204)
        assert.equal(after.status, 404)
      } else {
        assert.equal(response.status, 403, given)
        assert.equal(after.status, 200)
      }
    }),
    { numRuns: 40 },
  )
})

test("property: a once-only file is downloaded at most once, however it is requested", async () => {
  const looks = fc.array(fc.constantFrom("page", "head", "preview", "unfurl"), { maxLength: 4 })
  await fc.assert(
    fc.asyncProperty(fc.uint8Array({ maxLength: 2048 }), looks, fc.integer({ min: 2, max: 6 }), fc.boolean(), async (body, before, downloads, timed) => {
      const headers = timed ? { "x-expires": "1h", "x-once": "true" } : { "x-expires": "once" }
      const { link } = await share(body, "once.bin", headers)
      for (const look of before) {
        const response = await fromNewAddress(look === "preview" ? `${link}/preview` : look === "head" ? `${link}/raw` : link, {
          method: look === "head" ? "HEAD" : "GET",
          headers: look === "page" ? { accept: "text/html" } : look === "unfurl" ? { "user-agent": "Slackbot-LinkExpanding 1.0" } : {},
        })
        await response.arrayBuffer()
      }
      const results = await Promise.all(Array.from({ length: downloads }, async () => {
        const response = await fromNewAddress(`${link}/raw`)
        return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) }
      }))
      const successful = results.filter((result) => result.status === 200)
      assert.equal(successful.length, 1)
      assert.deepEqual(successful[0].body, body)
      assert.equal(results.filter((result) => result.status === 404).length, downloads - 1)
    }),
    { numRuns: 15 },
  )
})

test("property: every kind of file lookup counts toward the address limit", async () => {
  const { link } = await share("counted")
  const kinds = fc.array(fc.constantFrom("page", "raw", "head", "preview", "missing", "delete"), { minLength: 101, maxLength: 101 })
  let run = 0
  await fc.assert(
    fc.asyncProperty(kinds, async (sequence) => {
      run += 1
      const address = `198.18.${run}.1`
      const statuses = []
      for (const kind of sequence) {
        const target = { page: link, raw: `${link}/raw`, head: `${link}/raw`, preview: `${link}/preview`, missing: `${origin}/missing0`, delete: link }[kind]
        const method = { head: "HEAD", delete: "DELETE" }[kind] ?? "GET"
        const response = await fetch(target, { method, headers: { "cf-connecting-ip": address, accept: kind === "page" ? "text/html" : "*/*", authorization: "Bearer wrong" } })
        await response.arrayBuffer()
        statuses.push(response.status)
      }
      assert.ok(!statuses.slice(0, 100).includes(429))
      assert.equal(statuses[100], 429)
    }),
    { numRuns: 1 },
  )
})

test("property: multipart uploads return a delete token that deletes them", async () => {
  const lifetime = fc.constantFrom({}, { "x-expires": "1h" }, { "x-expires": "once" }, { "x-once": "true" }, { "x-encrypted": "true", "x-encrypted-name": "c2VhbGVk" })
  await fc.assert(
    fc.asyncProperty(awkwardName, lifetime, fc.uint8Array({ maxLength: 64 }), async (filename, headers, body) => {
      const started = await fromNewAddress(`${origin}/api/multipart?filename=${encodeURIComponent(filename)}`, { method: "POST", headers })
      assert.equal(started.status, 200)
      const { id, uploadId } = await started.json()
      const part = await fromNewAddress(`${origin}/api/multipart/${id}/1`, { method: "PUT", body, headers: { "x-upload-id": uploadId } })
      const uploaded = [await part.json()]
      const completed = await fromNewAddress(`${origin}/api/multipart/${id}`, {
        method: "POST",
        body: JSON.stringify({ parts: uploaded }),
        headers: { "x-upload-id": uploadId },
      })
      assert.equal(completed.status, 201)
      const link = (await completed.text()).trim()
      assert.equal(link, `${origin}/${id}`)
      const token = completed.headers.get("x-delete-token")
      assert.match(token, /^[0-9a-z]{32}$/)
      const head = await fromNewAddress(`${link}/raw`, { method: "HEAD" })
      assert.equal(head.headers.get("content-length"), String(body.length))
      const removed = await fromNewAddress(link, { method: "DELETE", headers: { authorization: `Bearer ${token}` } })
      assert.equal(removed.status, 204)
      assert.equal((await fromNewAddress(`${link}/raw`, { method: "HEAD" })).status, 404)
    }),
    { numRuns: 20 },
  )
})

test("property: encrypted uploads never show their name to the server and decrypt under it", async () => {
  await fc.assert(
    fc.asyncProperty(awkwardName, fc.uint8Array({ maxLength: 4096 }), async (name, body) => {
      const home = freshHome()
      const filename = `zq${randomBytes(4).toString("hex")}${name}`
      writeFileSync(join(home, filename), body)
      const shared = await keepAsync(["-e", `./${filename}`], { home })
      assert.equal(shared.status, 0, shared.stderr)
      const link = shared.stdout.trim()
      const address = link.split("#")[0]
      for (const [url, headers] of [[address, { accept: "text/html" }], [address, { "user-agent": "Slackbot-LinkExpanding 1.0" }], [`${address}/raw`, {}]]) {
        const response = await fromNewAddress(url, { headers })
        const seen = `${JSON.stringify([...response.headers])}${await response.text()}`
        for (const form of [filename, encodeURIComponent(filename)]) {
          assert.ok(!seen.includes(form), `${url} shows ${form}`)
        }
      }
      const downloads = join(home, "downloads")
      mkdirSync(downloads)
      const saved = await keepAsync(["get", link, "-o", downloads], { home })
      assert.equal(saved.status, 0, saved.stderr)
      assert.deepEqual(readdirSync(downloads), [filename])
      assert.deepEqual(new Uint8Array(readFileSync(join(downloads, filename))), body)
    }),
    { numRuns: 6 },
  )
})

test("property: keep rm deletes from the server an upload was shared to", async () => {
  const form = fc.constantFrom("code", "link", "raw link", "trailing slash")
  await fc.assert(
    fc.asyncProperty(form, async (chosen) => {
      const home = freshHome()
      const shared = await keepAsync(["-n", "notes.txt", "-"], { home, input: "server bound\n" })
      assert.equal(shared.status, 0, shared.stderr)
      const link = shared.stdout.trim()
      const input = { code: link.split("/").at(-1), link, "raw link": `${link}/raw`, "trailing slash": `${link}/` }[chosen]
      const strangers = []
      const stranger = createHttpServer((request, response) => {
        strangers.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`)
        response.writeHead(204).end()
      })
      stranger.listen(0, "127.0.0.1")
      await once(stranger, "listening")
      try {
        const removed = await keepAsync(["rm", input], { home, keepUrl: `http://127.0.0.1:${stranger.address().port}` })
        assert.equal(removed.status, 0, removed.stderr)
      } finally {
        stranger.closeAllConnections()
        await new Promise((resolveClose) => stranger.close(resolveClose))
      }
      assert.deepEqual(strangers, [])
      assert.equal((await fromNewAddress(`${link}/raw`, { method: "HEAD" })).status, 404)
    }),
    { numRuns: 5, examples: [["code"]] },
  )
})

test("property: uploads and removals running together keep the upload history whole", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (count) => {
      const home = freshHome()
      const first = await keepAsync(["-n", "first.txt", "-"], { home, input: "first\n" })
      assert.equal(first.status, 0, first.stderr)
      const removed = first.stdout.trim()
      const runs = await Promise.all([
        keepAsync(["rm", removed], { home }),
        ...Array.from({ length: count }, (_, index) => keepAsync(["-n", `parallel-${index}.txt`, "-"], { home, input: `${index}\n` })),
      ])
      for (const run of runs) assert.equal(run.status, 0, run.stderr)
      const listed = (await keepAsync(["ls"], { home })).stdout
      assert.ok(!listed.includes(removed))
      for (const run of runs.slice(1)) {
        assert.ok(listed.includes(run.stdout.trim()), `${run.stdout.trim()} missing from\n${listed}`)
      }
    }),
    { numRuns: 8 },
  )
})

test("property: downloads never replace files that are already there", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("notes.txt", "archive.tar.gz", ".env", "README"), fc.integer({ min: 0, max: 3 }), async (filename, taken) => {
      const home = freshHome()
      const shared = await keepAsync(["-n", filename, "-"], { home, input: "downloaded\n" })
      const link = shared.stdout.trim()
      const collisions = {
        "notes.txt": ["notes (1).txt", "notes (2).txt"],
        "archive.tar.gz": ["archive.tar (1).gz", "archive.tar (2).gz"],
        ".env": [".env (1)", ".env (2)"],
        README: ["README (1)", "README (2)"],
      }[filename]
      const existing = [filename, ...collisions].slice(0, taken)
      for (const name of existing) writeFileSync(join(home, name), `already ${name}\n`)
      const saved = await keepAsync(["get", link], { home })
      assert.equal(saved.status, 0, saved.stderr)
      const path = saved.stdout.trim()
      assert.ok(!existing.includes(path), path)
      assert.equal(readFileSync(join(home, path), "utf8"), "downloaded\n")
      for (const name of existing) assert.equal(readFileSync(join(home, name), "utf8"), `already ${name}\n`)
    }),
    { numRuns: 6 },
  )
})

test("property: any request path is answered without a server error", async () => {
  const pathPiece = fc.oneof(
    fc.string({ unit: "binary", maxLength: 4 }),
    fc.constantFrom("/", "%", "%2", "%E0", "%C3%28", "%ZZ", "%25", "%2F", "..", ".", "raw", "preview", "api", "multipart", "health"),
  )
  const path = fc.array(pathPiece, { maxLength: 6 }).map((pieces) => pieces.join(""))
  const method = fc.constantFrom("GET", "HEAD", "DELETE")
  const accept = fc.constantFrom("*/*", "text/html")
  await fc.assert(
    fc.asyncProperty(path, method, accept, async (rawPath, chosenMethod, chosenAccept) => {
      const response = await fromNewAddress(`${origin}/${rawPath}`, { method: chosenMethod, headers: { accept: chosenAccept } })
      await response.arrayBuffer()
      assert.ok(response.status < 500, `${chosenMethod} /${rawPath} answered ${response.status}`)
    }),
    { numRuns: 120 },
  )
})

test("property: downloads save files under the name they were shared with", async () => {
  await fc.assert(
    fc.asyncProperty(awkwardName, fc.uint8Array({ maxLength: 256 }), async (filename, body) => {
      const home = freshHome()
      writeFileSync(join(home, filename), body)
      const shared = await keepAsync([`./${filename}`], { home })
      assert.equal(shared.status, 0, shared.stderr)
      const downloads = join(home, "downloads")
      mkdirSync(downloads)
      const saved = await keepAsync(["get", shared.stdout.trim(), "-o", downloads], { home })
      assert.equal(saved.status, 0, saved.stderr)
      assert.deepEqual(readdirSync(downloads), [filename])
      assert.deepEqual(new Uint8Array(readFileSync(join(downloads, filename))), body)
    }),
    { numRuns: 12, examples: [["a; filename*=UTF-8''b", new Uint8Array([1])]] },
  )
})

test("property: files with names up to the file system limit download again and again", async () => {
  const longName = fc
    .tuple(fc.integer({ min: 200, max: 255 }), fc.constantFrom("a", "é", "日", "🗂"), fc.constantFrom("", ".txt", ".tar.gz", `.${"b".repeat(150)}`))
    .map(([bytes, character, extension]) => {
      let name = ""
      while (Buffer.byteLength(name + character + extension) <= bytes) name += character
      if (name === "") name = character
      return name + extension
    })
  await fc.assert(
    fc.asyncProperty(longName, fc.integer({ min: 1, max: 2 }), async (filename, times) => {
      const home = freshHome()
      writeFileSync(join(home, filename), "long name\n")
      const shared = await keepAsync([`./${filename}`], { home })
      assert.equal(shared.status, 0, shared.stderr)
      const downloads = join(home, "downloads")
      mkdirSync(downloads)
      for (let time = 0; time < times; time++) {
        const saved = await keepAsync(["get", shared.stdout.trim()], { home, cwd: downloads })
        assert.equal(saved.status, 0, saved.stderr)
        assert.equal(readFileSync(join(downloads, saved.stdout.trim()), "utf8"), "long name\n")
      }
      assert.equal(readdirSync(downloads).length, times)
      assert.ok(readdirSync(downloads).includes(filename))
    }),
    { numRuns: 5, examples: [[`a.${"b".repeat(253)}`, 2]] },
  )
})

test("property: a chosen name is shared as given or refused before uploading", async () => {
  const chosenName = fc.oneof(awkwardName, fc.constantFrom(".", "..", "", "a/b", "../up", "./here"))
  await fc.assert(
    fc.asyncProperty(chosenName, async (name) => {
      const home = freshHome()
      const shared = await keepAsync([`--name=${name}`, "-"], { home, input: "named\n" })
      if (["", ".", ".."].includes(name)) {
        assert.equal(shared.status, 1)
        assert.match(shared.stderr, /--name needs a filename/)
        assert.equal((await keepAsync(["ls"], { home })).stdout, "")
        return
      }
      assert.equal(shared.status, 0, shared.stderr)
      const response = await fromNewAddress(`${shared.stdout.trim()}/raw`)
      assert.equal(await response.text(), "named\n")
      assert.equal(dispositionName(response.headers.get("content-disposition")), name)
    }),
    { numRuns: 30 },
  )
})

test("property: refused downloads leave a once-only file for its real download", async () => {
  const mistake = fc.constantFrom("missing key", "short key", "wrong key", "existing file", "missing directory")
  await fc.assert(
    fc.asyncProperty(fc.boolean(), mistake, async (encrypted, chosen) => {
      const home = freshHome()
      writeFileSync(join(home, "taken.txt"), "keep me\n")
      const args = encrypted ? ["-e", "--once", "-n", "secret.txt", "-"] : ["--once", "-n", "secret.txt", "-"]
      const shared = await keepAsync(args, { home, input: "only once\n" })
      assert.equal(shared.status, 0, shared.stderr)
      const link = shared.stdout.trim()
      const address = link.split("#")[0]
      if (chosen === "missing key" && !encrypted) return
      const attempt = {
        "missing key": [address, "-o", "-"],
        "short key": [`${address}#${randomBytes(8).toString("base64url")}`, "-o", "-"],
        "wrong key": [`${address}#${randomBytes(32).toString("base64url")}`, "-o", "-"],
        "existing file": [link, "-o", "taken.txt"],
        "missing directory": [link, "-o", "nowhere/secret.txt"],
      }[chosen]
      const result = await keepAsync(["get", ...attempt], { home })
      assert.equal(result.status, 1, `${chosen}: ${result.stdout}`)
      assert.equal(readFileSync(join(home, "taken.txt"), "utf8"), "keep me\n")
      const still = await fromNewAddress(`${address}/raw`, { method: "HEAD" })
      assert.equal(still.status, 200, `${chosen} used up the download: ${result.stderr}`)
    }),
    { numRuns: 10 },
  )
})

test("property: addresses in one IPv6 /64 share one lookup limit", async () => {
  const { link } = await share("shared limit")
  const group = fc.integer({ min: 0, max: 0xffff })
  const network = fc.tuple(group, group, group).map((groups) => ["2001", ...groups.map((value) => value.toString(16))])
  const host = fc.tuple(group, group, group, group, fc.constantFrom("full", "upper", "compressed"))
  const write = (prefix, [a, b, c, d, style]) => {
    const groups = [...prefix, ...[a, b, c, d].map((value) => value.toString(16))]
    if (style === "upper") return groups.join(":").toUpperCase()
    if (style === "compressed") return `${prefix.map((value) => value.padStart(4, "0")).join(":")}::${d.toString(16)}`
    return groups.join(":")
  }
  await fc.assert(
    fc.asyncProperty(network, fc.array(host, { minLength: 101, maxLength: 101 }), async (prefix, hosts) => {
      const statuses = []
      for (const chosen of hosts) {
        const response = await fetch(`${link}/raw`, { headers: { "cf-connecting-ip": write(prefix, chosen) } })
        await response.arrayBuffer()
        statuses.push(response.status)
      }
      assert.ok(!statuses.slice(0, 100).includes(429))
      assert.equal(statuses[100], 429)
      const neighbour = [...prefix.slice(0, 3), ((Number.parseInt(prefix[3], 16) + 1) % 0x10000).toString(16)]
      const elsewhere = await fetch(`${link}/raw`, { headers: { "cf-connecting-ip": `${neighbour.join(":")}::1` } })
      assert.equal(await elsewhere.text(), "shared limit")
    }),
    { numRuns: 2 },
  )
})

test("property: keep get without a link or code fails before downloading anything", async () => {
  const space = fc.array(fc.constantFrom(" ", "\t", "\n"), { maxLength: 3 }).map((pieces) => pieces.join(""))
  const blank = fc
    .tuple(space, fc.constantFrom("", "/", "//", "/ /"), space, fc.constantFrom("", "#", "#key=abc"))
    .map((pieces) => pieces.join(""))
  await fc.assert(
    fc.asyncProperty(blank, async (input) => {
      const home = freshHome()
      const before = readdirSync(home)
      const result = await keepAsync(["get", input], { home })
      assert.equal(result.status, 1)
      assert.match(result.stderr, /needs a link or code/)
      assert.deepEqual(readdirSync(home), before)
    }),
    { numRuns: 15, examples: [[""], ["/ /#"]] },
  )
})
