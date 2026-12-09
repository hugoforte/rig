// The transitions an org maps (bin/providers/transitions.mjs, ADR 0007): the path a moment names,
// where a ticket stands against the whole map, and the walk along a path that every tracker with
// a transition graph shares.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { walkTransitions, planTransition, transitionPath, describeTransitions, transitionProblems, movesWhen } from '../bin/providers/transitions.mjs'
import { TrackerError } from '../bin/errors.mjs'

// The statuses the tracker counts as not started yet.
const INITIAL = ['Backlog', 'To Do']

// A ticket in `status`, in a workflow of { status: [statuses it can go to] }, logging each move.
function ticket (status, workflow) {
  const moves = []
  return {
    moves,
    get status () { return status },
    io: {
      status: () => ({ name: status, initial: INITIAL.includes(status) }),
      offered: () => (workflow[status] || []).map(to => ({ id: `id-${to}`, to })),
      move: t => { moves.push(t.id); status = t.to },
    },
  }
}

// An invented workflow with a hop before To Do and a side state off every path.
const HOP_WORKFLOW = {
  Backlog: ['To Do', 'Parked'],
  'To Do': ['In Progress'],
  'In Progress': ['In Review', 'To Do'],
  'In Review': ['Done', 'In Progress'],
  Parked: ['To Do'],
  Done: ['In Review', 'To Do'],
}
const MAP = { transitions: { started: ['To Do', 'In Progress'], prOpened: 'In Review', landed: ['In Review', 'Done'] } }

