import skill from "../SKILL.md"
import { filePage, homePage, homeText, notFoundPage } from "./pages"
import { contentType, imageType, isText } from "./previews"

export interface Env {
  FILES: R2Bucket
  LOOKUPS: RateLimit
}

export interface StoredFile {
  id: string
  filename: string
  contentType: string
  size: number
  etag: string
  uploaded: Date
  encrypted: boolean
  once: boolean
  encryptedName?: string
  customMetadata?: Record<string, string>
  expires?: Date
  body?: ReadableStream
  range?: { offset: number; length: number }
}

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"
const ID_LENGTH = 8
const TOKEN_LENGTH = 32
const EXPIRY_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 }
const FILENAME_ESCAPES: Record<string, string> = { "'": "%27", "(": "%28", ")": "%29", "*": "%2A" }
let cachedHome: { origin: string; page?: string; text?: string } | undefined

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx)
    } catch (error) {
      console.error(error)
      const message = error instanceof Error ? error.message : "Something went wrong"
      return text(`${message}\n`, 500)
    }
  },
  async scheduled(_controller, env) {
    await deleteExpired(env)
  },
} satisfies ExportedHandler<Env>

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path: string[] = []
  for (const segment of url.pathname.split("/")) {
    if (!segment) {
      continue
    }
    try {
      path.push(decodeURIComponent(segment))
    } catch {
      return notFound(request)
    }
  }
  const method = request.method === "HEAD" ? "GET" : request.method

  if (path[0] === "api" && path[1] === "multipart") {
    return multipart(request, env, url, path.slice(2))
  }
  if (method === "GET" && path.length === 0) {
    return home(request, url)
  }
  if (method === "GET" && path.length === 1 && path[0] === "llms.txt") {
    return text(homeText(url.origin))
  }
  if (method === "GET" && path.length === 1 && path[0] === "SKILL.md") {
    return new Response(skill, { headers: { "content-type": "text/markdown; charset=utf-8" } })
  }
  if (method === "GET" && path.length === 1 && path[0] === "health") {
    return Response.json({ ok: true })
  }
  if (method === "GET" && path.length === 1 && path[0] === "robots.txt") {
    return text(`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`)
  }
  if (method === "GET" && path.length === 1 && path[0] === "sitemap.xml") {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${url.origin}/</loc></url></urlset>`, {
      headers: { "content-type": "application/xml; charset=utf-8" },
    })
  }
  if (method === "PUT" && path.length === 1) {
    return upload(request, env, url, path[0])
  }
  if (method === "GET" && path.length === 1) {
    return lookup(request, env, () => download(request, env, ctx, url, path[0], wantsHtml(request)))
  }
  if (method === "GET" && path.length === 2 && path[1] === "raw") {
    return lookup(request, env, () => download(request, env, ctx, url, path[0], false))
  }
  if (method === "GET" && path.length === 2 && path[1] === "preview") {
    return lookup(request, env, () => preview(request, env, path[0]))
  }
  if (method === "DELETE" && path.length === 1) {
    return lookup(request, env, () => remove(request, env, path[0]))
  }
  return notFound(request)
}

async function lookup(request: Request, env: Env, find: () => Promise<Response>): Promise<Response> {
  const address = request.headers.get("cf-connecting-ip")
  if (address) {
    const { success } = await env.LOOKUPS.limit({ key: lookupKey(address) })
    if (!success) {
      return new Response("Too many requests. Try again in a minute.\n", {
        status: 429,
        headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60" },
      })
    }
  }
  return find()
}

function lookupKey(address: string): string {
  if (!address.includes(":")) {
    return address
  }
  const [head, tail] = address.split("::")
  const headGroups = head ? head.split(":") : []
  const tailGroups = tail ? tail.split(":") : []
  const zeroGroups: string[] = []
  if (tail !== undefined) {
    for (let index = headGroups.length + tailGroups.length; index < 8; index++) {
      zeroGroups.push("0")
    }
  }
  const network = [...headGroups, ...zeroGroups, ...tailGroups].slice(0, 4)
  return `${network.map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`
}

function home(request: Request, url: URL): Response {
  const prefersPlainText = (request.headers.get("accept") ?? "").includes("text/markdown")
  const asPage = wantsHtml(request) && !prefersPlainText
  if (request.method === "HEAD") {
    return asPage ? html(request, "") : text("")
  }
  if (!cachedHome || cachedHome.origin !== url.origin) {
    cachedHome = { origin: url.origin }
  }
  if (asPage) {
    cachedHome.page ??= homePage(url.origin)
    return html(request, cachedHome.page)
  }
  cachedHome.text ??= homeText(url.origin)
  return text(cachedHome.text)
}

async function upload(request: Request, env: Env, url: URL, filename: string): Promise<Response> {
  const metadata = describe(request, filename)
  if (!metadata) {
    return invalidExpiry()
  }
  const id = randomString(ID_LENGTH)
  const stored = await env.FILES.put(id, await sizedBody(request), {
    customMetadata: metadata,
    onlyIf: new Headers({ "if-none-match": "*" }),
  })
  if (!stored) {
    return text("That code was just taken, upload again\n", 503)
  }
  return created(url, id, metadata.deleteToken, metadata.expiresAt)
}

async function multipart(request: Request, env: Env, url: URL, path: string[]): Promise<Response> {
  const uploadId = request.headers.get("x-upload-id") ?? ""

  if (request.method === "POST" && path.length === 0) {
    const id = await newId(env)
    const filename = url.searchParams.get("filename") || id
    const metadata = describe(request, filename)
    if (!metadata) {
      return invalidExpiry()
    }
    const upload = await env.FILES.createMultipartUpload(id, { customMetadata: metadata })
    return Response.json({ id, uploadId: upload.uploadId })
  }

  if (request.method === "PUT" && path.length === 2) {
    const upload = env.FILES.resumeMultipartUpload(path[0], uploadId)
    const part = await upload.uploadPart(Number(path[1]), await sizedBody(request))
    return Response.json(part)
  }

  if (request.method === "POST" && path.length === 1) {
    const { parts } = await request.json<{ parts: R2UploadedPart[] }>()
    const upload = env.FILES.resumeMultipartUpload(path[0], uploadId)
    await upload.complete(parts)
    const object = await env.FILES.head(path[0])
    const deleteToken = object?.customMetadata?.deleteToken
    if (!deleteToken) {
      return text("Upload delete token is missing\n", 500)
    }
    return created(url, path[0], deleteToken, object?.customMetadata?.expiresAt)
  }

  return notFound(request)
}

async function download(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  id: string,
  asPage: boolean,
): Promise<Response> {
  const range = asPage ? null : request.headers.get("range")
  let file: StoredFile | null
  try {
    file = await findFile(env, id, !asPage && request.method !== "HEAD", range ? request.headers : undefined)
  } catch (error) {
    if (range && error instanceof Error && error.message.includes("not satisfiable")) {
      return text("Range not satisfiable\n", 416)
    }
    throw error
  }
  if (!file) {
    return notFound(request)
  }
  if (asPage) {
    if (request.method === "HEAD") {
      return html(request, "")
    }
    let excerpt = ""
    if (!file.encrypted && !file.once && file.size > 0 && isText(file)) {
      const object = await env.FILES.get(id, { range: { offset: 0, length: 1024 } })
      if (object) {
        excerpt = (await object.text()).replace(/\s+/g, " ").trim().slice(0, 180)
      }
    }
    return html(request, filePage(file, url.origin, excerpt))
  }
  const temporary = file.once || file.expires
  const headers = new Headers({
    "content-type": file.contentType,
    "content-length": String(file.size),
    "content-disposition": attachment(file.filename),
    "cache-control": temporary ? "no-store" : "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
    "accept-ranges": "bytes",
  })
  if (!file.once) {
    headers.set("etag", file.etag)
  }
  if (file.encrypted) {
    headers.set("x-encrypted", "true")
  }
  if (file.encryptedName) {
    headers.set("x-encrypted-name", file.encryptedName)
  }
  let status = 200
  let length = file.size
  if (file.range) {
    const end = file.range.offset + file.range.length - 1
    status = 206
    length = file.range.length
    headers.set("content-length", String(length))
    headers.set("content-range", `bytes ${file.range.offset}-${end}/${file.size}`)
  }
  let body = file.body
  if (file.once && file.body) {
    let claimed: R2Object | null
    try {
      claimed = await env.FILES.put(id, randomString(TOKEN_LENGTH), {
        onlyIf: new Headers({ "if-match": file.etag }),
        customMetadata: { ...file.customMetadata, expiresAt: new Date().toISOString() },
      })
    } catch (error) {
      await file.body.cancel()
      throw error
    }
    if (!claimed) {
      await file.body.cancel()
      return notFound(request)
    }
    const stream = new FixedLengthStream(length)
    const streamed = file.body.pipeTo(stream.writable).catch(() => undefined)
    ctx.waitUntil(streamed.then(() => env.FILES.delete(id)))
    body = stream.readable
  }
  return new Response(body, { status, headers })
}

async function preview(request: Request, env: Env, id: string): Promise<Response> {
  const file = await findFile(env, id, request.method !== "HEAD")
  const type = file && imageType(file)
  if (!file || !type) {
    await file?.body?.cancel()
    return notFound(request)
  }
  return new Response(file.body, {
    headers: {
      "content-type": type,
      "content-length": String(file.size),
      "content-disposition": attachment(file.filename).replace(/^attachment/, "inline"),
      "cache-control": file.expires ? "no-store" : "private, max-age=300",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  })
}

async function remove(request: Request, env: Env, id: string): Promise<Response> {
  const object = await env.FILES.head(id)
  if (!object) {
    return text("Not found\n", 404)
  }
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
  if (!sameToken(token, object.customMetadata?.deleteToken)) {
    return text("Wrong delete token\n", 403)
  }
  await env.FILES.delete(id)
  return new Response(null, { status: 204 })
}

async function findFile(env: Env, id: string, withBody: boolean, range?: Headers): Promise<StoredFile | null> {
  if (withBody) {
    const object = await env.FILES.get(id, { range })
    if (!object) {
      return null
    }
    if (isExpired(object)) {
      await object.body.cancel()
      return null
    }
    const file = fileFrom(id, object)
    file.body = object.body
    file.range = range ? byteRange(object) : undefined
    return file
  }
  const object = await env.FILES.head(id)
  if (!object || isExpired(object)) {
    return null
  }
  return fileFrom(id, object)
}

function byteRange(object: R2ObjectBody): { offset: number; length: number } | undefined {
  const range = object.range
  if (!range) {
    return undefined
  }
  if ("suffix" in range) {
    const length = Math.min(range.suffix, object.size)
    return { offset: object.size - length, length }
  }
  const offset = range.offset ?? 0
  return { offset, length: range.length ?? object.size - offset }
}

async function deleteExpired(env: Env): Promise<void> {
  let cursor: string | undefined
  do {
    const listed = await env.FILES.list({ cursor, include: ["customMetadata"] })
    const expired: string[] = []
    for (const object of listed.objects) {
      if (isExpired(object)) {
        expired.push(object.key)
      }
    }
    if (expired.length > 0) {
      await env.FILES.delete(expired)
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
}

function isExpired(object: R2Object): boolean {
  const expiresAt = object.customMetadata?.expiresAt
  return expiresAt !== undefined && Date.parse(expiresAt) <= Date.now()
}

function fileFrom(id: string, object: R2Object): StoredFile {
  const metadata = object.customMetadata ?? {}
  let uploaded = object.uploaded
  if (metadata.createdAt) {
    uploaded = new Date(metadata.createdAt)
  }
  return {
    id,
    filename: metadata.filename || id,
    contentType: contentType(metadata.filename || id, metadata.contentType),
    size: object.size,
    etag: object.httpEtag,
    uploaded,
    encrypted: metadata.encrypted === "true",
    once: metadata.once === "true",
    encryptedName: metadata.encryptedName,
    customMetadata: object.customMetadata,
    expires: metadata.expiresAt ? new Date(metadata.expiresAt) : undefined,
  }
}

function describe(request: Request, filename: string): Record<string, string> | null {
  const metadata: Record<string, string> = {
    filename,
    contentType: contentType(filename, request.headers.get("content-type") ?? undefined),
    deleteToken: randomString(TOKEN_LENGTH),
  }
  if (request.headers.get("x-encrypted") === "true") {
    metadata.encrypted = "true"
    const encryptedName = request.headers.get("x-encrypted-name")
    if (encryptedName) {
      metadata.encryptedName = encryptedName
    }
  }
  if (request.headers.get("x-once") === "true") {
    metadata.once = "true"
  }
  const expires = request.headers.get("x-expires")?.trim()
  if (expires === "once") {
    metadata.once = "true"
  } else if (expires !== undefined) {
    const match = expires.match(/^([1-9]\d{0,5})([mhd])$/)
    if (!match) {
      return null
    }
    metadata.expiresAt = new Date(Date.now() + Number(match[1]) * EXPIRY_UNITS[match[2]]).toISOString()
  }
  return metadata
}

function invalidExpiry(): Response {
  return text("Expiry must be a number of minutes, hours or days, like 30m, 12h or 7d, or once\n", 400)
}

async function sizedBody(request: Request): Promise<ReadableStream | ArrayBuffer> {
  if (request.body && request.headers.has("content-length")) {
    return request.body
  }
  return request.arrayBuffer()
}

async function newId(env: Env): Promise<string> {
  while (true) {
    const id = randomString(ID_LENGTH)
    const existing = await env.FILES.head(id)
    if (!existing) {
      return id
    }
  }
}

function randomString(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  let value = ""
  for (const byte of bytes) {
    value += ALPHABET[byte % ALPHABET.length]
  }
  return value
}

function sameToken(given: string, expected: string | undefined): boolean {
  if (!expected || given.length !== expected.length) {
    return false
  }
  const encoder = new TextEncoder()
  return crypto.subtle.timingSafeEqual(encoder.encode(given), encoder.encode(expected))
}

function created(url: URL, id: string, deleteToken: string, expiresAt?: string): Response {
  const link = `${url.origin}/${id}`
  const headers = new Headers({
    "content-type": "text/plain; charset=utf-8",
    location: link,
    "x-delete-token": deleteToken,
  })
  if (expiresAt) {
    headers.set("x-expires-at", expiresAt)
  }
  return new Response(`${link}\n`, { status: 201, headers })
}

function attachment(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_")
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) => FILENAME_ESCAPES[character])
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

function wantsHtml(request: Request): boolean {
  const crawler = /WhatsApp|facebookexternalhit|Facebot|meta-externalagent|meta-externalfetcher|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|Googlebot|bingbot/i
  return (request.headers.get("accept") ?? "").includes("text/html") || crawler.test(request.headers.get("user-agent") ?? "")
}

function notFound(request: Request): Response {
  if (wantsHtml(request)) {
    return html(request, request.method === "HEAD" ? "" : notFoundPage(), 404)
  }
  const guide = new URL("/llms.txt", request.url)
  return text(`Not found. A shared file may have expired, been deleted, or already been downloaded once; ask whoever shared it. How to use keep: ${guide}\n`, 404)
}

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

function html(request: Request, body: string, status = 200): Response {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-transform",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    vary: "accept-encoding",
  })
  // no-transform also stops Cloudflare compressing pages, so compress them here.
  // Cloudflare rewrites the accept-encoding header; the client's own value is in request.cf.
  const accepted = String(request.cf?.clientAcceptEncoding ?? "")
  if (body === "" || !/(?:^|,)\s*gzip\s*(?:,|$)/i.test(accepted)) {
    return new Response(body, { status, headers })
  }
  headers.set("content-encoding", "gzip")
  const compressed = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Response(compressed, { status, headers, encodeBody: "manual" })
}
