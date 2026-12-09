// What the trackers rig speaks to over HTTP (Linear, Jira's REST API) share: where a machine
// keeps their credentials, and how a synchronous rig makes a request.
//
// rig is synchronous throughout, and `fetch` is not, so a request is made by a node child
// (`requestViaNode`): the request goes down its stdin and the credentials in its environment, so
// neither reaches a command line that a process list would show. The child builds the
// Authorization header itself, so no header carrying a secret exists in this process either.
import path from 'node:path'

// The file a machine file's `keyFile` names, as a path: `~` is the home folder, and a relative
// path is read against `dir`, the machine file's folder, as the machine file's other paths are.
export function keyFilePath (named, { home, dir }) {
  if (typeof named !== 'string' || !named) return null
  return path.resolve(dir, named.replace(/^~(?=$|[\\/])/, home))
}

// A credential as rig uses it: trimmed, and empty while it is still the CHANGE_ME placeholder a
// secrets tool writes before the real value is placed, wherever it came from.
export function placed (value) {
  const v = String(value ?? '').trim()
  return v === 'CHANGE_ME' ? '' : v
}

// The value of `name` in a dotenv file's text, or null when the file has no such line or still
// holds the CHANGE_ME placeholder a secrets tool writes before the real value is placed.
export function dotenvValue (text, name) {
  // The value keeps its leading whitespace until the comment is cut, so `NAME= # note` is empty.
  const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=(.*)$`)
  for (const l of String(text).split(/\r?\n/)) {
    const m = line.exec(l)
    if (!m) continue
    // A quoted value is what the quotes hold; a bare one ends at a ` #` comment, as dotenv reads it.
    const quoted = /^\s*(['"])(.*?)\1/.exec(m[1])
    const value = (quoted ? quoted[2] : m[1].replace(/\s+#.*$/, '')).trim()
    return placed(value) || null
  }
  return null
}

// The child that makes one request. It reads `{ method, url, body }` from stdin, and from its
// environment RIG_HTTP_SCHEME and either RIG_HTTP_AUTH (`header`: the whole header value) or
// RIG_HTTP_USER and RIG_HTTP_SECRET (`basic`: Basic auth, encoded here). It answers `{ status, text }` or `{ error }` as one
// line of JSON. It follows no redirect: a 3xx is answered as `{ status, redirect }`, the Location
// it named, so the credentials never go anywhere but the URL rig chose, and a POST is never
// replayed as a GET.
const CHILD = `
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const { method, url, body } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const env = process.env
const auth = env.RIG_HTTP_SCHEME === 'basic'
  ? 'Basic ' + Buffer.from(env.RIG_HTTP_USER + ':' + env.RIG_HTTP_SECRET).toString('base64')
  : env.RIG_HTTP_AUTH
let answer
try {
  const r = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: auth },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
    redirect: 'manual',
  })
  answer = r.status >= 300 && r.status < 400
    ? { status: r.status, redirect: r.headers.get('location') || '(no Location)' }
    : { status: r.status, text: await r.text() }
} catch (e) { answer = { error: String(e?.cause?.message || e?.message || e) } }
process.stdout.write(JSON.stringify(answer))
`

const firstLine = s => (s || '').trim().split('\n')[0]

// A `request({ method, url, body }, auth)` over `exec`, which is spawnSync-shaped and runs node.
// `auth` is `{ header }` for a header value sent as it is, or `{ user, secret }` for Basic auth.
export function requestViaNode (exec) {
  return (req, auth) => {
    const env = auth.header !== undefined
      ? { RIG_HTTP_SCHEME: 'header', RIG_HTTP_AUTH: auth.header }
      : { RIG_HTTP_SCHEME: 'basic', RIG_HTTP_USER: auth.user, RIG_HTTP_SECRET: auth.secret }
    const r = exec(['--input-type=module', '-e', CHILD], { input: JSON.stringify(req), env, timeout: 45000 })
    if (r.error) return { error: r.error.message }
    try { return JSON.parse(r.stdout) } catch { return { error: firstLine(r.stderr) || `node exited ${r.status} with no answer` } }
  }
}