test('a partial map moves a ticket only from a starting state or a state a path names, so a landed-only map leaves In Review alone', () => {
  const landedOnly = { transitions: { landed: 'Done' } }
  const t = ticket('In Review', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', landedOnly, 'landed', t.io),
    { from: 'In Review', to: 'In Review', hops: [], stays: 'PROJ-1 is in In Review, which no transitions path in rig.json names and which is not a starting state, not moved' })
  assert.deepEqual(t.moves, [])
  // Mapping the earlier state is what lets it move.
  const mapped = ticket('In Review', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', { transitions: { prOpened: 'In Review', landed: 'Done' } }, 'landed', mapped.io).hops, ['Done'])
})

test('walkTransitions: from a starting status off every path, hops along the whole path', () => {
  const t = ticket('Backlog', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', MAP, 'started', t.io), { from: 'Backlog', to: 'In Progress', hops: ['To Do', 'In Progress'] })
  assert.deepEqual(t.moves, ['id-To Do', 'id-In Progress'])
})

test('walkTransitions: a ticket already in the last state, in any case, moves nothing', () => {
  const t = ticket('In Progress', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', { transitions: { started: ['To Do', 'in progress'] } }, 'started', t.io), { from: 'In Progress', to: 'In Progress', hops: [] })
  assert.deepEqual(t.moves, [])
})

test('walkTransitions: from a status on the path, the walk starts after it', () => {
  const t = ticket('To Do', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', { transitions: { landed: ['To Do', 'In Progress', 'In Review'] } }, 'landed', t.io).hops, ['In Progress', 'In Review'])
})

test('walkTransitions: from a status on the path, the next state must be offered, never one past it', () => {
  const t = ticket('To Do', { 'To Do': ['In Review'] })
  assert.throws(() => walkTransitions('PROJ-1', { transitions: { landed: ['To Do', 'In Progress', 'In Review'] } }, 'landed', t.io), e => {
    assert.ok(e instanceof TrackerError)
    assert.equal(e.message, 'PROJ-1 is in "To Do", and no transition from there leads to "In Progress" (it can go to "In Review")')
    return true
  })
  assert.deepEqual(t.moves, [])
})

test('walkTransitions: a ticket someone else moves during the walk stops it, not moved back from where it went', () => {
  const t = ticket('To Do', HOP_WORKFLOW)
  // Done -> In Review is offered, so a stale plan would take the ticket back.
  const io = { ...t.io, move: o => { t.io.move(o); if (o.to === 'In Progress') t.io.move({ id: 'automation', to: 'Done' }) } }
  assert.deepEqual(walkTransitions('PROJ-1', { transitions: { landed: ['To Do', 'In Progress', 'In Review'] } }, 'landed', io),
    { from: 'To Do', to: 'Done', hops: ['In Progress'], stays: 'PROJ-1 went to Done while rig moved it, after In Progress, so rig stopped there' })
  assert.deepEqual(t.moves, ['id-In Progress', 'automation'])
})

test('walkTransitions: a ticket moved before the first hop\'s offered transitions answer is not moved back by them', () => {
  // Done -> In Progress is offered, so the stale first read would take the ticket back.
  const t = ticket('To Do', { ...HOP_WORKFLOW, Done: ['In Progress'] })
  let first = true
  const io = { ...t.io, offered: () => { if (first) { first = false; t.io.move({ id: 'automation', to: 'Done' }) } return t.io.offered() } }
  assert.deepEqual(walkTransitions('PROJ-1', { transitions: { started: ['To Do', 'In Progress'] } }, 'started', io),
    { from: 'To Do', to: 'Done', hops: [], stays: 'PROJ-1 went to Done while rig moved it, after To Do, so rig stopped there' })
  assert.deepEqual(t.moves, ['automation'])
})

test('walkTransitions: rig moves forward only, so a ticket a later moment maps is past and stays', () => {
  const review = ticket('In Review', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', MAP, 'started', review.io),
    { from: 'In Review', to: 'In Review', hops: [], stays: 'PROJ-1 is past In Progress (In Review), not moved' })
  assert.deepEqual(review.moves, [])
  const done = ticket('Done', HOP_WORKFLOW)
  assert.equal(walkTransitions('PROJ-2', MAP, 'prOpened', done.io).stays, 'PROJ-2 is past In Review (Done), not moved')
  assert.deepEqual(done.moves, [])
})

test('walkTransitions: a status no path names is left alone unless it is a starting one', () => {
  const parked = ticket('Parked', HOP_WORKFLOW)
  assert.equal(walkTransitions('PROJ-1', MAP, 'started', parked.io).stays,
    'PROJ-1 is in Parked, which no transitions path in rig.json names and which is not a starting state, not moved')
  assert.deepEqual(parked.moves, [])
})

test('planTransition: a state a later path names before the target is not past it', () => {
  const config = { transitions: { started: 'In Progress', landed: ['To Do', 'In Progress', 'In Review', 'Done'] } }
  assert.deepEqual(planTransition('PROJ-1', config, 'started', { name: 'To Do', initial: true }), { remaining: ['In Progress'] })
  assert.ok(planTransition('PROJ-1', config, 'started', { name: 'In Review', initial: false }).stays)
  // An earlier moment's state is behind a later moment's target.
  assert.deepEqual(planTransition('PROJ-1', MAP, 'landed', { name: 'In Progress', initial: false }), { remaining: ['In Review', 'Done'] })
})

test('walkTransitions: a hop the tracker does not offer names where the ticket is and where it could go', () => {
  const t = ticket('Backlog', HOP_WORKFLOW)
  assert.throws(() => walkTransitions('PROJ-1', { transitions: { landed: ['To Do', 'Done'] } }, 'landed', t.io), e => {
    assert.ok(e instanceof TrackerError)
    assert.equal(e.message, 'PROJ-1 is in "To Do", and no transition from there leads to "Done" (it can go to "In Progress"); it moved to "To Do" first')
    return true
  })
  assert.throws(() => walkTransitions('PROJ-2', { transitions: { landed: 'Shipped' } }, 'landed', ticket('Backlog', {}).io),
    /^Error: PROJ-2 is in "Backlog", and no transition from there leads to "Shipped" \(it can go to nothing\)$/)
})

test('transitionPath: a state is a path of one, a list is the path, an unmapped moment is none', () => {
  const config = { transitions: { started: 'In Progress', landed: ['In Review', ' Done '] } }
  assert.deepEqual(transitionPath(config, 'started'), ['In Progress'])
  assert.deepEqual(transitionPath(config, 'landed'), ['In Review', 'Done'])
  assert.equal(transitionPath(config, 'prOpened'), null)
  assert.equal(transitionPath({}, 'started'), null)
})

test('describeTransitions: the map in moment order, a path joined by >', () => {
  assert.equal(describeTransitions({ transitions: { landed: 'Done', started: ['To Do', 'In Progress'] } }), 'started -> To Do > In Progress, landed -> Done')
  assert.equal(describeTransitions({}), null)
})

test('movesWhen: the mapped moments as a footer says them', () => {
  assert.equal(movesWhen({ transitions: { landed: 'Done', started: 'In Progress' } }), 'when a work starts on it and when the work lands')
  assert.equal(movesWhen(MAP), 'when a work starts on it, when its pull request opens and when the work lands')
  assert.equal(movesWhen({ transitions: { landed: 'Done' } }), 'when the work lands')
  assert.equal(movesWhen({}), null)
})

test('transitionProblems: unset is none, and every problem names the org', () => {
  assert.deepEqual(transitionProblems({}, 'acme', { can: true, label: 'Jira' }), [])
  const problems = transitionProblems({ transitions: { started: '', shipped: 'Done', landed: ['Done', 3] } }, 'acme', { can: true, label: 'Jira' })
  assert.equal(problems.length, 3)
  for (const p of problems) assert.match(p, /^tracker for acme has transitions\./)
})

test('transitionProblems: a path that names a state twice, as a cycle does, is refused', () => {
  assert.deepEqual(transitionProblems({ transitions: { landed: ['To Do', 'In Progress', 'to do'] } }, 'acme', { can: true, label: 'Jira' }),
    ['tracker for acme has transitions.landed in rig.json that names "to do" twice: a path names each state once'])
})

test('transitionProblems: an earlier path that passes through a later moment\'s state is refused, since rig moves forward only', () => {
  const contradicts = { transitions: { started: ['To Do', 'In Review', 'In Progress'], prOpened: 'In Review' } }
  assert.deepEqual(transitionProblems(contradicts, 'acme', { can: true, label: 'Jira' }),
    ['tracker for acme has transitions.started in rig.json that passes "In Review" before "In Progress", but transitions.prOpened, a later moment, ends in "In Review": an earlier path stops before a later moment\'s state'])
  // Ending where a later moment ends, or passing a later path's earlier states, is forward.
  assert.deepEqual(transitionProblems(MAP, 'acme', { can: true, label: 'Jira' }), [])
  assert.deepEqual(transitionProblems({ transitions: { started: ['To Do', 'In Progress'], prOpened: ['In Progress', 'In Review'], landed: 'In Review' } }, 'acme', { can: true, label: 'Jira' }), [])
})

test('planTransition: a ticket in a later moment\'s state stays, even where an earlier path passes through it', () => {
  const contradicts = { transitions: { started: ['To Do', 'In Review', 'In Progress'], prOpened: 'In Review' } }
  assert.deepEqual(planTransition('PROJ-1', contradicts, 'started', { name: 'In Review', initial: false }),
    { stays: 'PROJ-1 is past In Progress (In Review), not moved' })
  assert.deepEqual(planTransition('PROJ-1', contradicts, 'started', { name: 'To Do', initial: true }), { remaining: ['In Review', 'In Progress'] })
})
