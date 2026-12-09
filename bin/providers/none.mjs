// An org that keeps no tracker rig may write to. It holds no ticket: a key of such an org's
// work is passed over in one line (`trackerOfKey` answers `none` for it).
import { RigError } from '../errors.mjs'
import { transitionProblems } from './transitions.mjs'

export const kind = 'none'

export function make () {
  return {
    kind,
    label: 'no tracker',
    can: { fetch: false, create: false, comment: false, close: false, transition: false, fields: false, parent: false },
    flagUsage: 'org=none',
    parseFlag (org, arg) {
      if (arg) throw new RigError(`--tracker: ${org}=none takes no argument`)
      return { kind }
    },
    configProblems: (config, org) => transitionProblems(config, org, { can: false, label: 'no tracker' }),
    claims: () => null,
    owns: () => false,
    placeOf: () => null,
    linkScope: () => null,
    ignoredOptions: () => [],
  }
}
