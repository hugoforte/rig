// Ticket transitions an org opts into (docs/adr/0007-opt-in-ticket-transitions.md): what
// `tracker.<org>.transitions` may say, the path it maps a moment to, where a ticket stands against
// the whole map, and the walk along a path that every tracker with a transition graph shares.
// Pure: the tracker's reads and moves are passed in.
import { TrackerError } from '../errors.mjs'

// rig's moments, in the order a work meets them: `rig new` or `rig ticket` binds a ticket,
// `rig pr` opens the work's PR, `rig close` finds every PR merged.
export const MOMENTS = ['started', 'prOpened', 'landed']

// Each moment as a footer says it.
const WHEN = { started: 'when a work starts on it', prOpened: 'when its pull request opens', landed: 'when the work lands' }

const isState = s => typeof s === 'string' && s.trim() !== ''
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

// What `transitions` gets wrong, as sentences. `can` is whether the provider moves tickets at all;
// one that cannot has every map refused, so a map is never silently ignored.
export function transitionProblems (config, org, { can, label }) {
  const map = config?.transitions
  if (map === undefined) return []
  if (!can) return [`tracker for ${org} is ${label}, and rig moves no ${label} ticket: remove "transitions" from rig.json`]
  if (map === null || typeof map !== 'object' || Array.isArray(map)) {
    return [`tracker for ${org} has "transitions" in rig.json that is not an object of moments (${MOMENTS.join(', ')}) to states`]
  }
  const problems = []
  for (const [moment, target] of Object.entries(map)) {
    if (!MOMENTS.includes(moment)) {
      problems.push(`tracker for ${org} has transitions.${moment} in rig.json, which is not a moment rig knows: ${MOMENTS.join(', ')}`)
    } else if (Array.isArray(target) ? !target.length || !target.every(isState) : !isState(target)) {
      problems.push(`tracker for ${org} has transitions.${moment} in rig.json that is not a state name or a list of them, such as "In Progress" or ["To Do", "In Progress"]`)
    } else {
      // A path that names a state twice walks in a circle, and which of the two the ticket is at
      // cannot be told.
      const path = [target].flat().map(s => s.trim())
      const twice = path.find((s, i) => path.findIndex(t => same(t, s)) !== i)
      if (twice) problems.push(`tracker for ${org} has transitions.${moment} in rig.json that names "${twice}" twice: a path names each state once`)
    }
  }
  if (problems.length) return problems
  // rig moves forward only, so a path that passes through the state a later moment ends in would
  // take a ticket already there backwards.
  const valid = { transitions: map }
  for (const [e, earlier] of MOMENTS.entries()) {
    const path = transitionPath(valid, earlier)
    if (!path) continue
    for (const later of MOMENTS.slice(e + 1)) {
      const target = transitionPath(valid, later)?.at(-1)
      if (target === undefined) continue
      const passed = path.slice(0, -1).find(s => same(s, target))
      if (passed) {
        problems.push(`tracker for ${org} has transitions.${earlier} in rig.json that passes "${passed}" before "${path.at(-1)}", but transitions.${later}, a later moment, ends in "${target}": an earlier path stops before a later moment's state`)
      }
    }
  }
  return problems
}

// The path `config` maps `moment` to: a list of state names, the last the one the ticket ends in.
// Null when the moment is not mapped.
export function transitionPath (config, moment) {
  const target = config?.transitions?.[moment]
  if (target === undefined || target === null) return null
  return (Array.isArray(target) ? target : [target]).map(s => String(s).trim())
}

// The moments `config` maps, in order.
export const mappedMoments = config => MOMENTS.filter(m => transitionPath(config, m))

// The map as doctor says it: `started -> In Progress, landed -> To Do > Done`. Null when unset.
export function describeTransitions (config) {
  const map = config?.transitions
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null
  const said = MOMENTS.filter(m => map[m] !== undefined).map(m => `${m} -> ${[map[m]].flat().join(' > ')}`)
  return said.length ? said.join(', ') : null
}

// When the org has rig move a ticket, as a footer's clause: "when a work starts on it, when its
// pull request opens and when the work lands". Null for an org that maps no moment.
export function movesWhen (config) {
  const said = mappedMoments(config).map(m => WHEN[m])
  return said.length > 1 ? `${said.slice(0, -1).join(', ')} and ${said.at(-1)}` : said[0] ?? null
}

