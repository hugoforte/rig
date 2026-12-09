// The VCS host port's registry (docs/adr/0006-providers-are-ports.md, "The host is a port
// too"). Each kind of host rig.json's `host.<org>` can name is one module here, and no host's
// URLs or calls are written outside this folder and its adapter.
//
// Every host is made by its module's `make({ adapter })`, where `adapter` is a getter for the
// module's adapter (bin/github.mjs for GitHub). Each answers these members:
//   kind, label          its name in rig.json, and in what rig says
//   cloneUrl(org, repo)  where a repo's mirror is cloned and fetched from
//   webRemote(remote)    a remote URL git spells over SSH as its web page; any other as it is
//   specOf(url)          the `owner/name` a repo's web URL names, or null for one it does not serve
//   prFromUrl(text)      { org, repo, number, url } of a pull request's URL, or null
//   prUrlShape           what a pull request's URL looks like, for a usage line
//   changelogUrl(repo, previousTag, tag)   the page listing what a release changed
//   auth()               'ok' | 'unauthenticated' | 'missing'; never throws
//   repo(org, name), repoExists(spec)       a repo and its visibility, or whether it exists
//   clone(spec, target), createRepo(spec, { source, description })   the data root's repo
//   prForBranch, prsOnto, prByNumber, prTimeline   pull requests found
//   createPr, editPr                        pull requests written
//   prReview, prReadiness, mergeQueue       review threads, readiness and the checks rollup
//   mergePr, mergeStack                     merges
//   stacks, linkStack, labels               stacks and labels
//   stackTool(command)   whether this machine's stack tool is installed and has `command`: a
//                        fact of the machine, not of any repo, so the core asks it of `host()`
//   pagesSite, putPage, commitExists        the Pages site a reading page is published to
// The calls carry the adapter's contract: what each answers, and which throw a TrackerError when
// the host could not say (bin/github.mjs's header). The one thing a host changes is the words:
// every state below reaches the core in rig's words, never the host's (DESIGN.md decision 244).
import { RigError } from '../errors.mjs'
import * as github from './github.mjs'

// rig's words for what a host says about a pull request. Each host maps its own words to these.
//   PR_STATES       a PR's `state`: open (drafts included, `draft` is a flag of its own),
//                   merged, or closed without merging
//   CHECKS_STATES   the head commit's checks, rolled up: passing, failing, or pending (still
//                   running, or required and not reported); null where none are set up
//   DECISIONS       the review decision a branch rule asks for: approved, changes-requested or
//                   review-required; null where no rule asks for one
//   MERGEABLE       whether the PR merges into its base cleanly: mergeable, conflicting, or
//                   unknown while the host is still working it out
// A review or readiness field the host says in a word with no rig word is null, and the answer's
// `unread` names the host's word by field: { checks: '…' }. It is absent when every word was read.
export const PR_STATES = Object.freeze(['open', 'merged', 'closed'])
export const CHECKS_STATES = Object.freeze(['passing', 'failing', 'pending'])
export const DECISIONS = Object.freeze(['approved', 'changes-requested', 'review-required'])
export const MERGEABLE = Object.freeze(['mergeable', 'conflicting', 'unknown'])

const MODULES = [github]

export const HOST_KINDS = MODULES.map(m => m.kind)

// The host of an org rig.json gives none, and of the data root's own repo: rig.json is read out
// of the data root, so it cannot name the host the data root is cloned from.
export const DEFAULT_HOST = { kind: github.kind }

// One host per kind, over the adapter getters `adapters` holds by kind.
export function hostPorts (adapters = {}) {
  return Object.fromEntries(MODULES.map(m => [m.kind, m.make({ adapter: adapters[m.kind] })]))
}

const isMap = hosts => !!hosts && typeof hosts === 'object' && !Array.isArray(hosts)

// Whether rig.json's `host` is absent or a map, so that each org's entry can be read on its own.
export const hostMapReadable = hosts => hosts === undefined || isMap(hosts)

// The key of rig.json's `host` map that names `org`, read without case as org names are.
const keyOf = (hosts, org) => (isMap(hosts) && org != null
  ? Object.keys(hosts).find(k => k.toLowerCase() === String(org).toLowerCase())
  : undefined)

// `host.<org>` from rig.json's `host` map, or the default.
export const hostConfigOf = (hosts, org) => {
  const key = keyOf(hosts, org)
  return key === undefined ? DEFAULT_HOST : hosts[key]
}

// What is wrong with the `host` map as a whole, as a sentence, or null: it maps orgs to
// `{ kind }`, so it is an object.
const mapProblem = hosts => (hostMapReadable(hosts) ? null
  : `host in rig.json is ${Array.isArray(hosts) ? 'a list' : hosts === null ? 'null' : `a ${typeof hosts}`}, not a map of org to { "kind": … }`)

// What is wrong with an org's `host.<org>`, as a sentence, or null. `kinds` are the hosts rig
// knows: every module here, unless a caller holds a registry of its own.
export function hostProblem (hosts, org, kinds = HOST_KINDS) {
  const whole = mapProblem(hosts)
  if (whole) return whole
  const key = keyOf(hosts, org)
  if (key === undefined) return null
  const config = hosts[key]
  if (!isMap(config) || !config.kind) return `host.${key} in rig.json has no "kind" (one of ${kinds.join(', ')})`
  if (!kinds.includes(config.kind)) return `host.${key} in rig.json names "${config.kind}", which is not a host rig knows (${kinds.join(', ')})`
  return null
}

// What is wrong with rig.json's `host` map beyond any one listed org's entry, as sentences: a map
// that is not one, a `kind` written where an org belongs, and an org the data root does not list.
export function hostMapProblems (hosts, orgs = []) {
  const whole = mapProblem(hosts)
  if (whole) return [whole]
  const listed = new Set(orgs.map(o => o.toLowerCase()))
  return Object.keys(hosts ?? {}).filter(k => !listed.has(k.toLowerCase())).map(k => (k === 'kind'
    ? 'host in rig.json has a "kind" of its own: it maps each org to its host, as host.<org>: { "kind": … }'
    : `host.${k} in rig.json is for an org rig.json does not list in "orgs", so nothing reads it`))
}

// The host an org's repos live on, of the registry `ports`, or a RigError naming what rig.json
// got wrong.
export function hostOf (ports, hosts, org) {
  const problem = hostProblem(hosts, org, Object.keys(ports))
  if (problem) throw new RigError(problem)
  return ports[hostConfigOf(hosts, org).kind]
}

// A remote URL as a page to link to. Credentials in an http(s) URL come out whatever the host,
// since the link goes into tracker and pull request bodies alike; every way git spells a known
// host's remote comes out as that page's URL.
export const webUrlOf = remote => MODULES.reduce((url, m) => m.webRemote(url),
  remote.replace(/\/+$/, '').replace(/\.git$/, '').replace(/^(https?:\/\/)[^/@]+@/, '$1'))

// The pull request a URL names, on whichever host serves it, or null.
export const prFromUrl = text => MODULES.map(m => m.prFromUrl(text)).find(Boolean) ?? null
