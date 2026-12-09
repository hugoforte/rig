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

- `started`: `rig new` binds a ticket to a work (`--key` or `--ticket`), or `rig ticket <key>`
  binds one later to a work that is still open.
- `prOpened`: `rig pr` opens the work's pull request (the first open, not a refresh).
- `landed`: `rig close` finds every pull request of the work merged, not on `--abandoned` and not
  on a close forced past an unmerged one.

These are the work's own tickets' moments. A ticket only a stage carries is moved at `landed`
alone, by the close's stage write-back, once its slice and the work have landed. A work that
declined a ticket (`--no-ticket`) moves none of its own, even where its id holds a key; a stage's
ticket is the stage's, and still moves at `landed`.

**Forward only.** The moments are ordered, `started` before `prOpened` before `landed`, and rig
never moves a ticket back. A ticket in a state the path of the same or a later moment names, at
or past the target, is left where it is with one line (`PROJ-1 is past In Progress (In Review),
not moved`): a person or the tracker's automation took it there. So is a ticket in a state no
path names, unless that state is a starting one (Jira's "new" category; Linear's triage, backlog
or unstarted types), which walks the whole path. In Jira, from a state on the path, each step is
to the next named state, which the tracker must offer: rig never jumps past a state the org
named. Each step, the first included, reads the status again before it moves, and a ticket
someone moved meanwhile is left where it went. Linear has no transition graph, so rig sets the path's last state directly
and a Linear ticket never enters the states before it: an org that relies on an intermediate
state there maps it to a moment of its own. A path that names a state twice is a config problem, and so is a path that passes through the
state a later moment ends in, since a ticket already there would be moved back.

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
move it would make beside the comment it would post, and moves nothing. At the close the move is
made before the comment, so the comment's last line says what happened: none where the ticket
moved or was already there; otherwise that rig could not move it, left it where it was, or did not
move it because another work carries it; and where no move was due, when rig does move this
org's tickets (`rig moves this ticket only when the work lands: move it yourself.`). An org that
maps nothing keeps `rig does not move this ticket: move it yourself.`

**The provider says whether it can.** `can.transition` is true for Jira, through either way in,
and for Linear, whose issues have no transition graph and so take the path's last state
directly. GitHub Issues has no states beyond open and closed, which rig already handles, so a
`transitions` map on a GitHub or `none` org is a config problem. A map's problems never block a
create, a fetch or a comment: doctor warns with them, and a move they touch is skipped with a
warning.

## Consequences

- The manual "move the ticket" step leaves the agent's checklist for every org that maps it,
  and workflow names move out of work notes into the one config the org already owns.
- The close footer that tells the reader to move the ticket remains wherever rig did not move it
  at that write, and says why; it goes where rig moved it.
- A workflow change in the tracker shows up as a warning naming the offered states at the next
  move, never as a silently wrong move.
- rig now writes ticket status, an outward write into a shared system. The opt-in, the dry run
  and the carried-elsewhere rule bound it.
- Through twg, a move reads the status (`jira workitem get --fields status`), lists what is offered
  (`jira workitem transitions query --id`) and takes one (`jira workitem transition --id
  --transition-id`). twg 1.1.0 already has all three, as do 1.3.3, 1.3.4 and 1.4.7 (read off each
  one's `--help`), so the twg minimum stays 1.3, which `--output-summary none` set, and an org
  that maps transitions needs no newer twg than one that does not.

## Rejected

- **Transitions on by default**, with a built-in map such as "In Progress" and "Done". Most
  orgs' states do not match any one guess, and a wrong move in a shared tracker is worse than
  none.
- **rig guessing a workflow**, such as walking the transition graph to reach a state by any
  path. Hops the org did not name could pass through states with side effects (a QA hand-off,
  a notification); the org names the path.
- **Storing transition ids**, in `rig.json` or the work record. They are a site's and a
  workflow's internals, they go stale without notice, and names already identify the states.
