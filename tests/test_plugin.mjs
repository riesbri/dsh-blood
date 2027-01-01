// What the live tests cannot bring about: failing stores, races and changes from elsewhere.
// Runs the plugin with a Harness that is only made up here. `node --test tests/test_plugin.mjs`
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../src/plugin.mjs'

after(() => setImmediate(() => process.exit()))   // the plugin keeps reading stdin
const settle = () => new Promise(done => setTimeout(done, 20))
const flush = () => new Promise(done => setImmediate(done))

// The schema of settings that take hand-declared providers, as far as the plugin looks.
const SCHEMA = { uid: 0, refs: {
  0: { type: 'object', dict: { providers: 1 } }, 1: { type: 'dict', inner: 2 },
  2: { type: 'object', dict: { api: 3, baseURL: 5, models: 6, apiKeyEnv: 8, displayName: 5 } },
  3: { type: 'union', list: [4] }, 4: { type: 'const', value: 'openai-completions' }, 5: { type: 'string' },
  6: { type: 'array', inner: 7 }, 7: { type: 'object', dict: { id: 5 } }, 8: { type: 'string', meta: { role: 'credential-ref' } },
} }

const start = ({ inherited, providers = inherited ? undefined : {}, keys = {}, services = {}, declared = true, agents = new Map() } = {}) => {
  const socket = Object.assign(new EventEmitter(), { destroyed: false, said: [], write(line) { this.said.push(JSON.parse(line)); this.emit('said') } })
  const events = new EventEmitter()
  // As in Harness: what the user has of `providers` replaces all that is inherited, and only `value` has the defaults filled in.
  const section = {
    ns: 'llm-pi-ai', schema: SCHEMA, user: providers ? { providers } : {}, base: { providers: inherited ?? {} }, revision: 1,
    get value() {
      const all = structuredClone({ ...this.base, ...this.user })
      for (const one of Object.values(all.providers)) one.models = one.models?.map(model => ({ maxTokens: 4096, ...model }))
      return all
    },
  }
  const world = { section, keys, sent: [], failing: false, outside: {}, unreadable: false }
  const hidden = value => JSON.parse(JSON.stringify(value, (key, one) => key === 'token' ? '[redacted]' : one))
  const all = {
    sdkSessionActivation: {},
    settings: {
      describe: ({ redactSecrets } = {}) => [{ ...section, ...Object.fromEntries(['value', 'user', 'base'].map(one => [one, (redactSecrets ? hidden : structuredClone)(section[one])])) }],
      mutate: async (ns, ops, revision) => {
        if (revision !== section.revision) throw Object.assign(new Error('changed since'), { code: 'SETTINGS_CONFLICT' })
        const next = structuredClone({ ...section.base, ...section.user })
        for (const { op, path, value } of ops) {
          const last = path.at(-1)
          const place = path.slice(0, -1).reduce((at, one) => at[one] ??= {}, next)
          if (op === 'set') place[last] = value
          else if (Array.isArray(place)) place.splice(Number(last), 1)
          // As Harness does: what is inherited there comes back.
          else if (path.reduce((at, one) => at?.[one], section.base) !== undefined) place[last] = path.reduce((at, one) => at[one], section.base)
          else delete place[last]
        }
        section.user = next
        section.revision += 1
      },
    },
    credentials: {
      describe: async ref => {
        if (world.unreadable) throw new Error('locked')
        world.whenReading?.()
        return { configured: ref in keys || ref in world.outside, source: world.outside[ref] }
      },
      describeRecord: async () => ({ configured: false }),
      set: async (ref, key) => { world.whenStoring?.(); if (world.failing) throw new Error(`cannot store ${key.slice(0, 12)}`); keys[ref] = key }, unset: async ref => { delete keys[ref]; world.whenUnset?.() },
    },
    llm: {
      listProviders: () => Object.keys(section.value.providers).map(id => ({ id })), listModels: async id => [{ id: 'big', name: `${id} big` }],
      listConfigurableProviders: () => [...new Set(['groq', ...declared ? Object.keys(section.value.providers) : []])].map(provider => ({ provider, settingsNs: section.ns, settingsPath: ['providers', provider], declared: provider !== 'groq', nativeAuth: { env: provider === 'groq' ? ['GROQ_API_KEY'] : [] } })),
      discoverModels: async (ns, request) => { world.sent.push(request); return world.found ?? [] },
    },
    ...services,
  }
  const undoing = []
  process.dshBloodLink = socket
  apply({
    agents, get: name => all[name], on: (name, does) => events.on(name, does),
    effect(execute) { const undo = execute(); undoing.push(undo); return undo },
    inject(names, does) { if (names.every(one => one === 'agents' || one in all)) does(this) },
  }, '/nonexistent/dsh-blood-test')
  const tell = (method, params) => socket.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: `live/${method}`, params: { sessionId: 's', ...params } })}\n`))
  // The next message of this kind.
  const next = async (method, fits = () => true, wait = 2000) => {
    for (;;) {
      const at = socket.said.findIndex(one => one.method === `live/${method}` && fits(one.params))
      if (at >= 0) return socket.said.splice(at, 1)[0].params
      await once(socket, 'said', { signal: AbortSignal.timeout(wait) })
    }
  }
  const question = () => next('ask', one => !one.gone)
  const form = (id, act, fields = {}) => tell('answer', { id, value: JSON.stringify({ act, fields }) })
  const unload = () => { for (const undo of undoing.splice(0).reverse()) undo?.() }
  return { socket, events, world, tell, next, question, form, unload }
}
const gate = more => ({ gate: { api: 'openai-completions', baseURL: 'https://old.example', models: [{ id: 'big' }], ...more } })

test('what cannot be done is always answered', async () => {
  const { tell, next } = start()
  for (const ask of [{ id: 'nobody' }, { id: 'groq', act: 'models' }, { id: 'groq', act: 'dance' }]) {
    tell('providers', ask)
    assert.equal((await next('providers')).gone, true)
    await next('said')
  }
})

test('a key that cannot be stored leaves no trace', async () => {
  const { world, tell, next, question } = start()
  world.failing = true
  tell('providers', { id: 'groq', act: 'setkey' })
  const { id, signIn } = await question()
  assert.equal(signIn, undefined)
  // Something else changes the settings while the key is typed.
  world.section.revision += 1
  tell('answer', { id, value: 'gsk-very-secret-key' })
  const { text } = await next('said')
  assert.match(text, /could not store/)
  assert.ok(!text.includes('gsk'))
  assert.deepEqual(world.section.user.providers, {})
  world.failing = false
  tell('providers', { id: 'groq', act: 'setkey' })
  tell('answer', { id: (await question()).id, value: 'gsk-very-secret-key' })
  assert.match((await next('said')).text, /key stored behind GROQ_API_KEY/)
  assert.deepEqual([world.keys, world.section.user.providers], [{ GROQ_API_KEY: 'gsk-very-secret-key' }, { groq: { apiKeyEnv: 'GROQ_API_KEY' } }])
})

test('what to do in the browser joins the question that is already asked', async () => {
  let given
  const authorization = {
    list: () => [{ key: 'llm-pi-ai/groq', label: 'Groq', methods: [{ id: 'web', label: 'Web' }] }],
    begin: async ({ interaction }) => {
      interaction.notify({})
      const code = interaction.prompt({ kind: 'text', message: 'Paste the code' })
      await settle()
      interaction.notify({ message: 'Open this', url: 'https://example.com/' })
      given = await code
      return { status: 'authorized' }
    },
  }
  const { world, tell, next, question } = start({ services: { authorization } })
  tell('providers', { id: 'groq', act: 'signin:web' })
  // Only these say that the agent waits for a sign-in.
  for (const { text, signIn } of [await question(), await question()]) assert.deepEqual([text, signIn], ['Waiting for the sign-in…', true])
  assert.equal((await question()).url, undefined)
  const { id, text, url, signIn } = await question()
  assert.deepEqual([text, url, signIn], ['Paste the code', 'https://example.com/', true])
  // The route is made with the settings of now, not those from before the sign-in.
  world.section.revision += 1
  tell('answer', { id, value: '42' })
  assert.equal((await next('said')).text, 'Signed in to groq.')
  assert.equal(given, '42')
  assert.deepEqual(world.section.user.providers, { groq: {} })
})

test('a saved key goes nowhere once the settings changed after the question', async () => {
  const { world, tell, question, form } = start({ providers: gate({ apiKeyEnv: 'GATE_API_KEY' }), keys: { GATE_API_KEY: 'k' } })
  tell('providers', { id: 'gate', act: 'edit' })
  form((await question()).id, 'fetch', { baseURL: 'https://new.example' })
  const { id, text } = await question()
  assert.match(text, /The saved GATE_API_KEY.* would be sent to https:\/\/new\.example/)
  world.section.revision += 1
  tell('answer', { id, value: 'yes' })
  assert.match((await question()).notice, /Settings changed elsewhere/)
  assert.deepEqual(world.sent, [])
})

test('a key that cannot be stored takes nothing else with it', async () => {
  const { world, tell, next, question } = start()
  world.failing = true
  world.whenStoring = () => { world.section.user.providers.groq.baseURL = 'https://mine.example'; world.section.revision += 1 }
  tell('providers', { id: 'groq', act: 'setkey' })
  tell('answer', { id: (await question()).id, value: 'gsk-very-secret-key' })
  await next('said')
  assert.deepEqual(world.section.user.providers, { groq: { baseURL: 'https://mine.example' } })
})

test('without a key chosen, one that would go along is named, also to the same address', async () => {
  const { tell, question, form } = start({ providers: gate({ apiKeyEnv: 'GATE_API_KEY', headers: { 'x-team': 'a' } }), keys: { GATE_API_KEY: 'k' } })
  tell('providers', { id: 'gate', act: 'edit' })
  form((await question()).id, '> key')
  form((await question()).id, 'fetch')
  assert.match((await question()).text, /GATE_API_KEY/)
})

const actions = async ({ tell, next }, id) => { tell('providers', { id }); return (await next('providers', one => one.items)).items }
const chosen = (items, act) => items.find(({ value }) => value.split(' ')[2] === act)

test('a shared key changes only for those who were named', async () => {
  const world = start({ providers: { ...gate({ apiKeyEnv: 'GROQ_API_KEY' }), groq: { apiKeyEnv: 'GROQ_API_KEY' }, other: { apiKeyEnv: 'OTHER_API_KEY' } }, keys: { GROQ_API_KEY: 'old' } })
  const { tell, next, question, world: { keys, section } } = world
  const items = await actions(world, 'groq')
  assert.match(chosen(items, 'setkey').detail, /^also the key of gate · stored by Harness as GROQ_API_KEY/)
  assert.match(chosen(items, 'clearkey').detail, /^also the key of gate · unset GROQ_API_KEY/)
  const act = name => chosen(items, name).value.split(' ').slice(2).join(' ')
  // Typed without having seen the names, or with others.
  for (const typed of ['setkey', 'clearkey', 'clearkey other', 'setkey gate,other']) {
    tell('providers', { id: 'groq', act: typed })
    assert.equal((await next('providers')).gone, true)
    assert.match((await next('said')).text, /nothing was changed, as GROQ_API_KEY is also the key of gate · look again/)
  }
  // One more came to share it after the list was shown.
  section.user.providers.late = { apiKeyEnv: 'GROQ_API_KEY' }
  for (const name of ['setkey', 'clearkey']) {
    tell('providers', { id: 'groq', act: act(name) })
    assert.match((await next('said')).text, /also the key of gate, late/)
  }
  delete section.user.providers.late
  // Or while the key was typed.
  tell('providers', { id: 'groq', act: act('setkey') })
  const { id, text } = await question()
  assert.match(text, /It becomes the key of gate too/)
  section.user.providers.late = { apiKeyEnv: 'GROQ_API_KEY' }
  tell('answer', { id, value: 'new' })
  assert.match((await next('said')).text, /changed meanwhile, so the key was not stored/)
  delete section.user.providers.late
  assert.deepEqual(keys, { GROQ_API_KEY: 'old' })
  tell('providers', { id: 'groq', act: act('setkey') })
  tell('answer', { id: (await question()).id, value: 'new' })
  assert.match((await next('said')).text, /key stored behind/)
  assert.deepEqual(keys, { GROQ_API_KEY: 'new' })
  // Clearing asks, and asks again about who came since; what is not agreed to is not done.
  const asks = async (answer, says) => {
    const { id, text, more } = await question()
    assert.match(text, says)
    assert.equal(more, false)
    answer(id)
  }
  tell('providers', { id: 'groq', act: act('clearkey') })
  await asks(id => { section.user.providers.late = { apiKeyEnv: 'GROQ_API_KEY' }; tell('answer', { id, value: 'yes' }) }, /^Delete the stored credential GROQ_API_KEY\?\ngate also use it/)
  await asks(id => tell('answer', { id, value: '' }), /\ngate, late also use it/)
  await settle()
  assert.deepEqual(keys, { GROQ_API_KEY: 'new' })
  delete section.user.providers.late
  tell('providers', { id: 'groq', act: act('clearkey') })
  await asks(id => { section.user.providers.groq.apiKeyEnv = 'MINE'; tell('answer', { id, value: 'yes' }) }, /gate/)
  assert.match((await next('said')).text, /changed meanwhile, so the key was not cleared/)
  assert.deepEqual(keys, { GROQ_API_KEY: 'new' })
  section.user.providers.groq.apiKeyEnv = 'GROQ_API_KEY'
  tell('providers', { id: 'groq', act: act('clearkey') })
  await asks(id => tell('answer', { id, value: 'yes' }), /gate/)
  assert.equal((await next('said')).text, 'groq: GROQ_API_KEY cleared')
  assert.deepEqual(keys, {})
})

test('a provider that is gone once its key is typed gets none', async () => {
  let there = true
  const llm = { listProviders: () => [], listConfigurableProviders: () => there ? [{ provider: 'groq', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'groq'] }] : [] }
  const { world, tell, next, question } = start({ services: { llm } })
  tell('providers', { id: 'groq', act: 'setkey' })
  const { id } = await question()
  there = false
  tell('answer', { id, value: 'gsk-very-secret-key' })
  assert.match((await next('said')).text, /changed meanwhile, so the key was not stored/)
  assert.deepEqual(world.keys, {})
})

test('the editor deletes no key that its provider stopped naming', async () => {
  const { world, tell, question, form } = start({ providers: gate({ apiKeyEnv: 'GATE_API_KEY' }), keys: { GATE_API_KEY: 'k', MINE: 'k' } })
  tell('providers', { id: 'gate', act: 'edit' })
  form((await question()).id, 'forget')
  const { id, text } = await question()
  assert.match(text, /Delete the stored credential GATE_API_KEY/)
  world.section.user.providers.gate.apiKeyEnv = 'MINE'
  tell('answer', { id, value: 'yes' })
  assert.match((await question()).notice, /Settings changed elsewhere · nothing was deleted/)
  assert.deepEqual(world.keys, { GATE_API_KEY: 'k', MINE: 'k' })
})

test('one more who shares a key while its state is read is asked about', async () => {
  const world = start({ providers: { groq: { apiKeyEnv: 'GROQ_API_KEY' } }, keys: { GROQ_API_KEY: 'old' } })
  world.world.whenReading = () => { world.world.section.user.providers.gate = { apiKeyEnv: 'GROQ_API_KEY' } }
  world.tell('providers', { id: 'groq', act: 'clearkey' })
  assert.match((await world.question()).text, /gate also use it/)
  assert.deepEqual(world.world.keys, { GROQ_API_KEY: 'old' })
})

test('one that finds a key by itself shares it, but not while it is not set up', async () => {
  const world = start({ providers: { ...gate({ apiKeyEnv: 'GROQ_API_KEY' }), groq: {} }, keys: { GROQ_API_KEY: 'old' } })
  const { tell, question, form, world: { section, keys } } = world
  tell('providers', { id: 'gate', act: 'edit' })
  const first = await question()
  assert.equal(first.options.find(({ id }) => id === 'shared').detail, 'shared with groq')
  form(first.id, 'save', { typed: '' })
  form((await question()).id, '> key')
  form((await question()).id, '> key')
  form((await question()).id, 'save', { typed: 'sk-new' })
  assert.match((await question()).text, /The typed key replaces GROQ_API_KEY for groq too/)
  assert.deepEqual(keys, { GROQ_API_KEY: 'old' })
  // A provider that is not set up reads nothing, but would be given a key that is another's.
  delete section.user.providers.groq
  assert.match(chosen(await actions(world, 'groq'), 'setkey').detail, /^also the key of gate/)
  const { tell: tellNext, question: ask } = start({ providers: gate({ apiKeyEnv: 'GROQ_API_KEY' }) })
  tellNext('providers', { id: 'gate', act: 'edit' })
  assert.equal((await ask()).options.some(({ id }) => id === 'shared'), false)
})

test('a key that is still set after clearing, or cannot be checked, is not called cleared', async () => {
  const providers = () => ({ groq: { apiKeyEnv: 'GROQ_API_KEY' }, ...gate({ apiKeyEnv: 'GATE_API_KEY' }) })
  const set = { GROQ_API_KEY: 'k', GATE_API_KEY: 'k' }
  const cases = [
    [world => { world.outside = { GROQ_API_KEY: 'env', GATE_API_KEY: 'env' } }, /still set outside Harness's store \(env\); remove it there/],
    [world => { world.whenUnset = () => { world.unreadable = true } }, /could not check whether \w+ was cleared/],
  ]
  for (const [prepare, says] of cases) {
    const catalog = start({ providers: providers(), keys: { ...set } })
    prepare(catalog.world)
    catalog.tell('providers', { id: 'groq', act: 'clearkey' })
    assert.match((await catalog.next('said')).text, says)
    const custom = start({ providers: providers(), keys: { ...set } })
    prepare(custom.world)
    custom.tell('providers', { id: 'gate', act: 'edit' })
    custom.form((await custom.question()).id, 'forget')
    custom.tell('answer', { id: (await custom.question()).id, value: 'yes' })
    assert.match((await custom.question()).notice, says)
  }
})

test('a failed sign-in repeats neither the reply nor what was typed', async () => {
  const reply = '{"access_token":"tok-secret"}'
  let fail
  const authorization = { list: () => [{ key: 'llm-pi-ai/groq', label: 'Groq', methods: [{ id: 'web', label: 'Web' }] }], begin: ({ interaction }) => fail(interaction) }
  const { tell, next, question } = start({ services: { authorization } })
  // The shapes Harness has, and what stays of each.
  for (const [message, left] of [
    [`Kimi Code token exchange response missing fields: ${reply}`, 'Kimi Code token exchange response missing fields: [details not shown]'],
    [`Token exchange returned invalid JSON. url=https://example.invalid; body=${reply}\n; details=x`, 'Token exchange returned invalid JSON. url=https://example.invalid;: [details not shown]'],
    ['Token exchange request failed; details=Error: tok-secret', 'Token exchange request failed;: [details not shown]'],
    ['Google token exchange: 400 invalid_grant tok-secret', 'Google token exchange: invalid_grant [details not shown]'],
    [`Refused ${reply}`, 'Refused: [details not shown]'],
    [`Unexpected token 't', "tok-secret" is not valid JSON`, 'the provider sent a reply that is not valid JSON'],
    ['Port 1455 is in use, probably by an unfinished login.', 'Port 1455 is in use, probably by an unfinished login.'],
  ]) {
    fail = async () => { throw new Error(message) }
    tell('providers', { id: 'groq', act: 'signin:web' })
    assert.equal((await next('said')).text, `Sign-in failed: ${left}`)
  }
  // Also only a part of it.
  fail = async ({ prompt }) => { throw new Error(`code ${(await prompt({ kind: 'text', message: 'Paste the code' })).slice(4, 16)} was refused`) }
  tell('providers', { id: 'groq', act: 'signin:web' })
  tell('answer', { id: (await next('ask', ({ text }) => text === 'Paste the code')).id, value: 'my-very-secret-code' })
  assert.equal((await next('said')).text, 'Sign-in failed: the reason is left out, as it repeats what was typed')
})

