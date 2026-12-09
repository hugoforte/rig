// The transitions an org maps (bin/providers/transitions.mjs, ADR 0007): the path a moment names,
// and the walk along it that every tracker with a transition graph shares.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { walkTransitions, transitionPath, describeTransitions, transitionProblems } from '../bin/providers/transitions.mjs'
import { TrackerError } from '../bin/errors.mjs'

// A ticket in `status`, in a workflow of { status: [statuses it can go to] }, logging each move.
function ticket (status, workflow) {
  const moves = []
  return {
    moves,
    get status () { return status },
    io: {
      status: () => status,
      offered: () => (workflow[status] || []).map(to => ({ id: `id-${to}`, to })),
      move: t => { moves.push(t.id); status = t.to },
    },
  }
}

// An invented workflow with a hop before To Do and a side state.
const HOP_WORKFLOW = { Backlog: ['To Do', 'Parked'], 'To Do': ['In Progress'], 'In Progress': ['In Review'], 'In Review': ['Done'], Parked: ['To Do'] }

test('walkTransitions: hops along the path from the status the ticket is in', () => {
  const t = ticket('Backlog', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', ['To Do', 'In Progress'], t.io), { from: 'Backlog', to: 'In Progress', hops: ['To Do', 'In Progress'] })
  assert.deepEqual(t.moves, ['id-To Do', 'id-In Progress'])
})

test('walkTransitions: a ticket already in the last state, in any case, moves nothing', () => {
  const t = ticket('In Progress', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', ['To Do', 'in progress'], t.io), { from: 'In Progress', to: 'In Progress', hops: [] })
  assert.deepEqual(t.moves, [])
})

test('walkTransitions: from a status on the path, the walk starts after it', () => {
  const t = ticket('To Do', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', ['To Do', 'In Progress', 'In Review'], t.io).hops, ['In Progress', 'In Review'])
})

test('walkTransitions: from a status off the path, the first state on it the tracker offers is taken, skipping those passed', () => {
  const t = ticket('Parked', HOP_WORKFLOW)
  assert.deepEqual(walkTransitions('PROJ-1', ['Backlog', 'To Do', 'In Progress'], t.io), { from: 'Parked', to: 'In Progress', hops: ['To Do', 'In Progress'] })
})

test('walkTransitions: a hop the tracker does not offer names where the ticket is and where it could go', () => {
  const t = ticket('Backlog', HOP_WORKFLOW)
  assert.throws(() => walkTransitions('PROJ-1', ['To Do', 'Done'], t.io), e => {
    assert.ok(e instanceof TrackerError)
    assert.equal(e.message, 'PROJ-1 is in "To Do", and no transition from there leads to "Done" (it can go to "In Progress"); it moved to "To Do" first')
    return true
  })
  assert.throws(() => walkTransitions('PROJ-2', ['Shipped'], ticket('In Review', {}).io),
    /^Error: PROJ-2 is in "In Review", and no transition from there leads to "Shipped" \(it can go to nothing\)$/)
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

test('transitionProblems: unset is none, and every problem names the org', () => {
  assert.deepEqual(transitionProblems({}, 'acme', { can: true, label: 'Jira' }), [])
  const problems = transitionProblems({ transitions: { started: '', shipped: 'Done', landed: ['Done', 3] } }, 'acme', { can: true, label: 'Jira' })
  assert.equal(problems.length, 3)
  for (const p of problems) assert.match(p, /^tracker for acme has transitions\./)
})
