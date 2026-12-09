// Ticket transitions an org opts into (docs/adr/0007-opt-in-ticket-transitions.md): what
// `tracker.<org>.transitions` may say, the path it maps a moment to, and the walk along that
// path that every tracker with a transition graph shares. Pure: the tracker's reads and moves are
// passed in.
import { TrackerError } from '../errors.mjs'

// rig's moments, in the order a work meets them: `rig new` binds a ticket, `rig pr` opens the
// work's PR, `rig close` finds every PR merged.
export const MOMENTS = ['started', 'prOpened', 'landed']

const isState = s => typeof s === 'string' && s.trim() !== ''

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

// The map as doctor says it: `started -> In Progress, landed -> To Do > Done`. Null when unset.
export function describeTransitions (config) {
  const map = config?.transitions
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null
  const said = MOMENTS.filter(m => map[m] !== undefined).map(m => `${m} -> ${[map[m]].flat().join(' > ')}`)
  return said.length ? said.join(', ') : null
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()

// Walks a ticket along `path` from the status it is in. `status()` answers that status by name;
// `offered()` the transitions the tracker offers from it, as [{ id, to }] with `to` the status a
// transition leads to; `move(t)` takes one of them. At the last state already, nothing moves.
// Otherwise the walk starts after the current status where the path holds it, and from the
// path's start where it does not, and takes at each step the first remaining state on the path
// the tracker offers, so a hop the ticket has already passed is skipped. A step with none of them
// offered is a TrackerError naming where the ticket is and what it could reach.
// Answers { from, to, hops }: the status it was in, the one it is in, and each it moved to.
export function walkTransitions (key, path, { status, offered, move }) {
  const from = status()
  const last = path.at(-1)
  if (same(from, last)) return { from, to: from, hops: [] }
  let remaining = path.slice(path.findIndex(s => same(s, from)) + 1)
  let at = from
  const hops = []
  while (remaining.length) {
    const options = offered()
    const i = remaining.findIndex(s => options.some(o => same(o.to, s)))
    if (i < 0) {
      const can = [...new Set(options.map(o => o.to))]
      throw new TrackerError(`${key} is in "${at}", and no transition from there leads to ${remaining.map(s => `"${s}"`).join(' or ')}` +
        ` (it can go to ${can.length ? can.map(s => `"${s}"`).join(', ') : 'nothing'})${hops.length ? `; it moved to ${hops.map(s => `"${s}"`).join(', then ')} first` : ''}`)
    }
    const t = options.find(o => same(o.to, remaining[i]))
    move(t)
    at = t.to
    hops.push(t.to)
    remaining = remaining.slice(i + 1)
  }
  return { from, to: at, hops }
}
