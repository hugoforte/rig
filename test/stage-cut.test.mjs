// `rig stage --cut`: rig makes the branch, in the worktree you are standing in and nowhere
// else, on top of whatever that repo's stack reaches — and still writes nothing down.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import { billingInstall, slicedWork } from './billing-install.mjs'

const m = billingInstall('rig-stage-cut-')
const { rig, gitMust, commitWork, seedPr, worktree, record, bare, cleanup } = m

after(cleanup)

// The two-stage work this file renders: the first slice landed, the second is up for review.
before(() => slicedWork(m))

test('--cut outside a worktree says which repos it could have meant', () => {
  assert.equal(rig(['new', 'cutter', '--title', 'Cutter work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'cutter']).code, 0)
  const r = rig(['stage', 'feat/cutter-one', '--delivers', 'the schema', '--cut', '--work', 'cutter'])
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /run it inside one of cutter's worktrees \(billing\)/)
})

test('--cut makes the branch on the work branch, and rig finds it without being told', () => {
  const dest = worktree('cutter', 'billing')
  const r = rig(['stage', 'feat/cutter-one', '--delivers', 'the schema', '--cut', '--work', 'cutter'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/cutter-one on feat\/cutter-work/)
  assert.equal(gitMust(dest, 'branch', '--show-current'), 'feat/cutter-one')

  const out = rig(['stage', '--work', 'cutter']).out
  assert.match(out, /1\. feat\/cutter-one/)
  assert.match(out, /billing/)
  assert.doesNotMatch(out, /not cut in any repo yet/)
  assert.deepEqual(record('cutter').repos[0].branches, [{ branch: 'feat/cutter-work', base: 'main' }],
    'rig watched itself cut the branch and still wrote nothing down')
})

test('a second --cut stacks on the first, because that is where this repo has reached', () => {
  const dest = worktree('cutter', 'billing')
  commitWork(dest, 'the schema')
  const r = rig(['stage', 'feat/cutter-two', '--delivers', 'the endpoints', '--cut', '--work', 'cutter'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/cutter-two on feat\/cutter-one/)

  const out = rig(['stage', '--work', 'cutter']).out
  assert.match(out, /1\. feat\/cutter-one/)
  assert.match(out, /2\. feat\/cutter-two/)
})

test('--cut reaches a stage declared long before anyone made its branch', () => {
  // The ordinary order, and the case #78 ruled out recording at declaration time for.
  assert.equal(rig(['stage', 'feat/cutter-three', '--delivers', 'the UI', '--work', 'cutter']).code, 0)
  const dest = worktree('cutter', 'billing')
  commitWork(dest, 'the endpoints')

  const r = rig(['stage', 'feat/cutter-three', '--cut', '--work', 'cutter'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/cutter-three on feat\/cutter-two/)
  assert.equal(record('cutter').stages.filter(st => st.branch === 'feat/cutter-three').length, 1,
    'cutting a declared stage does not declare it twice')
  assert.match(rig(['stage', '--work', 'cutter']).out, /3\. feat\/cutter-three/)
})

test('the next stage is the first that has not landed', () => {
  assert.match(rig(['stage', '--work', 'sliced']).out, /feat\/sliced-two.*← next/s)
})

test('and rig next says which stage you are on rather than the whole stack', () => {
  const out = rig(['next', '--work', 'sliced']).out
  assert.match(out, /stage 2 of 2: feat\/sliced-two — the endpoints/)
  assert.doesNotMatch(out, /sliced-one/, 'the whole stack is what rig stage is for; this is one line about where you are')
})

test('a stage whose branch is gone but whose PR merged is landed, not uncut', () => {
  // The branch is deleted when the slice lands, and until `rig close` records the merged
  // pull request there is nothing in the record either. Git cannot answer, so GitHub is
  // asked — for the branches git could not find, and only those.
  assert.equal(rig(['new', 'vanished', '--title', 'Vanished work', '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', 'vanished']).code, 0)
  const dest = worktree('vanished', 'billing')
  assert.equal(rig(['stage', 'feat/vanished-one', '--delivers', 'the schema', '--cut', '--work', 'vanished'], { cwd: dest }).code, 0)
  commitWork(dest, 'the schema')
  gitMust(dest, 'checkout', '-q', 'feat/vanished-work')
  gitMust(dest, 'merge', '-q', '--no-ff', '-m', 'merge the schema', 'feat/vanished-one')
  seedPr({ branch: 'feat/vanished-one', number: 60, state: 'MERGED', base: 'feat/vanished-work', url: 'https://github.com/acme/billing/pull/60', mergedAt: '2026-09-19T12:00:00Z' })
  gitMust(dest, 'branch', '-D', 'feat/vanished-one')

  const out = rig(['stage', '--work', 'vanished']).out
  assert.ok(out.includes('billing'), out)
  assert.ok(!out.includes('not cut in any repo yet'), out)
  assert.ok(out.includes('PR #60 merged'), out)
})

test('and a stage nobody has cut anywhere is still reported as not started', () => {
  assert.equal(rig(['stage', 'feat/vanished-two', '--delivers', 'the endpoints', '--work', 'vanished']).code, 0)
  const out = rig(['stage', '--work', 'vanished']).out
  assert.ok(out.includes('not cut in any repo yet'), out)
})

// What `rig stage --land` leaves on GitHub: the stage merged into the remote's work branch with a
// merge commit, which no copy on this machine has until it fetches. The stage descends from the
// work branch, so the merge's tree is the stage's own.
const landOnRemote = (workBranch, stage) => {
  const remote = bare('billing')
  const tree = gitMust(remote, 'rev-parse', `${stage}^{tree}`)
  const merged = gitMust(remote, 'commit-tree', tree, '-p', workBranch, '-p', stage, '-m', `Merge ${stage}`)
  gitMust(remote, 'update-ref', `refs/heads/${workBranch}`, merged)
  return merged
}

// A work in `billing` with its stages cut one on the other by `--cut`, a commit on each.
const cutWork = (id, stages) => {
  assert.equal(rig(['new', id, '--title', `${id} work`, '--type', 'feat', '--no-ticket']).code, 0)
  assert.equal(rig(['attach', 'billing', '--work', id]).code, 0)
  const dest = worktree(id, 'billing')
  for (const name of stages) {
    const r = rig(['stage', `feat/${id}-${name}`, '--delivers', name, '--cut', '--work', id], { cwd: dest })
    assert.equal(r.code, 0, r.out)
    commitWork(dest, `${id}: ${name}`)
  }
  return dest
}

test('--cut skips the stages that landed and whose branches are gone, and cuts on the work branch GitHub merged them into', () => {
  // hugoforte/rig#405: the last stage this repo carried had landed and its branch was deleted,
  // here and on the remote, and the cut failed on it ("not a commit").
  const dest = cutWork('reland', ['one', 'two'])
  gitMust(dest, 'push', '-q', 'origin', 'feat/reland-work', 'feat/reland-one', 'feat/reland-two')
  const two = gitMust(dest, 'rev-parse', 'HEAD')
  const merged = landOnRemote('feat/reland-work', 'feat/reland-two')
  seedPr({ branch: 'feat/reland-one', number: 70, state: 'MERGED', base: 'feat/reland-work', url: 'https://github.com/acme/billing/pull/70', mergedAt: '2026-12-08T12:00:00Z' })
  seedPr({ branch: 'feat/reland-two', number: 71, state: 'MERGED', base: 'feat/reland-one', url: 'https://github.com/acme/billing/pull/71', mergedAt: '2026-12-08T12:00:00Z' })
  for (const b of ['feat/reland-one', 'feat/reland-two']) gitMust(bare('billing'), 'update-ref', '-d', `refs/heads/${b}`)
  gitMust(dest, 'checkout', '-q', 'feat/reland-work')
  gitMust(dest, 'branch', '-q', '-D', 'feat/reland-one', 'feat/reland-two')

  const r = rig(['stage', 'feat/reland-three', '--delivers', 'the UI', '--cut', '--work', 'reland'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/reland-three on feat\/reland-work/)
  assert.equal(gitMust(dest, 'branch', '--show-current'), 'feat/reland-three')
  assert.equal(gitMust(dest, 'rev-parse', 'HEAD'), merged,
    'cut from the work branch as GitHub left it, not from the copy here that predates the landing')
  gitMust(dest, 'merge-base', '--is-ancestor', two, 'HEAD')
})

test('with a landed stage below and an open one above it, --cut stacks on the open one', () => {
  const dest = cutWork('perched', ['one'])
  gitMust(dest, 'push', '-q', 'origin', 'feat/perched-work', 'feat/perched-one')
  const r2 = rig(['stage', 'feat/perched-two', '--delivers', 'two', '--cut', '--work', 'perched'], { cwd: dest })
  assert.equal(r2.code, 0, r2.out)
  commitWork(dest, 'perched: two')
  const two = gitMust(dest, 'rev-parse', 'HEAD')
  landOnRemote('feat/perched-work', 'feat/perched-one')
  // GitHub retargets the PR above onto the work branch when the branch under it is deleted.
  seedPr({ branch: 'feat/perched-one', number: 72, state: 'MERGED', base: 'feat/perched-work', url: 'https://github.com/acme/billing/pull/72', mergedAt: '2026-12-08T12:00:00Z' })
  seedPr({ branch: 'feat/perched-two', number: 73, state: 'OPEN', base: 'feat/perched-work', url: 'https://github.com/acme/billing/pull/73', mergedAt: null })
  gitMust(bare('billing'), 'update-ref', '-d', 'refs/heads/feat/perched-one')
  gitMust(dest, 'branch', '-q', '-D', 'feat/perched-one')

  const r = rig(['stage', 'feat/perched-three', '--delivers', 'three', '--cut', '--work', 'perched'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/perched-three on feat\/perched-two/)
  assert.equal(gitMust(dest, 'rev-parse', 'HEAD'), two)
})

test('a landed stage whose branch is still there is skipped too, because the work branch holds it', () => {
  const dest = cutWork('kept', ['one'])
  gitMust(dest, 'push', '-q', 'origin', 'feat/kept-work', 'feat/kept-one')
  const merged = landOnRemote('feat/kept-work', 'feat/kept-one')
  seedPr({ branch: 'feat/kept-one', number: 74, state: 'MERGED', base: 'feat/kept-work', url: 'https://github.com/acme/billing/pull/74', mergedAt: '2026-12-08T12:00:00Z' })
  gitMust(dest, 'checkout', '-q', 'feat/kept-work')

  const r = rig(['stage', 'feat/kept-two', '--delivers', 'two', '--cut', '--work', 'kept'], { cwd: dest })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /billing: cut feat\/kept-two on feat\/kept-work/)
  assert.equal(gitMust(dest, 'rev-parse', 'HEAD'), merged)
})