test('emptying a field of a model brings back no other, and keeps what the editor does not show', async () => {
  const models = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Bee', contextWindow: 2000, compat: { token: 'hush' } }, { id: 'c', name: 'Cee' }]
  const { socket, tell, next, question, form, world: { section } } = start({ inherited: gate({ models }) })
  const edit = async (at, act, fields) => {
    tell('providers', { id: 'gate', act: 'edit' })
    const first = await question()
    assert.match(first.options.find(({ id }) => id === 'fixed').detail, /declared by an inherited configuration layer/)
    assert.equal(first.options.some(({ id }) => id === 'remove'), false)
    form(first.id, `model ${at}`)
    const { id, options } = await question()
    form(id, act, { ...Object.fromEntries(options.filter(one => one.field).map(one => [one.id, one.value])), ...fields })
    form((await question()).id, 'save')
    assert.match((await next('said')).text, /provider saved/)
    return section.user.providers.gate.models
  }
  // While all is inherited, what is written is that, without the defaults.
  assert.deepEqual(await edit(2, 'save', { name: '' }), [models[0], models[1], { id: 'c' }])
  // Then the places are no longer those of what is inherited.
  await edit(0, 'remove')
  const [, { name, ...bee }] = models
  assert.deepEqual(await edit(0, 'save', { name: '' }), [bee, { id: 'c' }])
  assert.deepEqual(await edit(0, 'save', { contextWindow: '' }), [{ id: 'b', compat: bee.compat }, { id: 'c' }])
  assert.ok(!JSON.stringify(socket.said).includes('hush'))
})

