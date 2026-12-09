# 0007: Opt-in ticket transitions

## Status

Accepted, 2026-12-09. Amends ADR 0001's "rig never transitions a Jira ticket": rig moves a ticket
when, and only as far as, the org's own `rig.json` says. Follows the architecture review in
[docs/architecture/review.md](../architecture/review.md), suggestion 4, and the tracker port of
[ADR 0006](0006-providers-are-ports.md).

## Context

rig comments on a Jira or Linear ticket at the moments that matter to it (a work opened on it,
its pull requests landed), but it never moves the ticket. Moving it was left to the agent or the
human, on the grounds in ADR 0001: a workflow is the org's, not rig's.

In practice, moving tickets is the manual step repeated most across orgs. A work starts and its
ticket goes to "In Progress"; a pull request opens and it goes to "In Review"; the work lands and
it goes to "Done", or to "Ready for QA" where an org ships later. Every one of those is the same
few clicks, made by hand or by an agent that has to be told each org's states. Some workflows
need hops: a ticket reaches "In Progress" only through "To Do". To get these right, agents were
keeping each org's workflow state names and transition ids in work notes, which is config kept
in the wrong place, copied from work to work, and silently stale when the org changes its
workflow.

## Decision

**An org maps rig's moments to its own states, and rig moves a ticket only where the map says.**
`tracker.<org>.transitions` in `rig.json` names, for each moment it wants, a state name or an
ordered list of state names (a path, for a workflow that needs hops):

```json
"tracker": { "acme": { "kind": "jira", "project": "PROJ",
  "transitions": { "started": ["To Do", "In Progress"], "prOpened": "In Review", "landed": "Done" } } }
```

The moments are rig's own:

- `started`: `rig new` binds a ticket to a work (`--key` or `--ticket`).
- `prOpened`: `rig pr` opens the work's pull request (the first open, not a refresh).
- `landed`: `rig close` finds every pull request of the work merged.

**The workflow stays the org's.** rig holds no workflow of its own. The org writes the state
names, and rig finds the transition to each state by its name among the transitions the tracker
offers for that ticket at that moment. No transition id is stored: ids differ by site and
workflow, and a name the tracker no longer offers is said as one, naming the current status and
the states it does offer.

**Opt-in.** An org with no `transitions` gets today's behavior: a comment, and no move. A moment
the map leaves out moves nothing at that moment. Done-on-merge in particular stays with the
tracker's own automation, which many orgs already have, unless the org maps `landed`.

**A ticket another open work carries is never moved**, by the rule decision 234 set for closing
a GitHub issue: whether a ticket is delivered, or started, is a question about every work that
carries it. The move is skipped with one line naming the other work.

**A move is a write-back, not a gate.** A transition that fails is a warning, as a failed
comment is: the command carries on, and what rig did not move is said. A dry run lists each
move it would make beside the comment it would post, and moves nothing.

**The provider says whether it can.** `can.transition` is true for Jira, through either way in,
and for Linear, whose issues have no transition graph and so take the path's last state
directly. GitHub Issues has no states beyond open and closed, which rig already handles, so a
`transitions` map on a GitHub or `none` org is a config problem.

## Consequences

- The manual "move the ticket" step leaves the agent's checklist for every org that maps it,
  and workflow names move out of work notes into the one config the org already owns.
- The close footer that tells the reader to move the ticket remains for an org that maps no
  `landed`, and goes where rig moved it.
- A workflow change in the tracker shows up as a warning naming the offered states at the next
  move, never as a silently wrong move.
- rig now writes ticket status, an outward write into a shared system. The opt-in, the dry run
  and the carried-elsewhere rule bound it.

## Rejected

- **Transitions on by default**, with a built-in map such as "In Progress" and "Done". Most
  orgs' states do not match any one guess, and a wrong move in a shared tracker is worse than
  none.
- **rig guessing a workflow**, such as walking the transition graph to reach a state by any
  path. Hops the org did not name could pass through states with side effects (a QA hand-off,
  a notification); the org names the path.
- **Storing transition ids**, in `rig.json` or the work record. They are a site's and a
  workflow's internals, they go stale without notice, and names already identify the states.
