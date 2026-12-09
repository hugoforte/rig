// The tracker port's registry (docs/adr/0006-providers-are-ports.md). Each kind of tracker
// rig.json can name is one module here, and no tracker kind is named outside this folder.
//
// Every provider is made by its module's `make({ adapter })`, where `adapter` is a getter for
// the module's adapter in bin/github.mjs, bin/jira.mjs or bin/linear.mjs, so an adapter is only
// made for a tracker some ticket is actually in. Each answers these members; the ones marked
// optional are present only where the note says:
//   kind, label          its name in rig.json, and in what rig says
//   can                  { fetch, create, comment, close, transition, fields, parent }
//   footer               optional: where it comments and does not close, the line a comment ends with
//                        for an org that maps no transitions
//   noun                 optional, beside `footer`: what the lines rig writes on a ticket call it
//   sameKey(a, b)        optional: whether two keys it owns name one ticket, where that is not `===`
//   flagUsage, parseFlag(org, arg, via)   its part of `rig init --tracker org=<kind>[+via][:arg]`
//   configProblems(config, org, { create })   what `tracker.<org>` lacks, as sentences
//   claims(config)       the key prefix that org's config claims, or null
//   owns(key)            whether a key has this tracker's shape
//   placeOf(key)         where a key that names its own place lives (owner/repo), or null
//   linkScope(key)       whose visibility decides whether a body may link the context doc;
//                        null where the link is always written
//   ignoredOptions({ fields, parent })   the warnings for create options it does not take
//   previewCreate(input) optional, where `can.create`: the lines `rig new --ticket --dry-run` prints
//   prepareCreate(input) optional, where `can.create`: { doing, send }, every lookup made and
//                        nothing written until `send()`
//   create(input)        optional, where `can.create`: the new key
//   fetch(key, route), comment(key, body, route), close(key)   optional, each where `can` says so
//   transition(key, moment, route)   optional, where `can.transition`: moves the ticket forward
//                        along the path `route.config.transitions` maps `moment` to
//                        (transitions.mjs, ADR 0007), and answers { from, to, hops, stays },
//                        `stays` the line where it was past the path and left alone; a state
//                        it cannot reach is a TrackerError naming where the ticket is
//   A map's problems are `transitionProblems`' to say, for doctor and before each move, and
//   never block a create, a fetch or a comment.
//   vias                 optional: the ways in an org may choose with `tracker.<org>.via`, the
//                        first the default; `--tracker org=<kind>+<via>:arg` picks one
//   via(config)          optional: the tool or API an org's config reaches it through, for
//                        doctor's line
//   check(config, org)   optional, where it reaches a tool or key: { ok, tool, line, fix } as
//                        data, `fix` set when not ok; asked once per way in (and per site), so
//                        once per run however many orgs share it
// Providers return data and throw TrackerError or RigError; printing is bin/rig.mjs's.
import { RigError } from '../errors.mjs'
import * as github from './github.mjs'
import * as jira from './jira.mjs'
import * as linear from './linear.mjs'
import * as none from './none.mjs'

export { transitionPath, describeTransitions, transitionProblems, movesWhen, MOMENTS } from './transitions.mjs'

const MODULES = [github, jira, linear, none]

// Made with no adapter: what a provider answers from a key or a rig.json entry alone.
const STATIC = MODULES.map(m => m.make())
const providerOf = kind => STATIC.find(p => p.kind === kind) || null

// One provider per kind, over the adapter getters `adapters` holds by kind.
export function trackerProviders (adapters = {}) {
  return Object.fromEntries(MODULES.map(m => [m.kind, m.make({ adapter: adapters[m.kind] })]))
}

// The providers whose shape a key has.
export const ownersOf = key => STATIC.filter(p => p.owns(key))

// Whether `key` is any tracker's ticket key.
export const isTicketKey = key => ownersOf(key).length > 0

// Where a key that names its own place lives (`owner/repo` for `owner/repo#n`), or null for a
// key rig.json's trackers place.
export const placeOfKey = key => ownersOf(key).map(p => p.placeOf(key)).find(Boolean) ?? null

// A ticket key rig.json's trackers place, rather than one naming its own place. Only these are
// safe in a branch name, and only these are fetched by `rig new --key`.
export const routesByOrg = key => isTicketKey(key) && !placeOfKey(key)

// Whether two keys name one ticket, by the rule of the tracker that owns both.
export function sameTicket (a, b) {
  const p = STATIC.find(p => p.sameKey && p.owns(a) && p.owns(b))
  return p ? p.sameKey(a, b) : a === b
}

// Whether an org's tracker in rig.json can hold a ticket at all. Any kind but `none` can, an
// unknown kind included: refusing that one is the caller's, with the org named.
export const holdsTickets = config => !!(config && config.kind && config.kind !== none.kind)

// The prefix the org's tracker claims, for routing.
export const claimOf = config => providerOf(config.kind)?.claims(config) ?? null

// An org's tracker entry once `--tracker` has been given again: the flag's keys win, and the keys
// it does not say (type, fields, board, transitions) are kept, so re-running `rig init` to change
// the way in loses nothing. Another kind is another tracker, and nothing of the old entry means
// anything to it, so it starts afresh.
export const mergeTrackerEntry = (prev, parsed) => (prev && prev.kind === parsed.kind ? { ...prev, ...parsed } : parsed)

// `--tracker org=github:owner/repo,org2=jira:PROJ,org3=linear:ABC,org4=none` -> the rig.json
// shape. Each kind reads its own argument.
export function parseTrackerFlag (spec) {
  const usage = STATIC.map(p => p.flagUsage)
  const shape = new RegExp(`^([^=:]+)=(${STATIC.map(p => p.kind).join('|')})(?:\\+([a-z]+))?(?::(.+))?$`)
  const out = {}
  for (const part of spec.split(',').map(s => s.trim()).filter(Boolean)) {
    const m = shape.exec(part)
    if (!m) throw new RigError(`--tracker: cannot read "${part}" (want ${usage.slice(0, -1).join(', ')}, or ${usage.at(-1)})`)
    const [, org, kind, via, arg] = m
    const p = providerOf(kind)
    if (via !== undefined && !p.vias?.includes(via)) {
      throw new RigError(`--tracker: ${org}=${kind}+${via}: ${p.vias ? `${p.label} is reached through ${p.vias.join(' or ')}` : `${p.label} has one way in, so it takes no +`}`)
    }
    out[org] = p.parseFlag(org, arg, via)
  }
  return out
}
