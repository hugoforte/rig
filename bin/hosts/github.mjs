// GitHub as the VCS host, over bin/github.mjs's adapter: where a repo is cloned from, its
// visibility, its pull requests and how they are reviewed, checked and merged, its stacks and
// labels, its Pages site, and the web URLs rig writes into what it says. The GitHub Issues
// tracker (bin/providers/github.mjs) stands on the same adapter: one `gh`, two ports.
//
// The URL helpers need no adapter, so they are exported on their own as well as on the port:
// the registry (bin/hosts/index.mjs) asks every kind of host about a URL before any adapter is
// made, and bin/release.mjs writes its changelog link with no adapter at all.

// TrackerError and not the adapter's GithubError: importing bin/github.mjs here would load the
// adapter, and child_process with it, into bin/release.mjs, which needs only changelogUrl.
import { TrackerError } from '../errors.mjs'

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
// documents. The port adds one thing to them: the states they answer, in rig's words (below).
export const ADAPTER_CALLS = [
  'auth',
  'repo', 'repoExists', 'clone', 'createRepo',
  'prForBranch', 'prsOnto', 'prByNumber', 'prTimeline', 'createPr', 'editPr',
  'prReview', 'prReadiness', 'mergeQueue',
  'mergePr', 'mergeStack', 'stacks', 'stackTool', 'linkStack', 'labels',
  'pagesSite', 'putPage', 'commitExists',
]

// GitHub's words for a pull request's state, its checks, its review and whether it merges
// cleanly, each to rig's (bin/hosts/index.mjs, PR_STATES and the lists beside it). The core
// reads only rig's words, so a second host maps its own words here and nothing else changes.
//
// A draft is OPEN to GitHub, with `isDraft` beside it, so a draft is an open PR and `draft` stays
// the separate flag prReadiness answers. The checks are the head commit's rollup, whose states
// are GitHub's StatusState: a check run that ends NEUTRAL or SKIPPED is folded into the rollup as
// a success by GitHub itself, so it reaches rig as passing. EXPECTED is a required status no run
// has reported yet, so it is pending. No checks set up is not a state: it stays null.
export const PR_STATE_WORDS = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' }
export const CHECKS_WORDS = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' }
export const DECISION_WORDS = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes-requested', REVIEW_REQUIRED: 'review-required' }
export const MERGEABLE_WORDS = { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting', UNKNOWN: 'unknown' }

// One of GitHub's words in rig's, null for null, and undefined for a word the table lacks.
const word = (table, value) => (value === null || value === undefined ? null : table[value])

// A PR lookup throws when GitHub answers a state rig has no word for: a lookup that cannot be
// read is a failure, as one gh could not answer is (bin/github.mjs's header).
function prInWords (pr) {
  if (!pr) return pr
  const state = word(PR_STATE_WORDS, pr.state)
  if (state === undefined) throw new TrackerError(`GitHub answered a pull request state rig has no word for: ${pr.state} (PR #${pr.number})`)
  return { ...pr, state }
}

// In prReview and prReadiness, a field GitHub says in a word rig has none for is null, and
// `unread` names it with GitHub's word, so the core can say what it could not read. The rest
// of the answer is kept: one odd word must not cost the unresolved threads or the head.
function fieldsInWords (answer, tables) {
  if (!answer) return answer
  const out = { ...answer }
  const unread = {}
  for (const [field, table] of Object.entries(tables)) {
    const said = word(table, answer[field])
    if (said === undefined) unread[field] = answer[field]
    out[field] = said ?? null
  }
  return Object.keys(unread).length ? { ...out, unread } : out
}

const reviewInWords = review => fieldsInWords(review, { checks: CHECKS_WORDS })
const readinessInWords = ready => fieldsInWords(ready, { checks: CHECKS_WORDS, decision: DECISION_WORDS, mergeable: MERGEABLE_WORDS })

const IN_WORDS = { prForBranch: prInWords, prByNumber: prInWords, prReview: reviewInWords, prReadiness: readinessInWords }

// `adapter` is a getter, so `gh` is only reached by a command that asks the host something.
export function make ({ adapter } = {}) {
  const port = { kind, label: 'GitHub', cloneUrl, webRemote, specOf, prFromUrl, prUrlShape, changelogUrl }
  for (const call of ADAPTER_CALLS) {
    const inWords = IN_WORDS[call] ?? (answer => answer)
    port[call] = (...args) => inWords(adapter()[call](...args))
  }
  return port
}
