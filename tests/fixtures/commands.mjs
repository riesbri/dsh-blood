// A Harness plugin with commands, for the live tests.
export const name = 'fixture-commands'
export const inject = ['commands']
export function apply(ctx) {
  const add = (name, handler) => ctx.commands.register({ name, description: `Does ${name}\nand more`, input: { hint: '<text>' }, handler })
  add('echo', ({ rawInput }) => ({ kind: 'success', text: `got${rawInput}` }))
  add('refuse', () => ({ kind: 'error', text: 'not here' }))
  add('grow', () => { add('later', () => ({ kind: 'success', text: 'grown up' })); return { kind: 'success' } })
  add('hang', ({ signal }) => new Promise(done => signal.addEventListener('abort', () => done({ kind: 'success' }))))
}
