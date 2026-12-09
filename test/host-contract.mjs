// The VCS host port's contract (docs/adr/0006-providers-are-ports.md, "The host is a port
// too"): the cases every host in bin/hosts/ passes, whichever adapter it stands on. Run once per
// host over its in-memory adapter and once over the real adapter fed canned answers of the real
// tool's shape, so a fake that drifts from the adapter it stands in for fails here. The cases are
// the calls the core makes: a repo and its visibility, a pull request opened, found and edited,
// its readiness and checks, its merge, and the repo's labels.
//
// `setup()` answers a fresh world each call:
//   host                 the host, made over the adapter under test
//   org, name            a repo the host has: private, with the labels `release:minor` and `bug`
//   seedPr({ branch, base, head, checks, unresolved })   puts an open pull request on that repo,
//                        `checks` its head's rollup state and `unresolved` how many review
//                        threads are open on it, and answers its number
import { test } from 'node:test'
import assert from 'node:assert/strict'

export function hostContract (name, setup) {
  test(`${name}: auth answers ok for a host it is signed in to`, () => {
    const { host } = setup()
    assert.equal(host.auth(), 'ok')
  })

  test(`${name}: repo answers the canonical name and visibility, and null for a repo the host does not have`, () => {
    const { host, org, name: repo } = setup()
    assert.deepEqual(host.repo(org, repo.toUpperCase()), { name: repo, language: '', visibility: 'private' })
    assert.equal(host.repo(org, 'absent'), null)
  })

  test(`${name}: repoExists says whether a repo is there`, () => {
    const { host, org, name: repo } = setup()
    assert.equal(host.repoExists(`${org}/${repo}`), true)
    assert.equal(host.repoExists(`${org}/absent`), false)
  })

  test(`${name}: createPr opens a pull request that prForBranch, prByNumber and prsOnto then find`, () => {
    const { host, org, name: repo } = setup()
    const made = host.createPr(org, repo, { branch: 'feat/x', base: 'main', title: 'Add x', body: 'Why x.' })
    assert.equal(host.prFromUrl(made.url).number, made.number)
    const found = host.prForBranch(org, repo, 'feat/x')
    assert.equal(found.number, made.number)
    assert.equal(found.state, 'OPEN')
    assert.equal(found.base, 'main')
    assert.equal(found.title, 'Add x')
    assert.equal(found.body, 'Why x.')
    assert.equal(host.prByNumber(org, repo, made.number).branch, 'feat/x')
    assert.deepEqual(host.prsOnto(org, repo, 'main'), [{ number: made.number, branch: 'feat/x', url: made.url }])
    assert.equal(host.prForBranch(org, repo, 'feat/none'), null)
    assert.equal(host.prByNumber(org, repo, made.number + 100), null)
  })

  test(`${name}: editPr rewrites the title and body prForBranch then reads, and keeps a title left out`, () => {
    const { host, org, name: repo } = setup()
    const made = host.createPr(org, repo, { branch: 'feat/x', base: 'main', title: 'Add x', body: 'Why x.' })
    host.editPr(org, repo, made.number, { title: 'Add x, resumably', body: 'Why x, now.' })
    assert.deepEqual([host.prForBranch(org, repo, 'feat/x').title, host.prForBranch(org, repo, 'feat/x').body], ['Add x, resumably', 'Why x, now.'])
    host.editPr(org, repo, made.number, { body: 'Only the body.' })
    assert.deepEqual([host.prForBranch(org, repo, 'feat/x').title, host.prForBranch(org, repo, 'feat/x').body], ['Add x, resumably', 'Only the body.'])
  })

  test(`${name}: prReadiness and prReview read a pull request's head, its review and its checks rollup`, () => {
    const { host, org, name: repo, seedPr } = setup()
    const number = seedPr({ branch: 'feat/y', base: 'main', head: 'abc123', checks: 'SUCCESS', unresolved: 2 })
    assert.deepEqual(host.prReadiness(org, repo, number), { draft: false, decision: null, requested: 0, mergeable: 'MERGEABLE', head: 'abc123', checks: 'SUCCESS' })
    assert.deepEqual(host.prReview(org, repo, number), { unresolved: 2, checks: 'SUCCESS' })
    const unchecked = seedPr({ branch: 'feat/z', base: 'main', head: 'def456', unresolved: 0 })
    assert.deepEqual(host.prReview(org, repo, unchecked), { unresolved: 0, checks: null })
    assert.equal(host.mergeQueue(org, repo, 'main'), false)
  })

  test(`${name}: mergePr merges an open pull request at the head checked, which prForBranch then reads as merged`, () => {
    const { host, org, name: repo, seedPr } = setup()
    const number = seedPr({ branch: 'feat/y', base: 'main', head: 'abc123', checks: 'SUCCESS', unresolved: 0 })
    host.mergePr(org, repo, number, { head: 'abc123' })
    assert.equal(host.prForBranch(org, repo, 'feat/y').state, 'MERGED')
    assert.deepEqual(host.prsOnto(org, repo, 'main'), [])
  })

  test(`${name}: labels lists every label's name`, () => {
    const { host, org, name: repo } = setup()
    assert.deepEqual(host.labels(org, repo), ['release:minor', 'bug'])
  })
}