test('a model that cannot be read as written is not changed', async () => {
  const models = [{ id: 'b', name: 'Bee', compat: { token: 'hush' } }]
  let section
  // Without redaction it says something else.
  const settings = { describe: ({ redactSecrets } = {}) => [{ ...section, ...redactSecrets ? {} : { user: {}, base: {}, value: {} } }], mutate: () => assert.fail('changed') }
  const world = start({ providers: gate({ models }), services: { settings } })
  section = world.world.section
  world.tell('providers', { id: 'gate', act: 'edit' })
  world.form((await world.question()).id, 'model 0')
  world.form((await world.question()).id, 'save', { id: 'b', name: '', contextWindow: '', maxTokens: '', input: '', reasoning: '' })
  world.form((await world.question()).id, 'save')
  assert.match((await world.question()).notice, /b cannot be read as written, so nothing was saved/)
})

test('a route that is inherited is not said to be removed', async () => {
  const world = start({ providers: { groq: {} }, inherited: { groq: {} } })
  assert.match(chosen(await actions(world, 'groq'), 'deactivate').detail, /not possible here: declared by an inherited/)
  world.tell('providers', { id: 'groq', act: 'deactivate' })
  assert.match((await world.next('said')).text, /declared by an inherited configuration layer; remove it there/)
  assert.deepEqual([world.world.section.revision, world.world.section.user.providers], [1, { groq: {} }])
})

test('queued prompts are asked for before there is an agent', async () => {
  const { tell, next } = start()
  tell('recall', { waiting: [], why: 'cancel', cleared: 2 })
  assert.deepEqual(await next('returned'), { sessionId: 's', why: 'cancel', ids: [], others: 2 })
})

test('headers take the saved key with them, so both are named', async () => {
  const { tell, question, form } = start({ providers: gate({ apiKeyEnv: 'GATE_API_KEY', headers: { 'x-team': 'a' } }), keys: { GATE_API_KEY: 'k' } })
  tell('providers', { id: 'gate', act: 'edit' })
  form((await question()).id, '> key')
  form((await question()).id, 'fetch', { baseURL: 'https://new.example' })
  const { text } = await question()
  assert.match(text, /GATE_API_KEY/)
  assert.match(text, /x-team/)
})

test('what an address lists is checked before it is offered', async () => {
  const { world, tell, question, form } = start({ providers: gate() })
  world.found = [{ id: 'a', contextWindow: -1, name: 7 }, { id: 'a' }, null, { id: '' }, { id: 'x'.repeat(5000) }, { id: 'b', contextWindow: 1000 }]
  tell('providers', { id: 'gate', act: 'edit' })
  const first = await question()
  assert.match(first.options.find(({ id }) => id === 'key').detail, /none/)
  form(first.id, 'fetch')
  assert.equal((await question()).text, 'Fetching available models…')
  assert.deepEqual((await question()).options.map(({ id, detail }) => [id, detail]), [['a', ''], ['b', '1k ctx']])
})

test('a new provider can be saved without the key that is there under its name', async () => {
  const { world, tell, next, question, form } = start({ keys: { GATE_API_KEY: 'k' } })
  tell('providers', { id: '+' })
  form((await question()).id, '< key', { provider: 'gate', baseURL: 'https://new.example', typed: '' })
  form((await question()).id, 'save')
  const { id, options } = await question()
  assert.deepEqual(options.map(one => one.id), ['', 'none', 'use'])
  tell('answer', { id, value: 'none' })
  assert.match((await next('said')).text, /custom provider added/)
  assert.equal(world.section.user.providers.gate.apiKeyEnv, undefined)
})

test('a provider that is saved without its key still tells which models are left', async () => {
  // Harness does not list the new provider yet either.
  const { world, tell, next, question, form } = start({ declared: false })
  world.failing = true
  tell('providers', { id: '+' })
  form((await question()).id, 'save', { provider: 'gate', baseURL: 'https://new.example', typed: 'sk-very-secret-key' })
  assert.deepEqual(await next('left'), { provider: 'gate', models: [] })
  const { id, notice } = await question()
  assert.match(notice, /the key was not stored.*Ctrl\+S retries/)
  assert.ok(!notice.includes('sk-very'), notice)
  world.failing = false
  form(id, 'reload')
  tell('answer', { id: (await question()).id, value: 'yes' })
  const again = await question()
  form(again.id, '< key')
  form((await question()).id, 'save', { typed: 'sk-very-secret-key' })
  await next('said', ({ text }) => text.includes('key stored'))
  assert.equal(world.keys.GATE_API_KEY, 'sk-very-secret-key')
})

test('reading again asks before it throws changes away, and an editor that was left asks nothing more', async () => {
  const { socket, tell, next, question, form } = start({ providers: gate() })
  tell('providers', { id: 'gate', act: 'edit' })
  form((await question()).id, 'reload', { displayName: 'Mine' })
  const { id, title } = await question()
  assert.equal(title, 'Reload')
  tell('answer', { id, value: '' })
  const back = await question()
  assert.equal(back.options.find(one => one.id === 'displayName').value, 'Mine')
  form(back.id, 'nothing')
  tell('answer', { id: back.id, left: true })
  assert.match((await next('said')).text, /the editor was left/)
  await settle()
  assert.equal(socket.said.filter(one => one.method === 'live/ask' && !one.params.gone).length <= 1, true)
})

test('only what belongs to the session is stopped, and /work is read only while it is open', async () => {
  const { events, tell, next, socket } = start({ services: { subagents: { listDescendants: async () => [], capacityOf: () => ({ running: 0, limit: 8 }), interrupt: () => assert.fail('stopped') } } })
  events.emit('subagent/start', { runId: 'r', id: 'kid', parentSessionId: 'other', local: true })
  tell('act', { key: 'kid', act: 'stop' })
  assert.deepEqual(await next('acted'), { sessionId: 's', text: 'It belongs to another session.', bad: true })
  tell('work', { open: true, show: '' })
  await next('board')
  tell('work', { open: false, show: '' })
  events.emit('subagent/start', { runId: 'q', id: 'mine', parentSessionId: 's', local: true })
  await new Promise(done => setTimeout(done, 400))
  assert.equal(socket.said.some(one => one.method === 'live/board'), false)
})

test('starts 20 ms apart share delayed name lookups and stay far below one lookup each', async () => {
  let calls = 0
  const all = Array.from({ length: 100 }, (_, index) => ({ id: `kid-${index}`, label: `agent-${index}`, mode: 'continuable' }))
  const subagents = {
    listDescendants: async () => {
      calls += 1
      await new Promise(done => setTimeout(done, 5))
      return all
    },
    capacityOf: () => ({ running: 0, limit: 8 }),
  }
  const { events, next } = start({ services: { subagents } })
  for (let index = 0; index < 100; index += 1) {
    events.emit('subagent/start', { runId: `r${index}`, id: `kid-${index}`, parentSessionId: 's', local: true })
    if (index < 99) await new Promise(done => setTimeout(done, 20))
  }
  const { rows } = await next('crew', params => params.rows.length === 100 && params.rows.every(row => row.name.startsWith('agent-')), 5000)
  assert.ok(calls < 30, `expected far fewer than 100 lookups, got ${calls}`)
  assert.deepEqual(rows.map(row => row.name).sort(), all.map(one => one.label).sort())
})

