// GitHub as the VCS host, over bin/github.mjs's adapter: where a repo is cloned from, its
// visibility, its pull requests and how they are reviewed, checked and merged, its stacks and
// labels, its Pages site, and the web URLs rig writes into what it says. The GitHub Issues
// tracker (bin/providers/github.mjs) stands on the same adapter: one `gh`, two ports.
//
// The URL helpers need no adapter, so they are exported on their own as well as on the port:
// the registry (bin/hosts/index.mjs) asks every kind of host about a URL before any adapter is
// made, and bin/release.mjs writes its changelog link with no adapter at all.

export const kind = 'github'

const WEB = 'https://github.com'

// Where a repo's mirror is cloned and fetched from.
export const cloneUrl = (org, repo) => `${WEB}/${org}/${repo}.git`

// A remote git spells over SSH (scp-style or `ssh://`) as the page it is on; any other URL as it is.
export const webRemote = remote => remote.replace(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/, `${WEB}/`)

// The `owner/name` a repo's web URL names, or null for a URL this host does not serve.
export const specOf = url => /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(url ?? '')?.[1] ?? null

// The org, repo and number of a pull request's URL, or null for anything else.
export function prFromUrl (text) {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/.exec(text)
  return m ? { org: m[1], repo: m[2], number: Number(m[3]), url: `${WEB}/${m[1]}/${m[2]}/pull/${m[3]}` } : null
}

// What a pull request's URL looks like, for a usage line.
export const prUrlShape = `${WEB}/<org>/<repo>/pull/<n>`

// The page that lists what a release changed: the compare view from the release before, or the
// tag's history for a first release.
export const changelogUrl = (repo, previousTag, tag) => (previousTag
  ? `${WEB}/${repo}/compare/${previousTag}...${tag}`
  : `${WEB}/${repo}/commits/${tag}`)

// The adapter calls the core makes, each answered by bin/github.mjs's adapter as its header
// documents. The port adds nothing to them: it is the boundary they are reached through.
export const ADAPTER_CALLS = [
  'auth',
  'repo', 'repoExists', 'clone', 'createRepo',
  'prForBranch', 'prsOnto', 'prByNumber', 'prTimeline', 'createPr', 'editPr',
  'prReview', 'prReadiness', 'mergeQueue',
  'mergePr', 'mergeStack', 'stacks', 'stackTool', 'linkStack', 'labels',
  'pagesSite', 'putPage', 'commitExists',
]

// `adapter` is a getter, so `gh` is only reached by a command that asks the host something.
export function make ({ adapter } = {}) {
  const port = { kind, label: 'GitHub', cloneUrl, webRemote, specOf, prFromUrl, prUrlShape, changelogUrl }
  for (const call of ADAPTER_CALLS) port[call] = (...args) => adapter()[call](...args)
  return port
}
