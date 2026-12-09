// Which tracker holds a ticket.
//
// A key's shape cannot say where it lives: `ABC-123` is a Jira key and a Linear key alike, and
// reading it as Jira's sent a Linear ticket to twg. The org's tracker in rig.json says, so
// routing reads that. Only a key that names its own place (`owner/repo#n` names its repo) is
// routed by its shape alone.
//
// How rig speaks to each kind of tracker is that kind's provider, in bin/providers/.
import { ownersOf, claimOf, routesByOrg } from './providers/index.mjs'

export { isProjectKey, isGithubKey } from './providers/keys.mjs'

// The tracker that holds `key`, from rig.json's `tracker` map and the orgs the ticket's work
// belongs to:
//   { kind }                                   a key that names its own place (owner/repo#n)
//   { kind, org, config }                       the org's tracker that holds it
//   { kind: 'none' | 'ambiguous' | 'unknown', reason }   nothing to tell, and why
//
// A `PROJ-123` key goes, in order:
//   1. to the org whose tracker claims its prefix (a Jira `project`, a Linear `team`), whichever
//      orgs the work has; where two orgs claim it, of one kind or two, to the one claim the
//      work's own orgs make;
//   2. to the one kind of tracker the work's orgs keep;
//   3. when they keep none, to the one kind the data root keeps, which is where `rig new --key`
//      fetched it from before the work had repos.
// Two claims, or two kinds that could hold it, are not guessed between.
export function trackerOfKey (trackers, key, orgs) {
  const owners = ownersOf(key)
  if (!owners.length) return { kind: 'unknown', reason: `"${key}" is neither PROJ-123 nor owner/repo#n` }
  const placed = owners.find(p => p.placeOf(key))
  if (placed) return { kind: placed.kind }
  const prefix = key.slice(0, key.indexOf('-'))
  const kinds = owners.map(p => p.kind)
  const entries = Object.entries(trackers || {}).filter(([, t]) => t && kinds.includes(t.kind))
  const inWork = ([org]) => orgs.includes(org)
  const kindsOf = held => [...new Set(held.map(([, t]) => t.kind))]
  const who = held => held.map(([org, t]) => `${org} (${t.kind})`).join(' and ')
  const route = ([org, config]) => ({ kind: config.kind, org, config })

  // Two claims of one kind are no more one place than two of different kinds: two Jira sites can
  // each have the project. The one claim the work's own orgs make is the answer, and else none is.
  const claims = entries.filter(([, t]) => claimOf(t) === prefix)
  const ours = claims.filter(inWork)
  if (claims.length === 1) return route(claims[0])
  if (ours.length === 1) return route(ours[0])
  if (claims.length) {
    return { kind: 'ambiguous', reason: `${who(claims)} both claim ${prefix}; give the work a repo in one of those orgs, or the prefix to one of them only` }
  }
  for (const held of [entries.filter(inWork), entries]) {
    const kinds = kindsOf(held)
    if (kinds.length === 1) return route(held[0])
    if (kinds.length > 1) return { kind: 'ambiguous', reason: `${who(held)} could each hold it; give one of them "${prefix}" as its project or team in rig.json` }
  }
  const kept = orgs.length ? orgs.map(org => `${org}: ${trackers?.[org]?.kind || 'no tracker'}`).join(', ') : 'no org'
  return { kind: 'none', reason: `no tracker in rig.json holds it (${kept})` }
}

// How long after its close a work's keys are still news to `rig doctor`.
export const RECENT_UNTRACKED_DAYS = 30

// The works of one data root that are in `org` and carry a PREFIX-n key no tracker in that root's
// rig.json holds, routed as a close would route it (`trackers` is the root's whole `tracker`
// map): { count, example } with one such key to name, or null when none do. `works` are
// [{ orgs, tickets, closedAt }], `tickets` every key the work and its stages carry; a work with
// no repo yet is in every one of `rootOrgs`. A work closed more than RECENT_UNTRACKED_DAYS before
// `now` (ms) is left out.
export function untrackedKeys (org, { trackers, works, rootOrgs, now }) {
  const recent = w => !w.closedAt || now - Date.parse(w.closedAt) < RECENT_UNTRACKED_DAYS * 86400000
  const keyed = works.filter(recent)
    .map(w => ({ tickets: w.tickets, orgs: w.orgs.length ? w.orgs : rootOrgs }))
    .filter(w => w.orgs.includes(org))
    .map(w => w.tickets.filter(routesByOrg).find(k => trackerOfKey(trackers, k, w.orgs).kind === 'none'))
    .filter(Boolean)
  return keyed.length ? { count: keyed.length, example: keyed[0] } : null
}