test('a start during a name lookup asks for another lookup afterwards', async () => {
  let calls = 0
  let release
  const gate = new Promise(done => { release = done })
  const all = Array.from({ length: 2 }, (_, index) => ({ id: `kid-${index}`, label: `agent-${index}`, mode: 'continuable' }))
  const subagents = {
    listDescendants: async () => {
      calls += 1
      if (calls === 1) {
        await gate
        return all.slice(0, 1)
      }
      return all
    },
    capacityOf: () => ({ running: 0, limit: 8 }),
  }
  const { events, next } = start({ services: { subagents } })
  events.emit('subagent/start', { runId: 'r0', id: 'kid-0', parentSessionId: 's', local: true })
  while (calls < 1) await new Promise(done => setTimeout(done, 5))
  events.emit('subagent/start', { runId: 'r1', id: 'kid-1', parentSessionId: 's', local: true })
  assert.equal(calls, 1)
  release()
  const { rows } = await next('crew', params => params.rows.length === 2 && params.rows.every(row => row.name.startsWith('agent-')))
  assert.equal(calls, 2)
  assert.deepEqual(rows.map(row => row.name).sort(), all.map(row => row.label).sort())
})

test('unloading the plugin gives up the name lookups and reports that wait', async () => {
  let calls = 0
  let release
  const gate = new Promise(done => { release = done })
  const named = [{ id: 'kid', label: 'scout', mode: 'continuable' }]
  const launch = () => {
    const world = start({ services: { subagents: { listDescendants: async () => { calls += 1; await gate; return named }, capacityOf: () => ({ running: 0, limit: 8 }) } } })
    world.socket.destroySoon = () => { world.socket.destroyed = true }
    return world
  }
  const begin = ({ events }, id) => events.emit('subagent/start', { runId: id, id, parentSessionId: 's', local: true })
  const crews = ({ socket }) => socket.said.filter(one => one.method === 'live/crew').length

  // One that waits for its turn.
  const waiting = launch()
  begin(waiting, 'kid')
  waiting.unload()
  await new Promise(done => setTimeout(done, 250))
  assert.deepEqual([calls, crews(waiting)], [0, 0])

  // One that runs, and was asked for again meanwhile.
  const running = launch()
  begin(running, 'kid')
  while (calls < 1) await new Promise(done => setTimeout(done, 5))
  begin(running, 'other')
  running.unload()
  const before = crews(running)
  release()
  await new Promise(done => setTimeout(done, 250))
  assert.deepEqual([calls, crews(running)], [1, before])
})

test('a subagent shows what it writes, and the first byte of a job is kept', async () => {
  let text = ''
  const jobs = {
    list: () => [{ id: 'j', kind: 'bash', label: 'x', status: 'running', startedAt: 1 }, { id: 'waited-for', kind: 'bash', label: 'y', status: 'running', startedAt: 1, attached: true }],
    readAt: (id, from) => ({ chunks: from < text.length ? [{ text: text.slice(from) }] : [], next: text.length }),
  }
  const { events, tell, next } = start({ services: { jobs, subagents: { listDescendants: async () => [], capacityOf: () => ({ running: 1, limit: 8 }) } } })
  events.emit('subagent/start', { runId: 'r', id: 'kid', parentSessionId: 's', local: true })
  // It is writing: a thought, and two blocks of text.
  for (const [type, index, text] of [['text', 0, 'Soon'], ['reasoning', 1, 'Hm'], ['text', 2, 'Do'], ['text', 2, 'ne']]) {
    events.emit('agent/assistant-stream', { agent: { session: { id: 'kid' } }, frame: { type: 'chunk', chunk: { type: `${type}-delta`, index, text } } })
  }
  tell('work', { open: true, show: 'j' })
  const { rows } = await next('board')
  assert.deepEqual(rows.find(({ key }) => key === 'kid').texts.at(-1), ['Latest', 'Soon\nDone'])
  assert.deepEqual(rows.map(({ key, section }) => [key, section]).sort(), [['j', 0], ['kid', 0]])
  assert.deepEqual((await next('output')).parts, [])
  text = 'a'
  assert.deepEqual((await next('output')).parts, [['', 'a']])
})

test('a job shows its description, its label in the details, or its kind', async () => {
  const jobs = {
    list: () => [
      { id: 'described', kind: 'bash', label: 'sleep 9', description: 'Watch the build\nsecond line', status: 'running', startedAt: 1 },
      { id: 'labelled', kind: 'bash', label: 'make test', status: 'running', startedAt: 2 },
      { id: 'bare', kind: 'bash', status: 'running', startedAt: 3 },
    ],
  }
  const { tell, next } = start({ services: { jobs } })
  tell('work', { open: true, show: '' })
  const { rows } = await next('board')
  const byKey = Object.fromEntries(rows.filter(({ job }) => job).map(row => [row.key, row]))
  assert.deepEqual([byKey.described.name, byKey.labelled.name, byKey.bare.name], ['Watch the build\nsecond line', 'make test', 'bash'])
  assert.deepEqual(byKey.described.texts, [['Command', 'sleep 9']])
  assert.deepEqual(byKey.labelled.texts, [])
  assert.deepEqual(byKey.bare.texts, [])
})

test('a subagent that is opened while it writes shows each block, and stored thoughts keep their times', async () => {
  const stream = [{ type: 'reasoning-chunks', index: 0, time0: 5, dt: [1, 2], texts: ['a', 'b', 'c'] }, { type: 'text-chunks', index: 1, time0: 9, dt: [], texts: ['d'] }]
  const agent = { status: 'running', model: { current: () => ({}) }, session: { id: 'kid', seq: 1, readEvents: async () => [{ seq: 0, type: 'assistant/message', data: { message: { content: [] }, stream } }, { seq: 1, type: 'assistant/message', data: { message: { content: [] }, stream: [null, { type: 'reasoning-chunks', index: 0, time0: 5, dt: 7 }] } }] } }
  const { events, tell, next, socket } = start({ agents: new Map([['kid', agent]]) })
  events.emit('subagent/start', { runId: 'r', id: 'kid', parentSessionId: 's', local: true })
  const write = (type, index, text) => events.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: `${type}-delta`, index, text } } })
  // What an earlier message wrote is over.
  write('text', 0, 'Before')
  events.emit('agent/assistant-stream', { agent, frame: { type: 'end' } })
  for (const [type, index, text] of [['reasoning', 0, 'Hm'], ['text', 1, 'One'], ['reasoning', 2, 'So'], ['text', 3, 'T'], ['text', 3, 'wo']]) {
    write(type, index, text)
  }
  tell('watch', { child: 'kid', id: '1' })
  assert.deepEqual((await next('past')).event.data.stream, [{ type: 'reasoning-chunks', index: 0, time0: 5, dt: [3] }])
  await next('watched')
  await settle()
  assert.deepEqual(socket.said.filter(({ method }) => ['live/thought', 'live/text'].includes(method)).map(({ method, params }) => [method, params.block, params.text]),
    [['live/thought', 0, 'Hm'], ['live/text', 1, 'One'], ['live/thought', 2, 'So'], ['live/text', 3, 'Two']])
})