// Where a ticket in `current` ({ name, initial }, `initial` when the tracker counts the status as
// not yet started) stands against `moment`'s path, which `config` maps. rig moves forward only,
// along a path the org named, so a ticket a person or the tracker's automation took further is
// left where it is:
// - in the path's last state: `{ already: true }`;
// - in an earlier state of the path: `{ remaining }`, the states after it, unless a later moment
//   ends in that state, which makes it past;
// - on the path of this moment or a later one, at or past the target there, or on a later path
//   that does not hold the target at all: `{ stays }`, the line that says it is past;
// - in a state another mapped path names, before the target: `{ remaining }`, the whole path;
// - in a state no mapped path names: the whole path when the status is an initial one, and
//   `{ stays }` otherwise, since a ticket in a state the org never mapped is somewhere rig was
//   not told about.
export function planTransition (key, config, moment, current) {
  const path = transitionPath(config, moment)
  const last = path.at(-1)
  const at = current.name
  if (same(at, last)) return { already: true }
  const past = `${key} is past ${last} (${at}), not moved`
  const later = MOMENTS.slice(MOMENTS.indexOf(moment) + 1)
  const here = path.findIndex(s => same(s, at))
  if (here >= 0) {
    // A map transitionProblems refuses can still be in rig.json: a ticket where a later moment
    // ends stays, even though this path passes through it.
    if (later.some(m => same(transitionPath(config, m)?.at(-1) ?? '', at))) return { stays: past }
    return { remaining: path.slice(here + 1) }
  }
  for (const m of later) {
    const other = transitionPath(config, m)
    if (!other) continue
    const i = other.findIndex(s => same(s, at))
    if (i < 0) continue
    const target = other.findIndex(s => same(s, last))
    if (target < 0 || i >= target) return { stays: past }
  }
  const named = mappedMoments(config).some(m => transitionPath(config, m).some(s => same(s, at)))
  if (named || current.initial) return { remaining: path }
  return { stays: `${key} is in ${at}, which no transitions path in rig.json names and which is not a starting state, not moved` }
}

// Walks a ticket along `moment`'s path from the status it is in, as `planTransition` places it.
// `status()` answers { name, initial }; `offered()` the transitions the tracker offers from it, as
// [{ id, to }] with `to` the status a transition leads to; `move(t)` takes one of them. Each step
// is to the next state on the path, which the tracker must offer: a walk never jumps past a state
// the org named. A step it does not offer is a TrackerError naming where the ticket is and what it
// could reach. Answers { from, to, hops, stays }: the status it was in, the one it is in, each it
// moved to, and, where it was left alone or someone else moved it during the walk, the line that
// says so.
export function walkTransitions (key, config, moment, { status, offered, move }) {
  const current = status()
  const from = current.name
  const plan = planTransition(key, config, moment, current)
  if (plan.already) return { from, to: from, hops: [] }
  if (plan.stays) return { from, to: from, hops: [], stays: plan.stays }
  let at = from
  const hops = []
  for (const next of plan.remaining) {
    const options = offered()
    // Every hop, the first too, reads the status again once the offered transitions are in and
    // before it moves: a ticket a person or the tracker's automation moved meanwhile is left where
    // it went, since what Jira offers from there may lead back. The read narrows the race; the
    // tracker offers no move conditional on a status.
    const now = status().name
    if (!same(now, at)) return { from, to: now, hops, stays: `${key} went to ${now} while rig moved it, after ${at}, so rig stopped there` }
    const t = options.find(o => same(o.to, next))
    if (!t) {
      const can = [...new Set(options.map(o => o.to))]
      throw new TrackerError(`${key} is in "${at}", and no transition from there leads to "${next}"` +
        ` (it can go to ${can.length ? can.map(s => `"${s}"`).join(', ') : 'nothing'})${hops.length ? `; it moved to ${hops.map(s => `"${s}"`).join(', then ')} first` : ''}`)
    }
    move(t)
    at = t.to
    hops.push(t.to)
  }
  return { from, to: at, hops }
}
