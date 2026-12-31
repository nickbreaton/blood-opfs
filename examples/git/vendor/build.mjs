// Regenerate with bun build.mjs /path/to/blood-web from the pinned revision.
// OPFS owns instantiation and the suspending event loop. Keep the upstream
// event encoder and patch interpreter, replacing synchronous Wasm calls.
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const source = readFileSync(join(process.argv[2], 'js/blood-core.js'), 'utf8')
const end = source.indexOf('  // Open + adopt SSR HTML')
if (end < 0) throw new Error('Check the upstream mount protocol')
const core = source.slice(0, end)
  .replace('const BW_DEV = true', 'const BW_DEV = false')
  .replace('const BW_EXT = true', 'const BW_EXT = false')
  .replaceAll('export ', '')
  // These client-only examples never adopt SSR or request a post-mount commit.
  .replace(/      const post = rt\.call\(ABI.COMMIT, islandId, EMPTY, "COMMIT:mount"\);\n      if \(post.byteLength\).*/, '      throw new Error("Unexpected post-mount commit");')
  .replace(/function mountIsland\(.*\) \{\n  let rt = runtime;/, 'export function createHost(root, send) {')
  .replace(/    const patch = rt.call\(ABI.EVENT, islandId, msg, `EVENT:.*\n    if \(patch.byteLength\).*/, '    send(msg);')
  + '  return {apply: bytes => applyPatch(bytes, "page")};\n}'
if (!core.includes('export function createHost(') || !core.includes('send(msg);') || core.includes('const post = rt.call(')) {
  throw new Error('Check the upstream mount and event handlers')
}
const result = await Bun.build({
  entrypoints: ['core.js'], minify: true, target: 'browser',
  plugins: [{name: 'core', setup(build) {
    build.onResolve({filter: /^core.js$/}, () => ({path: 'core.js', namespace: 'source'}))
    build.onLoad({filter: /.*/, namespace: 'source'}, () => ({contents: core, loader: 'js'}))
  }}],
  external: ['./blood-motion.js', './blood-net.js', './blood-host.js'],
})
if (!result.success) throw result.logs
writeFileSync(join(import.meta.dir, 'blood-dom.min.js'), await result.outputs[0].text())