test('what a subagent does while its log is read is shown once, in order', async () => {
  const say = seq => ({ seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${seq}` }] } })
  const log = [say(0), say(1)]
  let reads = 0
  const session = {
    id: 'kid', get seq() { return log.length },
    readEvents: async (from, to) => {
      const found = log.slice(from, to)
      // Two more reads find that it went on.
      if (reads++ < 2) { await flush(); log.push(say(log.length)) }
      return found
    },
  }
  const { tell, next, socket } = start({ agents: new Map([['kid', { status: 'running', model: { current: () => ({}) }, session }]]) })
  tell('watch', { child: 'kid', id: '1' })
  await next('watched')
  assert.deepEqual(socket.said.filter(({ method }) => method === 'live/past').map(({ params }) => params.event.data.content[0].text), ['0', '1', '2', '3'])
})

test('a turn is shown with the last changes announced for it', async () => {
  const changes = (seq, turn) => ({ seq, type: 'workspace/changes', data: { turn } })
  const log = [{ seq: 0, type: 'turn/start', data: {} }, changes(1, 1), changes(2, 1), { seq: 3, type: 'turn/start', data: {} }, changes(4, 2), changes(5, 2)]
  const session = { seq: log.length, readEvents: async (from, to) => log.slice(from, to) }
  const asked = []
  const services = {
    // The outline is as of event 4: what came after it is not in it yet.
    sessionProjections: { getProjections: () => ({ asOfSeq: 4, values: { turnOutline: [{ turn: 1, seq: 0, prompt: 'a' }, { turn: 2, seq: 3, prompt: 'b' }] } }) },
    workspaceChanges: { summary: (id, seq) => { asked.push(seq); return { total: seq } } },
  }
  const { tell, socket } = start({ agents: new Map([['s', { session }]]), services })
  tell('review', { n: 1, see: { page: 'turns' } })
  await settle()
  assert.deepEqual(asked, [4, 2])
  assert.ok(JSON.stringify(socket.said).includes('Δ 2'))
})

test('a Harness that never offers its services is reported', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const said = []
  process.dshBloodLink = { write: line => said.push(JSON.parse(line)) }
  apply({ effect(execute) { execute() }, inject() {} }, '/nonexistent/dsh-blood-test')
  t.mock.timers.tick(5000)
  assert.deepEqual(said.map(({ method }) => method), ['live/waiting'])
})

// Runs `does` as if by a Harness of version 9.8.7-test.
const asHarness = does => {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-blood-version-'))
  const pkg = join(folder, 'node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(folder, 'entry.js'), '')
  writeFileSync(join(pkg, 'package.json'), '{"version":"9.8.7-test"}')
  const before = process.argv[1]
  try { process.argv[1] = join(folder, 'entry.js'); does() } finally {
    process.argv[1] = before
    rmSync(folder, { recursive: true, force: true })
  }
}

test('the warning waits for the link, and names the Harness version', t => asHarness(() => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  delete process.dshBloodLink
  apply({ effect(execute) { execute() }, inject() {} }, '/nonexistent/dsh-blood-test')
  t.mock.timers.tick(5000)
  const said = []
  process.dshBloodLink = { write: line => said.push(JSON.parse(line)) }
  t.mock.timers.tick(5000)
  assert.deepEqual(said.map(({ method, params }) => [method, params.harness]), [['live/waiting', '9.8.7-test']])
}))

test('live/ready names the Harness version', () => asHarness(() => {
  const { socket } = start()
  assert.equal(socket.said.find(({ method }) => method === 'live/ready').params.harness, '9.8.7-test')
}))

test('the tested Harness is the one CI installs and the guide names', () => {
  const [, tested] = /const HARNESS: str = "([^"]+)"/.exec(readFileSync(new URL('../src/session.blood', import.meta.url), 'utf8'))
  assert.ok(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').includes(`HARNESS: ${tested} `))
  assert.ok(readFileSync(new URL('../docs/install.md', import.meta.url), 'utf8').includes(`@deepseek-ai/dsh@${tested}`))
})

// `/settings` with the rows of a profile, of which the tool's cannot be saved.
const chooser = change => {
  const row = { options: { id: 'subagent-model-selection-settings', config: { enabled: false, allowedModels: [] } }, fiber: {} }
  const tool = { options: { id: 'tool-subagent', config: {} }, fiber: {} }
  let checks = 0
  const edit = async (entry, does) => {
    const next = does(entry.options.config)
    if (entry === tool && ++checks > 0) { change?.(row); throw new Error('/secret/path cannot be written') }
    entry.options.config = next
  }
  return { row, configEditor: { entries: () => [row, tool], edit, configuration: () => [] } }
}
const editable = config => {
  const row = { options: { id: 'subagent-model-selection-settings', config }, fiber: {} }
  const tool = { options: { id: 'tool-subagent', config: { modelSelection: true, modelDiscovery: true } }, fiber: {} }
  const edit = async (entry, does) => { entry.options.config = does(entry.options.config) }
  return { row, configEditor: { entries: () => [row, tool], edit, configuration: () => [] } }
}
const allowed = async ({ tell, next }, value) => {
  tell('settings', { open: true })
  const { rows } = await next('settings', one => one.rows.length > 0)
  tell('set', { id: 'allowed', value, revision: rows[0].revision })
  return (await next('settings', one => one.done !== undefined)).done
}

test('a setting that cannot be saved is taken back, without the words of Harness', async () => {
  const { row, configEditor } = chooser()
  assert.equal(await allowed(start({ services: { configEditor } }), 'p/one'), 'Harness could not update this setting.')
  assert.deepEqual(row.options.config, { enabled: false, allowedModels: [] })
  for (const strange of ['', 'one', '/one', 'p/', `p/${'x'.repeat(600)}`]) assert.equal(await allowed(start({ services: { configEditor } }), strange), 'That is not a model.')
})

test('one that is half saved says so', async () => {
  const { configEditor } = chooser(row => { row.options.config = { ...row.options.config, allowedModels: [{ provider: 'p', model: 'other' }] } })
  assert.match(await allowed(start({ services: { configEditor } }), 'p/one'), /models were saved and then changed in another window/)
})

test('settings that cannot be read do not hide the others', async () => {
  const { configEditor } = chooser()
  const settings = { describe: () => { throw new Error('broken') } }
  const { tell, next } = start({ services: { configEditor, settings } })
  tell('settings', { open: false })
  assert.deepEqual((await next('settings')).rows.map(({ id }) => id), ['allowed', 'default'])
})

test('a review page has a limit for all of its text', async () => {
  const events = Array.from({ length: 100 }, (_, seq) => ({ seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '日'.repeat(9000) }] } }))
  const { tell, next } = start({ agents: new Map([['s', { session: { seq: 100, readEvents: async (from, to) => events.slice(from, to) } }]]) })
  tell('review', { n: 1, see: { page: 'older' } })
  const page = await next('review')
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1.1 * 2 ** 20)
  assert.match(page.rows.at(-1).text, /62 more rows are too long to show/)
})

test('a command of a plugin runs by itself, and a new one is told', async () => {
  const known = [{ name: 'land', description: 'Lands' }]
  const ran = []
  const execute = async (agent, line, attachments, signal) => {
    ran.push(line)
    if (line === '/hang') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    if (line === '/crash') { events.emit('session/event', { id: 's' }, { type: 'command/done', data: {} }); throw new Error('broke') }
    if (line === '/early') throw new Error('disk full')
    return line.startsWith('/land') ? { commandId: 'c', result: { kind: 'success' } } : undefined
  }
  const { socket, events, tell, next } = start({ agents: new Map([['s', {}]]), services: { commands: { list: agent => agent ? [...known, { name: 'plan' }, { name: 'mine' }] : known, find: (agent, name) => name === 'mine' && agent ? execute : name, execute }, schedule: { catalog: async () => [] } } })
  const end = id => next('command-end', one => one.id === id)
  tell('command', { id: '1', command: '/land  a b' })
  assert.equal((await end('1')).bad, undefined)
  assert.deepEqual(ran, ['/land  a b'])
  tell('command', { id: '2', command: '/gone now' })
  assert.match((await end('2')).bad, /offers \/gone any more/)
  // Harness has recorded why, so it is not said twice.
  tell('command', { id: '3', command: '/crash' })
  assert.equal((await end('3')).bad, undefined)
  tell('command', { id: '6', command: '/early' })
  assert.equal((await end('6')).bad, 'disk full')
  // This agent's own is not the one that was listed, if any was.
  tell('command', { id: '7', command: '/mine' })
  assert.match((await end('7')).bad, /different command/)
  assert.ok(!ran.includes('/mine'))
  tell('command', { id: '4', command: '/hang' })
  await settle()
  tell('unshell', { id: '4' })
  await end('4')
  // Without its session there is nothing to run it in.
  tell('command', { sessionId: 'other', id: '5', command: '/land' })
  assert.equal((await next('error')).id, '5')

  // Nothing is told before the menu was asked for, and then only what changed.
  known.push({ name: 'second' })
  events.emit('commands/change')
  await settle()
  assert.ok(!socket.said.some(({ method }) => method === 'live/commands'))
  tell('commands', {})
  assert.deepEqual((await next('commands')).commands.map(({ name }) => name).sort(), ['land', 'plan', 'second'])
  events.emit('commands/change')
  known.push({ name: 'third' })
  events.emit('commands/change')
  assert.equal((await next('commands')).commands.length, 4)
  known.pop()
  events.emit('commands/change')
  assert.equal((await next('commands')).commands.length, 3)
  events.emit('commands/change')
  await settle()
  assert.ok(!socket.said.some(({ method }) => method === 'live/commands'))
})

test('models are shown in part while a provider takes long, and one that fails says why', async () => {
  let late
  const llm = {
    listProviders: () => [{ id: 'slow' }, { id: 'bad' }, { id: 'good' }],
    listModels: id => id === 'good' ? Promise.resolve([{ id: 'big', name: 'Big' }]) : id === 'bad' ? Promise.reject(new Error('no\nroute')) : new Promise(done => { late = done }),
  }
  const { tell, next } = start({ services: { llm } })
  tell('models', {})
  const good = { route: 'good/big', name: 'Big' }
  const bad = { down: 'bad', why: 'no route' }
  assert.deepEqual((await next('models')).models, [bad, good])
  late([{ id: 'one' }])
  assert.deepEqual((await next('models')).models, [{ route: 'slow/one' }, bad, good])
})

test('a provider that answers late is shown without waiting for the slowest', async () => {
  const llm = {
    listProviders: () => [{ id: 'late' }, { id: 'stuck' }],
    listModels: id => new Promise(done => { if (id === 'late') setTimeout(done, 400, [{ id: 'one' }]) }),
  }
  const { tell, next } = start({ services: { llm } })
  tell('models', {})
  assert.deepEqual((await next('models')).models, [{ route: 'late/one' }])
})

test('opening one provider lists only its models', async () => {
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'one' }, { id: 'two' }],
    listModels: async id => { calls.push(id); return [{ id: 'big', name: `${id} big` }] },
  }
  const { tell, next } = start({ services: { llm } })
  tell('models', { of: 'one' })
  assert.deepEqual(await next('models'), { models: [{ route: 'one/big', name: 'one big' }], of: 'one' })
  assert.deepEqual(calls, ['one'])
})

test('concurrent model lists share one provider read', async () => {
  const calls = []
  let end
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: id => {
      calls.push(id)
      return new Promise(done => { end = () => done([{ id: 'big', name: 'Big' }]) })
    },
  }
  const { tell, next } = start({ services: { llm } })
  tell('models', {})
  tell('models', { of: 'one' })
  await settle()
  assert.deepEqual(calls, ['one'])
  end()
  assert.deepEqual(await next('models', one => one.of === undefined), { models: [{ route: 'one/big', name: 'Big' }] })
  assert.deepEqual(await next('models', one => one.of === 'one'), { models: [{ route: 'one/big', name: 'Big' }], of: 'one' })
})

test('a catalog change restarts a model list at once and its answer is not lost', async () => {
  const calls = []
  const ends = []
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: id => {
      calls.push(id)
      return new Promise(done => { ends.push(done) })
    },
  }
  const { events, world, tell, next, socket } = start({ services: { llm } })
  tell('models', { of: 'one' })
  await settle()
  assert.equal(calls.length, 1)
  world.section.revision += 1
  events.emit('settings/document-updated', 'llm-pi-ai', world.section.revision)
  await settle()
  // The stale read is dropped and a fresh one starts without waiting for it.
  assert.equal(calls.length, 2)
  assert.ok(!socket.said.some(one => one.method === 'live/models'))
  ends[0]([{ id: 'old', name: 'Old' }])
  await settle()
  assert.ok(!socket.said.some(one => one.method === 'live/models'))
  ends[1]([{ id: 'new', name: 'New' }])
  assert.deepEqual(await next('models'), { models: [{ route: 'one/new', name: 'New' }], of: 'one' })
})

test('a scoped model list still lets settings fill in every provider', async () => {
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'one' }, { id: 'two' }],
    listModels: async id => { calls.push(id); return [{ id: 'big', name: `${id} big` }] },
  }
  const { configEditor } = chooser()
  const { tell, next } = start({ services: { configEditor, llm } })
  tell('models', { of: 'one' })
  await next('models')
  assert.deepEqual(calls, ['one'])
  tell('settings', { open: false })
  await next('settings')
  const full = (await next('settings')).rows.find(({ id }) => id === 'allowed')
  assert.deepEqual(calls, ['one', 'one', 'two'])
  assert.deepEqual(full.choices.map(one => one.value).sort(), ['one/big', 'two/big'])
})

test('a background model refresh after a change sends no done', async () => {
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async () => { throw new Error('down') },
  }
  const { configEditor } = editable({ enabled: true, allowedModels: [{ provider: 'one', model: 'old' }] })
  const { tell, next, socket } = start({ services: { configEditor, llm } })
  tell('settings', { open: true })
  const first = await next('settings')
  await next('settings')
  const revision = first.rows.find(one => one.id === 'allowed').revision
  const before = socket.said.length
  tell('set', { id: 'allowed', value: 'one/new', revision })
  await settle()
  const messages = socket.said.slice(before).filter(one => one.method === 'live/settings').map(one => one.params)
  assert.equal(messages.filter(one => one.done !== undefined).length, 1)
  assert.equal(messages.find(one => one.done !== undefined).done, '')
  assert.ok(messages.some(one => one.done === undefined))
})

test('a catalog change restarts /models at once and keeps finished providers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const llm = {
    listProviders: () => [{ id: 'good' }, { id: 'stuck' }],
    listModels: id => id === 'good' ? Promise.resolve([{ id: 'g', name: 'Good' }]) : new Promise(() => {}),
  }
  const { events, tell, socket } = start({ services: { llm } })
  tell('models', {})
  await flush()
  events.emit('llm/models-updated')
  await flush()
  t.mock.timers.tick(400)
  await flush()
  const sent = socket.said.filter(one => one.method === 'live/models')
  assert.ok(sent.some(one => one.params.models?.some(model => model.route === 'good/g' && model.name === 'Good')))
  assert.ok(!sent.some(one => one.params.models?.some(model => model.down)))
})

test('repeated catalog changes still end with one final model answer', async () => {
  const ends = []
  let calls = 0
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: () => {
      calls += 1
      return new Promise(done => ends.push(done))
    },
  }
  const { events, tell, next, socket } = start({ services: { llm } })
  tell('models', { of: 'one' })
  await settle()
  assert.equal(calls, 1)
  events.emit('llm/models-updated')
  await settle()
  assert.equal(calls, 2)
  events.emit('llm/models-updated')
  await settle()
  assert.equal(calls, 3)
  assert.ok(!socket.said.some(one => one.method === 'live/models'))
  ends[0]([{ id: 'old0', name: 'Old0' }])
  ends[1]([{ id: 'old1', name: 'Old1' }])
  await settle()
  assert.ok(!socket.said.some(one => one.method === 'live/models'))
  ends[2]([{ id: 'new', name: 'New' }])
  assert.deepEqual(await next('models'), { models: [{ route: 'one/new', name: 'New' }], of: 'one' })
})

test('settings fill in their models after a catalog change during the first listing', async () => {
  let calls = 0
  let endFirst
  let endSecond
  const llm = {
    listProviders: () => [{ id: 'deepseek' }],
    listModels: () => {
      calls += 1
      return new Promise(done => { if (calls === 1) endFirst = done; else endSecond = done })
    },
  }
  const { configEditor } = editable({ enabled: false, allowedModels: [] })
  const { events, world, tell, next } = start({ services: { configEditor, llm } })
  tell('settings', { open: false })
  const first = await next('settings')
  assert.deepEqual(first.rows.find(one => one.id === 'allowed').choices, [])
  await settle()
  assert.equal(calls, 1)
  tell('settings', { open: true })
  const second = await next('settings')
  assert.deepEqual(second.rows.find(one => one.id === 'allowed').choices, [])
  world.section.revision += 1
  events.emit('settings/document-updated', 'llm-deepseek', world.section.revision)
  await settle()
  assert.equal(calls, 2)
  endFirst([{ id: 'old', name: 'Old' }])
  await settle()
  endSecond([{ id: 'deepseek-chat', name: 'DeepSeek Chat' }])
  const final = await next('settings', one => one.rows.some(row => row.id === 'allowed' && row.choices.some(choice => choice.value === 'deepseek/deepseek-chat')))
  assert.deepEqual(final.rows.find(one => one.id === 'allowed').choices.map(one => one.value), ['deepseek/deepseek-chat'])
})

test('F5 in the model list reads providers again', async () => {
  const calls = []
  let version = 'Old'
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async id => {
      calls.push(id)
      return [{ id: 'big', name: `${version} one` }]
    },
  }
  const { configEditor } = editable({ enabled: false, allowedModels: [] })
  const { tell, next } = start({ services: { configEditor, llm } })
  tell('settings', { open: true })
  await next('settings')
  await next('settings', one => one.rows.some(row => row.id === 'allowed' && row.choices.some(choice => choice.value === 'one/big' && choice.label === 'Old one')))
  assert.deepEqual(calls, ['one'])
  version = 'New'
  tell('settings', { open: true })
  await next('settings')
  await next('settings', one => one.rows.some(row => row.id === 'allowed' && row.choices.some(choice => choice.value === 'one/big' && choice.label === 'New one')))
  assert.deepEqual(calls, ['one', 'one'])
})

test('a provider that timed out is read again next time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let endSecond
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: () => {
      calls += 1
      return new Promise(done => { if (calls > 1) endSecond = done })
    },
  }
  const { tell, next } = start({ services: { llm } })
  tell('models', { of: 'one' })
  await flush()
  assert.equal(calls, 1)
  t.mock.timers.tick(6000)
  await flush()
  assert.deepEqual(await next('models'), { models: [{ down: 'one', why: 'timed out' }], of: 'one' })
  tell('models', { of: 'one' })
  await flush()
  assert.equal(calls, 2)
  endSecond([{ id: 'big', name: 'New' }])
  assert.deepEqual(await next('models'), { models: [{ route: 'one/big', name: 'New' }], of: 'one' })
})

test('/models answers while the catalog keeps changing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async () => {
      calls += 1
      await new Promise(done => setTimeout(done, 200))
      return [{ id: 'm', name: 'M' }]
    },
  }
  const { events, tell, socket } = start({ services: { llm } })
  tell('models', { of: 'one' })
  await flush()
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(100)
    await flush()
    events.emit('llm/models-updated')
    await flush()
  }
  const answered = socket.said.find(one => one.method === 'live/models')
  assert.ok(answered)
  assert.deepEqual(answered.params, { models: [{ route: 'one/m', name: 'M' }], of: 'one' })
  assert.equal(calls, 4)
})

test('/models stops restarting when the listing itself changes the catalog', async () => {
  let calls = 0
  let events
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async () => {
      calls += 1
      if (calls <= 20) events.emit('llm/models-updated')
      return [{ id: 'm', name: 'M' }]
    },
  }
  const started = start({ services: { llm } })
  events = started.events
  started.tell('models', { of: 'one' })
  await flush()
  await flush()
  assert.equal(calls, 4)
  assert.ok(started.socket.said.some(one => one.method === 'live/models' && one.params.models?.[0]?.route === 'one/m'))
})

test('settings answer while the catalog keeps changing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async () => {
      calls += 1
      await new Promise(done => setTimeout(done, 200))
      return [{ id: 'm', name: 'M' }]
    },
  }
  const { configEditor } = editable({ enabled: false, allowedModels: [] })
  const { events, tell, next } = start({ services: { configEditor, llm } })
  tell('settings', { open: true })
  await flush()
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(100)
    await flush()
    events.emit('llm/models-updated')
    await flush()
  }
  await next('settings', one => one.rows.some(row => row.id === 'allowed' && row.choices.some(choice => choice.value === 'one/m')))
  assert.equal(calls, 4)
})

test('settings stop restarting when the listing itself changes the catalog', async () => {
  let calls = 0
  let events
  const llm = {
    listProviders: () => [{ id: 'one' }],
    listModels: async () => {
      calls += 1
      if (calls <= 20) events.emit('llm/models-updated')
      return [{ id: 'm', name: 'M' }]
    },
  }
  const { configEditor } = editable({ enabled: false, allowedModels: [] })
  const started = start({ services: { configEditor, llm } })
  events = started.events
  started.tell('settings', { open: true })
  await flush()
  await flush()
  assert.equal(calls, 4)
  assert.ok(started.socket.said.some(one => one.method === 'live/settings' && one.params.rows.some(row => row.id === 'allowed' && row.choices.some(choice => choice.value === 'one/m'))))
})

test('titles are read only when asked for, and again only from a log that changed', async () => {
  const world = { reads: [], open: 0, revision: 1, title: 'Plan' }
  const services = {
    sessionQuery: {
      listSessions: async () => ['a', 'b', 'c'].map((id, i) => ({ header: { id, cwd: '/w', createdAt: 9 - i } })),
      observeSession: async id => {
        world.reads.push(id)
        if (id === 'b') throw new Error('corrupt')
        world.open += 1
        return { data: id, [Symbol.dispose]() { world.open -= 1 } }
      },
    },
    sessionProjections: { getProjections: id => ({ values: { title: id === 'a' ? world.title : null } }) },
    sessionPersistence: { stat: async () => ({ revision: world.revision }) },
  }
  const { tell, next } = start({ services })
  const listed = async () => { tell('sessions', {}); return (await next('sessions')).sessions.map(({ title }) => title) }
  const read = async () => { world.reads = []; tell('titles', { id: '7', ids: ['a', 'b', 'c'] }); return next('titles') }
  assert.deepEqual(await listed(), [undefined, undefined, undefined])
  assert.deepEqual(world.reads, [])
  assert.deepEqual(await read(), { id: '7', titles: [{ id: 'a', title: 'Plan' }, { id: 'c' }] })
  assert.deepEqual(await listed(), ['Plan', undefined, undefined])
  await read()
  assert.deepEqual(world.reads, ['b'])
  Object.assign(world, { revision: 2, title: 'Better plan' })
  assert.equal((await read()).titles[0].title, 'Better plan')
  assert.equal(world.open, 0)
})

// Sessions whose titles are read when `world.end(id, title)` says so, or at once if they are called fast.
const slowTitles = () => {
  const world = { waits: [], end: (id, title) => world.waits.splice(world.waits.findIndex(one => one.id === id), 1)[0].resolve(title) }
  const seen = title => ({ data: title, [Symbol.dispose]() {} })
  const services = {
    sessionQuery: { observeSession: id => id === 'fast' ? seen('The fast') : new Promise(done => { world.waits.push({ id, resolve: title => done(seen(title)) }) }) },
    sessionProjections: { getProjections: title => ({ values: { title } }) },
  }
  return { ...start({ services }), world }
}

test('a title that takes long holds up neither the others nor the next ones', async () => {
  const { world, tell, next } = slowTitles()
  tell('titles', { id: '7', ids: ['slow', 'fast'] })
  assert.deepEqual(await next('titles'), { id: '7', titles: [{ id: 'fast', title: 'The fast' }] })
  world.end('slow', 'The slow')
  assert.deepEqual(await next('titles'), { id: '7', titles: [{ id: 'slow', title: 'The slow' }], more: true })
})

test('while many titles take long, no more are asked for', async () => {
  const { world, tell, next } = slowTitles()
  tell('titles', { id: '7', ids: Array.from({ length: 10 }, (_, i) => `s${i}`) })
  await new Promise(done => setTimeout(done, 350))
  for (let i = 0; i < 6; i += 1) {
    world.end(`s${i}`, 'x')
    // The one that leaves five lets dshblood ask again.
    assert.deepEqual(await next('titles'), { id: '7', titles: [{ id: `s${i}`, title: 'x' }], ...(i === 4 ? {} : { more: true }) })
  }
})

test('an active title read is shared and disposed once', async () => {
  let end
  const world = { reads: 0, open: 0, keys: [] }
  const services = {
    sessionQuery: {
      observeSession: (id, opts) => {
        world.reads += 1
        world.open += 1
        world.opts = opts
        return new Promise(done => { end = () => done({ data: id, [Symbol.dispose]() { world.open -= 1 } }) })
      },
    },
    sessionProjections: { getProjections: (id, keys) => { world.keys.push(keys); return { values: { title: 'New' } } } },
  }
  const { tell, next } = start({ services })
  tell('titles', { id: '1', ids: ['s'] })
  tell('titles', { id: '2', ids: ['s'] })
  await settle()
  assert.equal(world.reads, 1)
  assert.equal(world.opts.projectionMode, 'none')
  assert.ok(world.opts.signal instanceof AbortSignal)
  end()
  const one = await next('titles', item => item.id === '1')
  const two = await next('titles', item => item.id === '2')
  assert.deepEqual(one, { id: '1', titles: [{ id: 's', title: 'New' }] })
  assert.deepEqual(two, { id: '2', titles: [{ id: 's', title: 'New' }] })
  assert.deepEqual(world.keys, [['title']])
  assert.equal(world.open, 0)
})

test('a title read that times out is disposed and cannot bring back an older title', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const world = { waits: [], names: new Map(), disposed: 0, reads: 0, keys: [], opts: undefined }
  const services = {
    sessionQuery: {
      listSessions: async () => [{ header: { id: 's', cwd: '/w', createdAt: 1 } }],
      observeSession: (id, opts) => {
        world.reads += 1
        world.opts = opts
        return new Promise(done => world.waits.push(() => done({ data: id, [Symbol.dispose]() { world.disposed += 1 } })))
      },
    },
    sessionProjections: { getProjections: (id, keys) => { world.keys.push(keys); return { values: { title: world.names.get(id) } } } },
  }
  const { tell, next, socket } = start({ services })
  tell('titles', { id: '1', ids: ['s'] })
  t.mock.timers.tick(6000)
  await flush()
  assert.deepEqual(await next('titles', one => one.id === '1'), { id: '1', titles: [] })
  world.names.set('s', 'Old')
  world.waits.shift()()
  await flush()
  assert.equal(world.disposed, 1)
  world.names.set('s', 'New')
  tell('titles', { id: '2', ids: ['s'] })
  await flush()
  assert.equal(world.reads, 2)
  world.waits.shift()()
  await flush()
  assert.deepEqual(await next('titles', one => one.id === '2'), { id: '2', titles: [{ id: 's', title: 'New' }] })
  assert.equal(world.disposed, 2)
  assert.deepEqual(world.keys, [['title']])
  assert.equal(world.opts.projectionMode, 'none')
  assert.ok(world.opts.signal instanceof AbortSignal)
  tell('sessions', {})
  assert.equal((await next('sessions')).sessions[0].title, 'New')
  assert.ok(!socket.said.some(one => one.method === 'live/titles' && one.params.titles?.some(two => two.title === 'Old')))
})

test('a title read that finishes after its time cannot settle twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  let endStat
  const services = {
    sessionPersistence: {
      stat: () => {
        reads += 1
        return reads === 1 ? Promise.resolve({ revision: 1 }) : new Promise(done => { endStat = done })
      },
    },
    sessionQuery: { observeSession: async id => ({ data: id, [Symbol.dispose]() {} }) },
    sessionProjections: { getProjections: () => ({ values: { title: 'Plan' } }) },
  }
  const { tell, next, socket } = start({ services })
  tell('titles', { id: '1', ids: ['s'] })
  assert.deepEqual(await next('titles'), { id: '1', titles: [{ id: 's', title: 'Plan' }] })
  tell('titles', { id: '2', ids: ['s'] })
  t.mock.timers.tick(6000)
  await flush()
  assert.deepEqual(await next('titles'), { id: '2', titles: [] })
  endStat({ revision: 1 })
  await flush()
  assert.ok(!socket.said.some(one => one.method === 'live/titles'))
})

test('a title read that never settles frees its slot for the queued ones once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const world = { calls: [], waits: new Map(), names: new Map() }
  const services = {
    sessionQuery: {
      observeSession: id => {
        world.calls.push(id)
        return new Promise(done => {
          world.waits.set(id, () => done({ data: id, [Symbol.dispose]() {} }))
        })
      },
    },
    sessionProjections: { getProjections: id => ({ values: { title: world.names.get(id) } }) },
  }
  const { tell, next } = start({ services })
  const hung = Array.from({ length: 10 }, (_, i) => `hung${i}`)
  tell('titles', { id: '1', ids: hung })
  const later = Array.from({ length: 11 }, (_, i) => `next${i}`)
  tell('titles', { id: '2', ids: later })
  await flush()
  assert.deepEqual(world.calls, hung)
  // All ten slots time out even though none of those reads ever settles.
  t.mock.timers.tick(6000)
  await flush()
  assert.deepEqual(world.calls.slice(10), later.slice(0, 10))
  assert.deepEqual(await next('titles', one => one.id === '1'), { id: '1', titles: [] })
  // Late resolution after timeout must not free slots a second time and start next10 early.
  for (const id of hung) world.waits.get(id)()
  await flush()
  assert.equal(world.calls.length, 20)
  assert.ok(!world.calls.includes('next10'))
  // Finishing one new read frees exactly its own slot.
  world.names.set('next0', 'Next 0')
  world.waits.get('next0')()
  await flush()
  assert.equal(world.calls[20], 'next10')
  assert.deepEqual(await next('titles', one => one.id === '2'), {
    id: '2', titles: [{ id: 'next0', title: 'Next 0' }], more: true,
  })
})

test('title reads stay bounded across batches and show newest rows first', async () => {
  const world = { calls: [], waits: new Map(), peak: 0, active: 0, disposed: 0, names: new Map() }
  const end = (id, title) => {
    world.names.set(id, title)
    const one = world.waits.get(id)
    world.waits.delete(id)
    world.active -= 1
    one()
  }
  const services = {
    sessionQuery: {
      observeSession: id => {
        world.calls.push(id)
        world.active += 1
        world.peak = Math.max(world.peak, world.active)
        return new Promise(done => {
          world.waits.set(id, () => done({ data: id, [Symbol.dispose]() { world.disposed += 1 } }))
        })
      },
    },
    sessionProjections: { getProjections: id => ({ values: { title: world.names.get(id) ?? id } }) },
  }
  const { tell, next } = start({ services })
  const first = Array.from({ length: 20 }, (_, i) => `a${i}`)
  tell('titles', { id: '1', ids: first })
  await settle()
  assert.equal(world.calls.length, 10)
  assert.equal(world.peak, 10)
  // A new visible batch jumps ahead of queued ids the old request no longer needs.
  tell('titles', { id: '2', ids: ['n0', 'n1'] })
  await settle()
  end('a0', 'A0')
  await settle()
  assert.equal(world.calls[10], 'n0')
  assert.ok(!world.calls.includes('a10'))
  end('n0', 'N0')
  await settle()
  assert.equal(world.calls[11], 'n1')
  assert.equal(world.peak, 10)
})

test('a new title batch starts while older slow reads are still running', async () => {
  const world = { calls: [], waits: new Map(), peak: 0, active: 0, disposed: 0, names: new Map() }
  const end = (id, title) => {
    world.names.set(id, title)
    const one = world.waits.get(id)
    world.waits.delete(id)
    world.active -= 1
    one()
  }
  const services = {
    sessionQuery: {
      observeSession: id => {
        world.calls.push(id)
        world.active += 1
        world.peak = Math.max(world.peak, world.active)
        return new Promise(done => {
          world.waits.set(id, () => done({ data: id, [Symbol.dispose]() { world.disposed += 1 } }))
        })
      },
    },
    sessionProjections: { getProjections: id => ({ values: { title: world.names.get(id) ?? id } }) },
  }
  const { tell, next } = start({ services })
  tell('titles', { id: '1', ids: ['f0', ...Array.from({ length: 9 }, (_, i) => `s${i}`)] })
  await settle()
  assert.equal(world.calls.length, 10)
  end('f0', 'Fast')
  await settle()
  assert.deepEqual(await next('titles', one => one.id === '1' && one.more), { id: '1', titles: [{ id: 'f0', title: 'Fast' }], more: true })
  for (let i = 0; i < 4; i += 1) end(`s${i}`, `S${i}`)
  await settle()
  assert.deepEqual(await next('titles', one => one.id === '1' && !one.more), { id: '1', titles: [{ id: 's3', title: 'S3' }] })
  // Five old reads are still running; five slots are free for the new batch at once.
  tell('titles', { id: '2', ids: ['n0', ...Array.from({ length: 9 }, (_, i) => `t${i}`)] })
  await settle()
  assert.equal(world.calls.length, 15)
  assert.equal(world.calls[10], 'n0')
  assert.equal(world.peak, 10)
  end('n0', 'New')
  await settle()
  const first = await next('titles', one => one.id === '2')
  assert.deepEqual(first, { id: '2', titles: [{ id: 'n0', title: 'New' }], more: true })
  assert.equal(world.peak, 10)
})

test('footer facts ask only for the projections they show', async () => {
  const asked = []
  const services = {
    sessionProjections: {
      getProjections: (session, keys) => {
        asked.push([session, keys])
        return { values: { title: { title: 'Plan' }, permissions: { currentValue: 'ask' }, plan: { active: false } } }
      },
    },
  }
  const { events, next } = start({ agents: new Map([['s', { session: 'sess' }]]), services })
  events.emit('session/event', { id: 's', header: {} }, { type: 'turn/end', data: {} })
  const { facts } = await next('facts')
  assert.deepEqual(asked, [['sess', ['contextPressure', 'contextBreakdown', 'tokenUsage', 'modelSelection', 'title', 'permissions', 'plan', 'todos']]])
  assert.equal(facts.title, 'Plan')
})

test('a cold route reads only modelSelection and cwd and disposes its observation', async () => {
  let disposed = 0
  let asked
  let opts
  const services = {
    sessionQuery: {
      observeSession: async (id, how) => {
        opts = { id, ...how }
        return { data: { id }, header: { cwd: '/work' }, [Symbol.dispose]() { disposed += 1 } }
      },
    },
    sessionProjections: {
      getProjections: (data, keys) => {
        asked = keys
        return { values: { modelSelection: { next: { provider: 'p', model: 'm' } } } }
      },
    },
  }
  const { tell, next } = start({ services })
  tell('route', { wanted: 'w' })
  assert.deepEqual(await next('route'), { route: { provider: 'p', model: 'm' }, cwd: '/work' })
  assert.equal(disposed, 1)
  assert.equal(opts.id, 'w')
  assert.equal(opts.projectionMode, 'none')
  assert.ok(opts.signal instanceof AbortSignal)
  assert.deepEqual(asked, ['modelSelection'])
})

test('a newer route leaves an older late answer alone', async () => {
  const waits = new Map()
  let disposed = 0
  const services = {
    sessionQuery: {
      observeSession: id => new Promise(done => {
        waits.set(id, () => done({ data: { id }, header: { cwd: `/${id}` }, [Symbol.dispose]() { disposed += 1 } }))
      }),
    },
    sessionProjections: { getProjections: data => ({ values: { modelSelection: { next: { provider: data.id, model: 'm' } } } }) },
  }
  const { tell, next, socket } = start({ services })
  tell('route', { wanted: 'old' })
  tell('route', { wanted: 'new' })
  await settle()
  waits.get('new')()
  assert.deepEqual(await next('route'), { route: { provider: 'new', model: 'm' }, cwd: '/new' })
  waits.get('old')()
  await settle()
  assert.equal(socket.said.filter(one => one.method === 'live/route').length, 0)
  assert.equal(disposed, 2)
})

test('a timed out route releases its late observation and sends nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release
  let disposed = 0
  const services = {
    sessionQuery: {
      observeSession: () => new Promise(done => {
        release = () => done({ data: {}, header: { cwd: '/late' }, [Symbol.dispose]() { disposed += 1 } })
      }),
    },
  }
  const { tell, next, socket } = start({ services })
  tell('route', { wanted: 'w' })
  t.mock.timers.tick(6000)
  await flush()
  const error = await next('error')
  assert.equal(error.about, 'live/route')
  assert.match(error.message, /timed out/)
  release()
  await flush()
  assert.equal(disposed, 1)
  assert.ok(!socket.said.some(one => one.method === 'live/route'))
})

test('an inactive subagent is watched from one observation and disposed', async () => {
  const events = [{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } }]
  let disposed = 0
  let observed = 0
  let asked
  let opts
  const services = {
    sessionQuery: {
      readSession: () => { throw new Error('read twice') },
      observeSession: async (id, how) => {
        observed += 1
        opts = { id, ...how }
        return {
          data: { seq: 1, readEvents: async (from, to) => events.slice(from, to) },
          header: { cwd: '/kid' }, inheritedEventCount: 0,
          [Symbol.dispose]() { disposed += 1 },
        }
      },
    },
    sessionProjections: {
      getProjections: (data, keys) => {
        asked = keys
        return { values: { modelSelection: { next: { provider: 'p', model: 'm' } }, title: { title: 'Kid' }, permissions: { currentValue: 'ask' } } }
      },
    },
  }
  const { tell, next, socket } = start({ services })
  tell('watch', { child: 'kid', id: 'w1' })
  assert.equal((await next('past')).event.type, 'user/message')
  assert.deepEqual(await next('watched'), { sessionId: 'kid', id: 'w1', running: false, provider: 'p', model: 'm' })
  assert.equal((await next('facts')).facts.title, 'Kid')
  assert.equal(observed, 1)
  assert.equal(disposed, 1)
  assert.equal(opts.id, 'kid')
  assert.equal(opts.projectionMode, 'none')
  assert.ok(opts.signal instanceof AbortSignal)
  assert.deepEqual(asked, ['contextPressure', 'contextBreakdown', 'tokenUsage', 'modelSelection', 'title', 'permissions', 'plan', 'todos'])
  assert.ok(!socket.said.some(one => one.method === 'live/error'))
})

test('a timed out cold watch releases its observation and sends nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release
  let disposed = 0
  const services = {
    sessionQuery: {
      observeSession: () => new Promise(done => {
        release = () => done({ data: { seq: 0, readEvents: async () => [] }, header: { cwd: '/kid' }, inheritedEventCount: 0, [Symbol.dispose]() { disposed += 1 } })
      }),
    },
  }
  const { tell, next, socket } = start({ services })
  tell('watch', { child: 'kid', id: 'w1' })
  t.mock.timers.tick(6000)
  await flush()
  assert.equal((await next('error')).about, 'live/watch')
  release()
  await flush()
  assert.equal(disposed, 1)
  assert.ok(!socket.said.some(one => ['live/past', 'live/watched', 'live/watching'].includes(one.method)))
})

test('leaving a watched child before its log arrives discards the late observation', async () => {
  const waits = new Map()
  let disposed = 0
  const services = {
    sessionQuery: {
      observeSession: child => new Promise(done => {
        waits.set(child, () => done({
          data: { seq: 0, readEvents: async () => [] }, header: { cwd: `/${child}` }, inheritedEventCount: 0,
          [Symbol.dispose]() { disposed += 1 },
        }))
      }),
    },
    sessionProjections: { getProjections: () => ({ values: { modelSelection: { next: { provider: 'p', model: 'm' } } } }) },
  }
  const { tell, next, socket } = start({ services })
  tell('watch', { child: 'one', id: 'w1' })
  tell('watch', { child: 'two', id: 'w2' })
  await settle()
  waits.get('one')()
  await settle()
  assert.equal(disposed, 1)
  assert.ok(!socket.said.some(one => ['live/past', 'live/watched', 'live/watching'].includes(one.method)))
  waits.get('two')()
  await settle()
  assert.equal(disposed, 2)
  assert.equal((await next('watched')).sessionId, 'two')
  assert.ok(!socket.said.some(one => one.method === 'live/past' && one.params.sessionId === 'one'))
})

test('sessions are listed ahead once, and not during a turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let looked = 0
  const agent = { now: 'running', get status() { looked += 1; return this.now }, set status(now) { this.now = now } }
  let listings = 0
  const { events, tell } = start({ agents: new Map([['s', agent]]), services: { sessionQuery: { listSessions: async () => { listings += 1; return [] } }, commands: { list: () => [] }, schedule: { catalog: async () => [] } } })
  tell('commands', {})
  looked = 0
  for (let i = 0; i < 5; i += 1) t.mock.timers.tick(1000)
  assert.equal(listings, 0)
  // It looked once, and waits for the end of the turn instead of looking again.
  assert.equal(looked, 1)
  agent.status = 'idle'
  for (let i = 0; i < 2; i += 1) {
    events.emit('session/event', { id: 's', header: {} }, { type: 'turn/end', data: {} })
    t.mock.timers.tick(5000)
    assert.equal(listings, 1)
  }
})

test('nothing is listed ahead once the user has listed the sessions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let listings = 0
  const { tell } = start({ agents: new Map([['s', { status: 'idle' }]]), services: { sessionQuery: { listSessions: async () => { listings += 1; return [] } }, commands: { list: () => [] }, schedule: { catalog: async () => [] } } })
  tell('commands', {})
  tell('sessions', {})
  t.mock.timers.tick(5000)
  assert.equal(listings, 1)
})
