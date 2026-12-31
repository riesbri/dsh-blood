// Packs src/plugin.mjs into src/plugin.blood and src/catalog_plugin.mjs into src/catalog_plugin.blood, since
// Blood cannot embed a file. Compressed, it takes a third of the space in the program. With --check it only
// tells whether that was done after the last change.
import { readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

const pluginWrapped = payload => `/// The part that runs inside Harness. Made from \`plugin.mjs\` by \`scripts/embed.mjs\`; change it there.
namespace dshblood

/// A module that unpacks itself. It is told the folder it was written to, which it removes.
pub const PLUGIN: str = r#"import { brotliDecompressSync } from 'node:zlib'
const code = brotliDecompressSync(Buffer.from('${payload}', 'base64')) + '\\n//# sourceURL=dshblood/src/plugin.mjs'
const plugin = await import(\`data:text/javascript;base64,\${Buffer.from(code).toString('base64')}\`)
export const { name, inject } = plugin
export const apply = ctx => plugin.apply(ctx, import.meta.dirname)
"#
`

const catalogWrapped = payload => `/// The part that runs inside Harness. Made from \`catalog_plugin.mjs\` by \`scripts/embed.mjs\`; change it there.
namespace dshblood

/// A module that unpacks itself.
pub const CATALOG_PLUGIN: str = r#"import { brotliDecompressSync } from 'node:zlib'
const code = brotliDecompressSync(Buffer.from('${payload}', 'base64')) + '\\n//# sourceURL=dshblood/src/catalog_plugin.mjs'
const plugin = await import(\`data:text/javascript;base64,\${Buffer.from(code).toString('base64')}\`)
export const { name, apply, probe, merge, overlay } = plugin
"#
`

const targets = [
  { from: 'src/plugin.mjs', to: 'src/plugin.blood', wrapped: pluginWrapped },
  { from: 'src/catalog_plugin.mjs', to: 'src/catalog_plugin.blood', wrapped: catalogWrapped },
].map(target => {
  const source = readFileSync(new URL(`../${target.from}`, import.meta.url))
  const toUrl = new URL(`../${target.to}`, import.meta.url)
  // The payload is compared unpacked, because another Node may pack the same text differently. A file that is
  // missing or damaged is simply not current.
  const current = () => {
    try {
      const now = readFileSync(toUrl, 'utf8')
      const [, payload] = /Buffer\.from\('([A-Za-z0-9+/=]+)', 'base64'\)/.exec(now)
      return now === target.wrapped(payload) && brotliDecompressSync(Buffer.from(payload, 'base64')).equals(source)
    } catch {
      return false
    }
  }
  return { ...target, source, toUrl, current }
})

const check = process.argv.includes('--check')
const stale = targets.filter(target => !target.current())
for (const target of stale) {
  if (check) {
    console.error(`${target.to} does not match ${target.from}: run node scripts/embed.mjs`)
    continue
  }
  const { BROTLI_PARAM_QUALITY, BROTLI_PARAM_SIZE_HINT, BROTLI_MAX_QUALITY } = constants
  const packed = brotliCompressSync(target.source, {
    params: { [BROTLI_PARAM_QUALITY]: BROTLI_MAX_QUALITY, [BROTLI_PARAM_SIZE_HINT]: target.source.length },
  })
  writeFileSync(target.toUrl, target.wrapped(packed.toString('base64')))
}
if (check && stale.length > 0) process.exit(1)
