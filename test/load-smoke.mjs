/**
 * Load smoke test: proves the plugin module resolves and that the base-engine
 * assumptions this backend relies on still hold in the INSTALLED build.
 *
 * Write this file into the workspace and run it with `node` from the package
 * directory. It performs no compaction and touches no session.
 */
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import Plugin from '../lib/index.js'

const checks = []
const check = (name, ok, detail) => checks.push({ name, ok, detail })

check('base engine is a class', typeof BasicCompactionEngine === 'function')
check('plugin export is a class', typeof Plugin === 'function')
check('plugin extends base engine',
  Object.getPrototypeOf(Plugin.prototype) === BasicCompactionEngine.prototype)

const proto = BasicCompactionEngine.prototype
check('base exposes summarize() (dynamic dispatch target)', typeof proto.summarize === 'function')
check('plugin overrides summarize()', Plugin.prototype.summarize !== proto.summarize)
check('base exposes compactIfNeeded()', typeof proto.compactIfNeeded === 'function')
check('plugin overrides compactIfNeeded()', Plugin.prototype.compactIfNeeded !== proto.compactIfNeeded)
if (typeof proto.compactPressure === 'function') {
  check('plugin overrides compactPressure() (model-switch gate)', Plugin.prototype.compactPressure !== proto.compactPressure)
}
check('base exposes compactNow()', typeof proto.compactNow === 'function')
check('base exposes compactRegion()', typeof proto.compactRegion === 'function')

check('inject inherited from base', Array.isArray(Plugin.inject) && Plugin.inject.includes('llm'),
  JSON.stringify(Plugin.inject))
check('Config inherited from base', Plugin.Config !== undefined)

const own = Object.getOwnPropertyNames(Plugin.prototype)
check('own prototype members', own.length > 0, own.join(','))

for (const { name, ok, detail } of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  (${detail})`}`)
}
const failed = checks.filter(entry => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
process.exitCode = failed.length === 0 ? 0 : 1
