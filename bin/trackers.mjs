// Which tracker holds a ticket.
//
// A key's shape cannot say where it lives: `ABC-123` is a Jira key and a Linear key alike, and
// reading it as Jira's sent a Linear ticket to twg. The org's tracker in rig.json says, so
// routing reads that. Only a key that names its own place (`owner/repo#n` names its repo) is
// routed by its shape alone.
//
// How rig speaks to each kind of tracker is that kind's provider, in bin/providers/.
import { ownersOf, claimOf } from './providers/index.mjs'

export { isProjectKey, isGithubKey } from './providers/keys.mjs'

// The tracker that holds `key`, from rig.json's `tracker` map and the orgs the ticket's work
// belongs to:
//   { kind }                                   a key that names its own place (owner/repo#n)
//   { kind, org, config }                       the org's tracker that holds it
//   { kind: 'none' | 'ambiguous' | 'unknown', reason }   nothing to tell, and why
//
// A `PROJ-123` key goes, in order:
//   1. to the org whose tracker claims its prefix (a Jira `project`, a Linear `team`), whichever
//      orgs the work has; where two kinds claim it, to the claim the work's own org makes;
//   2. to the one kind of tracker the work's orgs keep;
//   3. when they keep none, to the one kind the data root keeps, which is where `rig new --key`
//      fetched it from before the work had repos.
// Two kinds that could hold it are not guessed between.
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

  let claims = entries.filter(([, t]) => claimOf(t) === prefix)
  if (kindsOf(claims).length > 1 && kindsOf(claims.filter(inWork)).length === 1) claims = claims.filter(inWork)
  if (claims.length) {
    return kindsOf(claims).length === 1 ? route(claims[0])
      : { kind: 'ambiguous', reason: `${who(claims)} both claim ${prefix}; give the work a repo in one of those orgs, or the prefix to one of them only` }
  }
  for (const held of [entries.filter(inWork), entries]) {
    const kinds = kindsOf(held)
    if (kinds.length === 1) return route(held[0])
    if (kinds.length > 1) return { kind: 'ambiguous', reason: `${who(held)} could each hold it; give one of them "${prefix}" as its project or team in rig.json` }
  }
  const kept = orgs.length ? orgs.map(org => `${org}: ${trackers?.[org]?.kind || 'no tracker'}`).join(', ') : 'no org'
  return { kind: 'none', reason: `no tracker in rig.json holds it (${kept})` }
}
