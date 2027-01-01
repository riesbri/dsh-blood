// The part that runs inside Harness: what its SDK lacks, as `live/*` messages on the SDK's own socket.
// The SDK ignores messages it does not know, so both can read the same stream.
// `scripts/embed.mjs` packs this file into `plugin.blood`.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync, rmSync } from 'node:fs'
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'

export const name = 'dsh-blood-link'

const EVENTS = 5000           // looked at for a resumed session
const ROWS = 1000             // sent of those
const LATE_MS = 5000          // before a Harness that lacks something is reported
const TOOL_MS = 100           // between two sizes of a call that is being written
const FACTS_MS = 20           // for events that come together
const CREW_MS = 100           // between two reports of what the subagents do
const LINGER = 35_000         // ms one that ended is still reported
const CREW = 300              // remembered
const BOARD_MS = 250          // between two looks at what `/work` shows
const MCP_MS = 80             // between two reports of the MCP servers
const MCP_WAIT = 8000         // for a new MCP server's first connection
const JOBS = 20               // finished ones that are listed
const OLD = 50                // subagents from before this process
const LONG = 2048             // characters of a task or an answer
const OUTPUT = 16_384         // characters of a job's output
const PART = 262_144          // characters kept of a subagent's unfinished message
const SHELL_MS = 100          // between two looks at what a command has written
const SHELL_BYTES = 8192      // shown of it while it runs
const AHEAD_MS = 1000         // after the start, once nothing runs
const PART_MS = 300           // a list of models, or titles, that takes longer is shown in part
const FEW_READS = 5           // titles still being read when a batch lets the next one begin
const TITLE_MAX = 10          // title reads in flight at once, across all requests (5 reserved for the next rows)
const MODEL_RESTARTS = 3      // model listings restarted on catalog changes; the fourth pass finishes
const PATIENCE = 6000         // ms for a provider or a log to answer
const SHOWN = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end', 'command/run', 'command/done', 'compaction/summary', 'compaction/end'])
const FACTS = ['contextPressure', 'contextBreakdown', 'tokenUsage', 'modelSelection', 'title', 'permissions', 'plan', 'todos']

// The tail of a subagent's streamed text, without joining all of it first.
const latest = parts => {
  let out = ''
  let any = false
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const { type, text } = parts[i]
    if (type !== 'live/text') continue
    if (!any) {
      out = text.slice(-LONG)
      any = true
    } else {
      const room = LONG - out.length - 1
      if (room <= 0) { out = `\n${out}`; break }
      out = `${text.length > room ? text.slice(-room) : text}\n${out}`
    }
    if (out.length >= LONG) break
  }
  return out.slice(-LONG).trim()
}

const within = (ms, work) => {
  let timer
  const stop = new AbortController()
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('timed out')
      stop.abort(error)
      reject(error)
    }, ms)
  })
  const run = typeof work === 'function' ? work(stop.signal) : work
  return Promise.race([run, late]).finally(() => clearTimeout(timer))
}

// When a recorded message was thought about, block by block, without the text and the single gaps.
const thinking = stream => Array.isArray(stream) ? stream.filter(one => one?.type === 'reasoning-chunks')
  .map(({ type, index, time0, dt }) => ({ type, index, time0, dt: [(Array.isArray(dt) ? dt : []).reduce((sum, gap) => Number.isSafeInteger(gap) && gap > 0 ? sum + gap : sum, 0)] })) : undefined

// What the model reads of a command the user ran, as dshrs writes it. The second part is the output alone.
const shellMessage = (command, { output, exitCode, signal, stopped, truncated, spillPath, durationMs }) => {
  const status = stopped ? '[stopped by the user]' : signal !== null ? `[killed by signal: ${signal}]` : `[exit code: ${exitCode}]`
  const cut = truncated ? `\n[earlier output truncated; full output: ${spillPath ?? '(unavailable)'}]` : ''
  const summary = `The user ran: ${command.replace(/\s+/g, ' ')}`
  return Object.freeze({
    id: randomUUID(), role: 'user',
    content: [
      `The user ran this shell command. It is context, not a request.\n<user-shell-command>\n${command}\n</user-shell-command>\n<user-shell-output>\n`,
      output === '' ? '(no output)' : output,
      `\n</user-shell-output>${cut}\n${status}`,
    ].map(text => ({ type: 'text', text })),
    source: {
      kind: 'user-shell', form: 'notice', summary: summary.length > 120 ? `${summary.slice(0, 119)}…` : summary,
      run: Date.now() * 1000, command, exitCode, signal, stopped, truncated, durationMs, ...spillPath === undefined ? {} : { spillPath },
    },
  })
}

// All of Harness's packages carry its version. Without it nothing is said about it.
const versionOf = () => {
  try { return createRequire(realpathSync(process.argv[1]))('@deepseek-ai/dsh-sdk-jsonrpc-server/package.json').version } catch {}
}

// A Harness without these services would leave dshblood waiting without a word, so after a while it is told.
export function apply(ctx, ownFolder) {
  let late
  const arm = () => {
    late = setTimeout(() => {
      const socket = process.dshBloodLink
      // Harness opens the link only when its SDK server starts, which can be several seconds after us.
      if (socket === undefined) { arm(); return }
      if (socket.destroyed) return
      const params = { harness: versionOf() }
      socket.write(JSON.stringify({ jsonrpc: '2.0', method: 'live/waiting', params }) + '\n')
    }, LATE_MS)
    late.unref?.()              // the made-up timers of the tests have none
  }
  ctx.effect(() => {
    arm()
    return () => clearTimeout(late)
  }, 'dsh-blood-link.late')
  ctx.inject(['agents', 'sdkSessionActivation'], scope => {
    serve(scope, ownFolder)
    clearTimeout(late)
  })
}

function serve(ctx, ownFolder) {
  const socket = process.dshBloodLink
  const send = (method, params) => {
    if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  const agentOf = id => {
    const agent = ctx.agents.get(id)
    if (agent === undefined) throw new Error('the session is not open')
    return agent
  }
  // One observation, disposed in the same step that uses it, even if the request was left behind.
  const observing = async (id, signal, use) => {
    const seen = await ctx.get('sessionQuery').observeSession(id, { projectionMode: 'none', signal })
    try {
      signal?.throwIfAborted()
      return await use(seen, keys => {
        const selected = ctx.get('sessionProjections')?.getProjections(seen.data, keys)
        if (selected?.error) throw selected.error
        return selected?.values ?? {}
      })
    } finally {
      seen[Symbol.dispose]?.()
    }
  }

  const writing = new Map()     // the call each session's model is writing
  const told = new Map()        // the facts last sent about each session
  const telling = new Map()
  const used = new Map()        // when a session last did something, as Harness records only when it began

  const shells = new Map()      // the user's commands that run, by id

  // A running turn would take another step for this, so it waits for the end of one.
  const record = async (agent, message) => {
    try {
      while (agent.status === 'running') await agent.whenIdle()
      agent.inject(message)
      return Boolean(await ctx.get('sessions').flush(agent.session))
    } catch {
      return false
    }
  }

  // What the footer and the panels show. A new session has only its default permission.
  const factsOf = (agent, v = agent && ctx.get('sessionProjections')?.getProjections(agent.session, FACTS)?.values) => {
    if (!v) return { permission: ctx.get('permissionPresets')?.catalog().defaultPreset }
    const { contextPressure: at, contextBreakdown: parts, tokenUsage: use, modelSelection: chosen } = v
    // Until another model has been asked, the numbers are about the one before.
    const { lastUsed, next } = chosen ?? {}
    const old = lastUsed && next && (lastUsed.provider !== next.provider || lastUsed.model !== next.model)
    return {
      title: v.title?.title ?? v.title ?? undefined,
      permission: v.permissions?.currentValue,
      plan: v.plan?.active === true,
      context: at && !old ? {
        used: at.projectedTokens, measured: at.pressureTokens, window: at.contextWindow,
        system: parts?.systemTokens, tools: parts?.toolsTokens, messages: parts?.messageTokens,
      } : undefined,
      usage: use ? {
        fresh: use.uncachedInputTokens, read: use.cacheReadTokens, written: use.cacheWriteTokens, output: use.outputTokens,
      } : undefined,
      todos: v.todos?.map(({ content, status }) => ({ text: content, status })),
    }
  }
  const tell = (sessionId, again) => {
    telling.delete(sessionId)
    const facts = factsOf(ctx.agents.get(sessionId))
    const text = JSON.stringify(facts)
    if (!again && told.get(sessionId) === text) return
    told.set(sessionId, text)
    send('live/facts', { sessionId, quiet: again, facts })
  }
  // The commands of Harness and its plugins, for the menu.
  const HARNESS = new Set(['compact', 'goal', 'permission', 'plan', 'export', 'feedback'])
  let commandsDone = 0          // how many commands Harness has recorded the end of
  let offered
  const tellCommands = again => {
    // Of the plugins' only what every agent has: another one's own could differ from what is listed.
    const service = ctx.get('commands')
    const list = [...service?.list(ctx.agents.get(main)).filter(({ name }) => HARNESS.has(name)) ?? [], ...service?.list().filter(({ name }) => !HARNESS.has(name)) ?? []]
    const commands = list.map(({ name, description }) => ({ name, description }))
    const text = JSON.stringify(commands)
    if (!again && text === offered) return
    offered = text
    send('live/commands', { commands })
  }
  // A plugin that loads registers several at once. Before the first question there is no menu to change.
  let listing
  ctx.on('commands/change', () => {
    if (main) listing ??= setImmediate(() => { listing = undefined; try { tellCommands(false) } catch {} })
  })
  // One turn writes many events at once; they share a message.
  ctx.on('session/event', session => {
    const id = String(session.id)
    if (session.header?.origin === 'subagent') { if (id !== watched) return } else used.set(id, Date.now())
    if (telling.has(id)) return
    telling.set(id, setTimeout(() => { try { tell(id, false) } catch {} }, FACTS_MS))
  })

  const titles = new Map()      // of sessions, as they were last read, and which state of the log that was
  // Sessions of the user's own, the last used first.
  const at = ({ id, createdAt }) => Math.max(createdAt ?? 0, used.get(String(id)) ?? 0)
  let listings = 0
  const everySession = async () => { listings += 1; return (await ctx.get('sessionQuery').listSessions()).map(record => record.header).sort((a, b) => at(b) - at(a)) }
  // Harness reads the head of every session the first time they are listed, so that is done once before anyone
  // asks: a while after the start, or after the end of a turn if one was running.
  let ahead
  const readAhead = () => {
    if (listings > 0) return
    clearTimeout(ahead)
    ahead = setTimeout(() => { if (listings === 0 && ctx.agents.get(main)?.status !== 'running') everySession().catch(() => {}) }, AHEAD_MS).unref()
  }
  // Reads the title of one session, unless its log is as it was the last time.
  let begun = 0
  const readTitle = async (id, signal) => {
    const began = begun += 1
    const revision = ctx.agents.get(id) ? undefined : (await ctx.get('sessionPersistence')?.stat(id, { signal }))?.revision
    const had = titles.get(id)
    if (revision !== undefined && had?.revision === revision) return true
    return observing(id, signal, (seen, values) => {
      const title = values(['title']).title || undefined
      // A slow read may end after a later one.
      if (!(titles.get(id)?.began > began)) titles.set(id, { title, revision: seen.revision ?? revision, began })
      return true
    })
  }

  // Title reads share one small pool. Requests for visible rows go first, an id already being
  // read is joined rather than read twice, and queued work a newer request replaced is dropped.
  const titleJobs = new Map()
  const titleQueue = []
  let titleActive = 0
  const titleSettle = (job, known) => {
    if (job.settled) return
    job.settled = true
    if (titleJobs.get(job.id) === job) titleJobs.delete(job.id)
    for (const one of job.waiters) one.settle(job.id, known)
  }
  const titleDone = job => {
    if (job.done) return
    job.done = true
    titleActive -= 1
    titleTick()
  }
  const titleTick = () => {
    while (titleActive < TITLE_MAX && titleQueue.length > 0) {
      const job = titleQueue.shift()
      if (job.state !== 'queued') continue
      job.state = 'active'
      titleActive += 1
      for (const one of job.waiters) one.queued -= 1
      const stop = new AbortController()
      const timer = setTimeout(() => { stop.abort(new Error('timed out')); titleDone(job); titleSettle(job, false) }, PATIENCE)
      readTitle(job.id, stop.signal).then(
        () => { clearTimeout(timer); titleDone(job); titleSettle(job, true) },
        () => { clearTimeout(timer); titleDone(job); titleSettle(job, false) },
      )
    }
  }
  const titleRequest = (id, rawIds) => {
    const ids = [...new Set(rawIds ?? [])]
    const wanted = new Set(ids)
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const request = {
      id, left: 0, queued: 0, read: [], late: false, released: false, timer: undefined, finish,
      show(more) {
        // What is known by now, as another request may have read a newer one meanwhile.
        send('live/titles', { id: request.id, titles: request.read.map(one => ({ id: one, title: titles.get(one)?.title })), more })
        request.read = []
      },
      release() {
        if (request.released) return
        request.released = true
        clearTimeout(request.timer)
        request.show()
      },
      settle(one, known) {
        request.left -= 1
        if (known) request.read.push(one)
        if (!request.released && (request.left === 0 || (request.late && request.queued === 0 && request.left <= FEW_READS))) request.release()
        if (request.late && request.read.length > 0) request.show(true)
        if (request.left === 0) request.finish()
      },
    }
    request.timer = setTimeout(() => {
      request.late = true
      if (!request.released && request.queued === 0 && request.left <= FEW_READS) request.release()
      if (!request.released && request.read.length > 0) request.show(true)
    }, PART_MS)
    // Work still waiting for a slot that this request does not want is no longer needed.
    for (let i = titleQueue.length - 1; i >= 0; i -= 1) {
      const job = titleQueue[i]
      if (wanted.has(job.id)) continue
      titleQueue.splice(i, 1)
      titleJobs.delete(job.id)
      job.state = 'dropped'
      for (const one of job.waiters) {
        one.queued -= 1
        one.settle(job.id, false)
      }
    }
    const front = []
    for (const one of ids) {
      let job = titleJobs.get(one)
      if (job === undefined) {
        job = { id: one, state: 'queued', waiters: new Set(), settled: false, done: false }
        titleJobs.set(one, job)
        front.push(job)
      } else if (job.state === 'queued') {
        const at = titleQueue.indexOf(job)
        if (at >= 0) titleQueue.splice(at, 1)
        front.push(job)
      }
      job.waiters.add(request)
      request.left += 1
      if (job.state === 'queued') request.queued += 1
    }
    if (front.length > 0) titleQueue.unshift(...front)
    if (request.left === 0) {
      request.release()
      request.finish()
    } else {
      titleTick()
    }
    return done
  }
  const roots = async () => (await everySession()).filter(header => header.origin !== 'subagent')

  // Subagents by session id, in the order they began.
  const kids = new Map()
  const crews = new Map()       // what was last said about each session's
  const timers = new Map()
  let watched = ''              // the subagent on screen
  let watching                  // the request that shows it, as it may be left and opened again
  let routed = 0                // the latest route lookup, so an older answer is left alone

  const rootOf = id => {
    for (let n = 0; kids.has(id) && n < CREW; n += 1) id = kids.get(id).parent
    return id
  }
  const WORDS = { read: 'Reading', search: 'Searching', fetch: 'Fetching', edit: 'Editing', delete: 'Editing', move: 'Editing', execute: 'Running' }
  const wordOf = call => call?.card === 'terminal' ? 'Running' : call?.card === 'diff' ? 'Editing' : WORDS[call?.kind] ?? 'Working'

  // Its state, and what it does or how it ended.
  const stateOf = kid => {
    if (kid.ended !== undefined) return [kid.how, kid.how === 'failed' ? 'Failed' : kid.how === 'stopped' ? 'Stopped' : kid.said ? `Finished · ${kid.said}` : 'Finished']
    if (kid.outside) return ['busy', '']
    const calls = [...kid.calls.values()]
    const doing = calls.length > 0 ? calls.every(one => one.word === calls[0].word) ? `${calls[0].word} ${calls.at(-1).title}`.trim() : 'Working' : kid.phase
    if (ctx.agents.get(kid.id)?.status !== 'running') return ['waiting', doing]
    return [doing === 'Waiting' ? 'resting' : 'busy', doing]
  }

  // Why it cannot be stopped by itself.
  const fixed = (kid, root) => {
    if (kid.ended !== undefined) return 'It has already ended.'
    if (kid.parent !== root) return 'Another subagent started this one: stop that one, or message it.'
    return kid.mode === undefined || kid.mode === 'continuable' || kid.mode === 'external' ? '' : 'This subagent cannot be stopped here.'
  }

  const crewOf = root => {
    const now = Date.now()
    const rows = []
    const add = (id, parent) => {
      for (const kid of kids.values()) {
        if (kid.parent !== id) continue
        const here = kid.ended === undefined || kid.id === watched || now - kid.ended < LINGER
        if (here) {
          const [state, doing] = stateOf(kid)
          rows.push({ id: kid.id, run: kid.run, parent, name: kid.name, state, doing, outside: kid.outside, why: fixed(kid, root),
            age: now - kid.began, took: kid.ended === undefined ? undefined : kid.ended - kid.began })
        }
        add(kid.id, here ? kid.id : parent)
      }
    }
    add(root, '')
    return rows
  }
  const tellCrew = (root, again) => {
    timers.delete(root)
    const rows = crewOf(root)
    const text = JSON.stringify(rows, (key, value) => key === 'age' ? undefined : value)
    if (!again && (crews.get(root) ?? '[]') === text) return
    crews.set(root, text)
    send('live/crew', { sessionId: root, rows })
  }
  const changed = id => {
    const root = rootOf(id)
    if (!timers.has(root)) timers.set(root, setTimeout(() => { try { tellCrew(root, false) } catch {} }, CREW_MS))
  }

  const textOf = content => (content ?? []).filter(({ type }) => type === 'text').map(({ text }) => text).join('\n').trim()

  // Only the catalog knows how a subagent was called.
  const name = async id => {
    const root = rootOf(id)
    for (const { id: child, label, name: short, mode } of await ctx.get('subagents')?.listDescendants(root) ?? []) {
      const kid = kids.get(child)
      if (!kid) continue
      kid.mode = mode
      if (label || short) kid.name = label || short
    }
    changed(id)
  }
  ctx.on('subagent/start', ({ runId, id, parentSessionId, local }) => {
    const child = String(id)
    kids.set(child, { ...kids.get(child), id: child, run: String(runId), parent: String(parentSessionId), name: kids.get(child)?.name ?? 'subagent',
      began: Date.now(), ended: undefined, outside: !local, phase: 'Waiting', calls: new Map() })
    if (kids.size > CREW) for (const [old, kid] of kids) if (kid.ended !== undefined && old !== watched) { kids.delete(old); break }
    changed(child)
    name(child).catch(() => {})
  })
  ctx.on('subagent/end', ({ id, runId, stopReason, lastAssistantMessage }) => {
    const kid = kids.get(String(id))
    if (kid?.run !== String(runId)) return
    kid.ended = Date.now()
    kid.how = { completed: 'done', aborted: 'stopped' }[stopReason] ?? 'failed'
    kid.result = textOf(lastAssistantMessage).slice(0, LONG)
    kid.said = kid.result.replace(/\s+/g, ' ').slice(0, 200)
    kid.calls.clear()
    changed(kid.id)
  })
  ctx.on('agent/status', ({ agent }) => { if (kids.has(String(agent.session.id))) changed(String(agent.session.id)) })
  ctx.on('session/event', (session, { type, data }) => {
    const id = String(session.id)
    if (type === 'command/done') commandsDone += 1
    if (type === 'turn/end' && id === main) readAhead()
    // No event tells that a command went to the background, but its call ends then.
    if (id === main && type === 'tool/result') setTimeout(() => tellCounts(id, false), CREW_MS)
    if (type === 'job/registered' || type === 'job/settled') return setTimeout(() => tellCounts(id, false), CREW_MS)
    if (type === 'subagent/catalog') return name(id).catch(() => {})
    const kid = kids.get(id)
    if (!kid) return
    if (type === 'user/message' && !kid.task && ['user', 'agent-message'].includes(data.source?.kind)) kid.task = taskOf(data)
    if (type === 'tool/call') {
      let call
      try { call = ctx.get('tools')?.get(data.name, ctx.agents.get(id))?.presentCall?.(JSON.parse(data.arguments)) } catch {}
      kid.calls.set(data.callId, { word: wordOf(call), title: (call?.title ?? '').split('\n')[0].slice(0, 200) })
    } else if (type === 'tool/result') kid.calls.delete(data.message?.toolCallId)
    else if (type === 'turn/end') kid.calls.clear()
    else if (type !== 'turn/start' && type !== 'assistant/message') return
    kid.phase = 'Waiting'
    changed(id)
  })

  // What an agent was told, without what Harness adds for the model.
  const taskOf = ({ content }) => textOf(content.filter(({ text }, i) => !(i === 0 && /^Agent \S+ sent a message: $/.test(text)) && !(i > 0 && text?.startsWith('Your final answer is delivered automatically')))).slice(0, LONG)

  let main = ''                 // the session on screen
  let plans = []                // scheduled tasks that have not ended
  const counted = new Map()
  const live = ({ status }) => status === 'running' || status === 'stopping'
  // A command that the agent waits for is a job too, but is `attached` until it goes to the background.
  const jobsOf = id => (ctx.get('jobs')?.list(id) ?? []).filter(job => !job.attached)
  const owns = (plan, id) => plan.involvedSessionIds?.includes(id) === true
  const tellCounts = (sessionId, again) => {
    const said = { jobs: jobsOf(sessionId).filter(live).length, schedules: plans.filter(plan => owns(plan, sessionId) && plan.status === 'active').length }
    const text = JSON.stringify(said)
    if (!again && (counted.get(sessionId) ?? '{"jobs":0,"schedules":0}') === text) return
    counted.set(sessionId, text)
    send('live/counts', { sessionId, ...said })
  }
  const readPlans = async () => {
    plans = (await ctx.get('schedule')?.catalog() ?? []).filter(({ status }) => status === 'active' || status === 'paused')
    if (main) tellCounts(main, false)
  }
  ctx.on('schedule/changed', () => { readPlans().catch(() => {}) })

  // `/work`: what runs, has ended and is planned, put together only while it is on screen.
  const board = { id: '', show: '', old: [], text: '', from: 0, said: [], cut: false, told: false }
  const STATES = { busy: 'running', resting: 'running', waiting: 'waiting', done: 'completed', stopped: 'stopped', failed: 'failed' }
  const goesOn = kid => kid.ended === undefined
  // It is listed under what started it while both run, or once both have ended.
  const under = kid => { const up = kids.get(kid.parent); return up !== undefined && goesOn(up) === goesOn(kid) }

  const kidRow = (kid, root, section, depth) => {
    const now = Date.now()
    const [state, doing] = stateOf(kid)
    const gone = kid.ended !== undefined
    const row = {
      key: kid.id, section, depth, state, name: kid.name, why: fixed(kid, root), stop: 'stop',
      doing: gone ? { stopped: 'stopped', failed: 'failed' }[state] ?? kid.said : doing,
      clock: gone ? 'ago' : 'up', at: gone ? kid.ended : kid.began, counted: !gone || section !== 0, facts: [], texts: [],
    }
    const fact = (k, v, clock, at) => row.facts.push({ k, v, clock, at })
    const ending = () => { fact('took', '', 'took', kid.ended - kid.began); fact('ended', '', 'ago', kid.ended) }
    if (kid.parent !== root) fact('started by', 'another subagent')
    row.kind = 'subagent'
    if (!kid.outside) row.open = kid.id
    const text = (k, v) => { if (v) row.texts.push([k, v]) }
    if (gone) {
      fact('state', STATES[state])
      ending()
      text('Task', kid.task)
      text('Result', kid.result)
      return row
    }
    fact('now', doing || 'Working')
    const agent = ctx.agents.get(kid.id)
    const values = agent && ctx.get('sessionProjections')?.getProjections(agent.session, ['subagentTiming', 'tokenUsage'])?.values
    const { settledMs, active } = values?.subagentTiming ?? {}
    if (settledMs === undefined) fact('running', '', 'up', kid.began)
    else if (active && agent.status === 'running') fact('active', '', 'up', active.since - settledMs)
    else fact('active', '', 'took', settledMs + (active ? active.through - active.since : 0))
    const use = values?.tokenUsage
    if (use && !(agent.session.inheritedEventCount > 0)) {
      row.tokens = use.uncachedInputTokens + use.outputTokens + use.cacheReadTokens + use.cacheWriteTokens
      fact('tokens', '', 'count', row.tokens)
    }
    const route = agent?.model.current()
    if (route) fact('model', `${route.provider}/${route.model}${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ''}`)
    if (kid.outside) fact('runs in', 'another program')
    text('Task', kid.task)
    text('Latest', latest(parts.get(kid.id) ?? []))
    return row
  }

  const jobRow = (job, section) => {
    const word = { running: 'running', stopping: 'stopping', completed: 'completed', killed: 'stopped' }[job.status] ?? 'failed'
    const gone = !live(job)
    const row = {
      key: String(job.id), section, depth: 0, state: `job-${word}`, kind: `${job.kind} job`, name: job.description || job.label || job.kind, job: true, counted: true, stop: 'stop',
      doing: [job.kind, !gone && job.progress, word !== 'running' && word !== 'completed' && word].filter(Boolean).join(' · '),
      clock: gone ? 'ago' : 'up', at: gone ? job.finishedAt : job.startedAt, texts: [],
      why: gone ? 'It has already ended.' : word === 'stopping' ? 'That job is already stopping.' : '',
      facts: [{ k: 'state', v: word }],
    }
    const fact = (k, v, clock, at) => row.facts.push({ k, v, clock, at })
    if (job.exitCode !== undefined) fact('exit code', String(job.exitCode))
    if (gone) fact('elapsed', '', 'took', job.finishedAt - job.startedAt)
    else fact('elapsed', '', 'up', job.startedAt)
    if (job.owner === undefined) fact('started by', 'no session')
    if (job.progress) fact('progress', job.progress)
    if (job.detail) fact('detail', job.detail)
    if (job.description && job.label && job.description !== job.label) row.texts.push(['Command', job.label])
    return row
  }

  const TIME = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const UNITS = { SECONDLY: 'second', MINUTELY: 'minute', HOURLY: 'hour', DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' }
  const every = (n, unit) => n === 1 ? `every ${unit}` : `every ${n} ${unit}s`
  const repeats = plan => {
    const { kind, everySeconds: s, time, timeZone, weekdays } = plan
    if (kind === 'after' || kind === 'at') return 'once'
    if (kind === 'every') return s % 3600 === 0 ? every(s / 3600, 'hour') : s % 60 === 0 ? every(s / 60, 'minute') : every(s, 'second')
    if (kind === 'daily') return `every day at ${time.slice(0, 5)} (${timeZone})`
    if (kind === 'weekly') return `every ${weekdays.map(day => DAYS[day - 1]).join(', ')} at ${time.slice(0, 5)} (${timeZone})`
    if (kind === 'cron') return `cron ${plan.expression} (${timeZone})`
    if (kind !== 'rrule') return ''
    const rule = /^RRULE:(.*)$/m.exec(plan.rrule)?.[1] ?? plan.rrule
    const said = new Map(rule.split(';').map(part => part.split('=')))
    const unit = UNITS[said.get('FREQ')]
    if (!unit || [...said.keys()].some(key => !['FREQ', 'INTERVAL', 'COUNT'].includes(key))) return rule
    const times = said.get('COUNT')
    return times === '1' ? 'once' : every(Number(said.get('INTERVAL') ?? 1), unit) + (times ? `, ${times} times` : '')
  }
  const planRow = (plan, root) => {
    const next = Date.parse(plan.scheduledAt)
    const here = owns(plan, root)
    const paused = plan.status === 'paused'
    const state = paused ? 'paused' : plan.executionActive === true ? 'now' : 'due'
    const { kind, sessionId } = plan.target
    const facts = [{ k: 'state', v: { paused: 'paused', now: 'running now', due: 'waiting' }[state] }, { k: 'repeats', v: repeats(plan) }]
    if (!paused) facts.push({ k: 'next run', v: TIME.format(new Date(next)), clock: 'in', at: next })
    facts.push({ k: 'last run', v: plan.lastDelivery ? TIME.format(new Date(plan.lastDelivery.deliveredAt)) : 'not yet' })
    facts.push({ k: 'runs in', v: kind !== 'session' ? 'a new session' : sessionId === root ? 'this session' : 'another session' })
    return {
      key: String(plan.id), section: 2, depth: 0, state, kind: 'schedule', name: plan.title, doing: [repeats(plan), !here && 'another session'].filter(Boolean).join(' · '),
      clock: state === 'due' ? 'in' : '', word: paused ? 'paused' : 'running', at: next, counted: true, facts,
      texts: [['Prompt', String(plan.prompt).slice(0, LONG)]], plan: true, revision: plan.updatedAt ?? null, stop: 'delete',
      why: here ? '' : 'Open the session of this schedule to change it.',
      note: here ? '' : 'This schedule belongs to another session. Open that session to change it.', change: paused ? 'resume' : 'pause',
    }
  }

  const boardRows = root => {
    const all = [...kids.values()].filter(kid => rootOf(kid.id) === root)
    const children = new Map()
    for (const kid of all) {
      const up = kids.get(kid.parent)
      if (up === undefined) continue
      const list = children.get(up.id)
      if (list) list.push(kid)
      else children.set(up.id, [kid])
    }
    const add = (kid, section, depth, out) => {
      out.push(kidRow(kid, root, section, depth))
      for (const one of children.get(kid.id) ?? []) if (under(one)) add(one, section, depth + 1, out)
      return out
    }
    const tops = all.filter(kid => !under(kid))
    const running = tops.filter(goesOn)
    const jobs = jobsOf(root)
    const ended = [
      ...tops.filter(kid => !goesOn(kid)).map(kid => [kid.ended ?? 0, add(kid, 1, 0, [])]),
      ...jobs.filter(job => !live(job)).sort((a, b) => b.finishedAt - a.finishedAt).slice(0, JOBS).map(job => [job.finishedAt, [jobRow(job, 1)]]),
    ].sort(([a], [b]) => b - a)
    const old = board.old.filter(({ id }) => !kids.has(id)).slice(0, OLD).map(one => ({
      key: one.id, open: one.id, section: 1, depth: 0, state: 'unknown', kind: 'subagent', name: one.label || one.name || 'subagent', doing: 'finished earlier', counted: true,
      facts: [], texts: [], why: 'It has already ended.', stop: 'stop', note: 'It finished before this session was opened here. Its conversation is kept.',
    }))
    const order = plan => [owns(plan, root) ? 0 : 1, plan.status === 'paused' ? 1 : 0, Date.parse(plan.scheduledAt)]
    const planned = [...plans].sort((a, b) => { const [x, y] = [order(a), order(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] })
    return [
      ...running.filter(kid => kid.parent === root).flatMap(kid => add(kid, 0, 0, [])),
      ...jobs.filter(live).map(job => jobRow(job, 0)),
      ...running.filter(kid => kid.parent !== root).flatMap(kid => add(kid, 0, 0, [])),
      ...ended.flatMap(([, rows]) => rows), ...old, ...planned.map(plan => planRow(plan, root)),
    ]
  }

  const tellBoard = () => {
    if (!board.id) return
    let slots = {}
    try { slots = ctx.get('subagents').capacityOf(agentOf(board.id)) } catch {}
    const rows = boardRows(board.id)
    const text = JSON.stringify([rows, slots])
    if (text !== board.text) {
      board.text = text
      send('live/board', { sessionId: board.id, now: Date.now(), running: slots.running, limit: slots.limit, rows })
    }
    const jobs = ctx.get('jobs')
    if (!board.show || !jobs) return
    let read
    try { read = jobs.readAt(board.show, board.from, board.id) } catch { return }
    if (read.chunks.length === 0 && board.told) return
    board.told = true
    for (const { text: said, channel, gapBefore } of read.chunks) {
      if (gapBefore) board.cut = true
      const last = board.said.at(-1)
      if (last && last[0] === (channel ?? '')) last[1] += said
      else board.said.push([channel ?? '', said])
    }
    board.cut ||= read.lossy === true
    board.from = read.next
    // Only the end is kept.
    let over = board.said.reduce((sum, [, said]) => sum + said.length, 0) - OUTPUT
    while (over > 0) {
      const [first] = board.said
      const drop = Math.min(over, first[1].length)
      first[1] = first[1].slice(drop)
      if (first[1] === '') board.said.shift()
      over -= drop
      board.cut = true
    }
    send('live/output', { sessionId: board.id, id: board.show, cut: board.cut, parts: board.said.map(([channel, said]) => [channel, stripVTControlCharacters(said).replace(/\r\n/g, '\n')]) })
  }
  let looking
  const look = on => {
    clearInterval(looking)
    looking = on ? setInterval(() => { if (socket.destroyed) return look(false); try { tellBoard() } catch {} }, BOARD_MS) : undefined
    looking?.unref()
  }

  // What the transcript says about scheduled tasks: that one was made, and that one started a turn.
  const making = new Set()
  const planned = ({ type, data }) => {
    if (type === 'tool/call' && data.name === 'schedule_create') making.add(data.callId)
    else if (type === 'tool/result' && making.delete(data.message?.toolCallId)) {
      try {
        const { id, title } = JSON.parse(textOf(data.message.content))
        if (id && title) return [`Scheduled: ${title} · /work shows, pauses or deletes it`]
      } catch {}
    } else if (type === 'user/message' && data.source?.kind === 'schedule') {
      const said = textOf(data.content)
      const field = name => { try { return JSON.parse(said.split('\n').find(line => line.startsWith(name)).slice(name.length)) } catch {} }
      const batch = field('reminders_json: ')
      const all = Array.isArray(batch) ? batch.map(one => one.reminder_prompt) : [field('reminder_prompt_json: ')]
      return all.filter(one => typeof one === 'string').map(one => one.replace(/\s+/g, ' ').trim()).map(one => `Scheduled run: ${one.length > 100 ? `${one.slice(0, 100)}…` : one}`)
    }
    return []
  }
  ctx.on('session/event', (session, event) => {
    if (session.header?.origin !== 'subagent') for (const text of planned(event)) send('live/note', { sessionId: String(session.id), text })
  })

  // `/settings`: a few settings of Harness's own. Harness checks, layers and saves them.
  const WAIT = 'Shorter waits reduce startup delays, but timeouts fall back to bundled model info; newly listed models, metadata and admission checks may be unavailable until a refresh succeeds. Affects model discovery, not inference timeouts; takes effect on the next launch.'
  const WAITS = [[300, 'Fast fallback'], [500, 'Short wait'], [750, 'Balanced'], [1000, 'More time for discovery'], [2000, 'Patient discovery']]
  const wait = (provider, ns, detail) => ({ id: `${provider}.modelsTimeoutMs`, provider, ns, key: 'modelsTimeoutMs', group: 'Providers', name: 'Model discovery timeout', detail, max: 2147483647, say: n => `${n.toLocaleString('en-US')} ms`, about: WAIT, presets: WAITS })
  const NUMBERS = [
    { id: 'active', ns: 'subagent', key: 'maxActiveSubagents', group: 'Subagents', name: 'Active at once', detail: '', max: Number.MAX_SAFE_INTEGER, whole: true, say: n => `${n} at once`,
      about: 'How many subagents a session may run at the same time. A change applies to the next subagent; running ones finish.',
      presets: [[4, 'Easy on rate limits'], [16, 'Larger teams'], [32, 'Swarms'], [64, 'Check your rate limits first']] },
    wait('deepseek-official', 'llm-deepseek', 'DeepSeek · API key'), wait('deepseek-account', 'llm-deepseek-account', 'DeepSeek · Account'),
  ]
  const HELD = 'Overridden by a home patch or command-line overlay'
  const fits = (n, { max, whole }) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= max && (!whole || Number.isInteger(n))

  const numberRow = (def, found) => {
    const { key, ns } = def
    const value = found?.value?.[key]
    const base = found?.base?.[key]
    if (!fits(value, def) || !fits(base, def)) return
    const owns = Object.hasOwn(found.user ?? {}, key)
    let from = 'Unknown'
    try {
      const row = ctx.get('configEditor').configuration().find(({ entry }) => entry?.options?.id === ns)
      if (row) from = Object.hasOwn(row.inherited ?? {}, key) ? 'Inherited' : 'Default'
    } catch {}
    const source = value !== (owns && fits(found.user[key], def) ? found.user[key] : base) ? 'External' : owns ? 'Custom' : from
    const mark = source === 'External' ? 'read-only' : source === 'Custom' ? 'custom' : 'current'
    const choices = [{ value: '', label: from, detail: `${def.say(base)} · ${{ Default: 'Harness default', Inherited: 'inherited value' }[from] ?? 'source unknown'}`, mark: source !== 'Custom' && value === base ? mark : '' }]
    const listed = def.presets.some(([n]) => n === value)
    if (source === 'Custom' && !listed) choices.push({ value: String(value), label: def.say(value), detail: 'Current custom value', mark })
    for (const [n, detail] of def.presets) choices.push({ value: String(n), label: def.say(n), detail, mark: n === value && (source === 'Custom' || n !== base) ? mark : '' })
    return {
      id: def.id, group: def.group, name: def.name, value: def.say(value), detail: def.detail, source, about: def.about, typed: def.whole === true, revision: String(found.revision), choices,
      locked: source === 'External' ? 'Profile changed externally or overridden by a home patch/command-line overlay; reopening the window may be required' : '',
    }
  }
  const numberRows = () => {
    const settings = ctx.get('settings')
    if (!settings) return []
    // Failing to read these must not hide the rest.
    try {
      const all = new Map(settings.describe({ redactSecrets: true }).map(one => [one.ns, one]))
      const active = new Set(ctx.get('llm').listProviders().map(({ id }) => id))
      return NUMBERS.filter(({ provider }) => !provider || active.has(provider)).map(def => numberRow(def, all.get(def.ns))).filter(Boolean)
    } catch { return [] }
  }

  // The models a subagent may run on. Harness keeps them in a row its `sdk` profile does not have, and leaves
  // choosing off on the tool. Both rows go to the user's own profile, as dshrs writes them.
  const ROW = 'subagent-model-selection-settings'
  const TOOL = 'tool-subagent'
  const STALE = Symbol('stale')
  const OUTRANKED = Symbol('outranked')
  const VALID = Symbol('valid')
  const ALLOWED_MOST = 256
  class Halfway extends Error {}
  const routeOf = value => {
    const { provider, model } = value ?? {}
    return [provider, model].every(one => typeof one === 'string' && one !== '' && one.length <= 512) ? { provider, model } : undefined
  }
  const written = ({ provider, model }) => `${provider}/${model}`
  const choiceOf = ({ enabled = false, allowedModels = [], defaultModel } = {}) => {
    if (typeof enabled !== 'boolean' || !Array.isArray(allowedModels) || allowedModels.length > ALLOWED_MOST) return
    const allowed = allowedModels.map(routeOf)
    const fallback = defaultModel == null ? null : routeOf(defaultModel)
    if (allowed.includes(undefined) || fallback === undefined) return
    // Harness keeps the list while the switch is off, and then ignores it.
    return { allowed: enabled ? allowed : [], fallback }
  }
  const revisionOf = config => createHash('sha256').update(JSON.stringify(config ?? null)).digest('hex')
  const toolOff = tool => tool !== undefined && !(tool.options.config?.modelSelection === true && tool.options.config?.modelDiscovery === true)
  // Whether a layer above the profile sets the row. Equal values do not tell, so the layers are read.
  const outranked = (layers, id) => {
    if (!layers) return false
    const { home, overlayPaths } = ctx.get('profileContext')
    const lists = rows => Array.isArray(rows) && rows.some(row => row.id === id || (row.group && lists(row.config)))
    const adds = patch => lists(patch.insert) || (patch.insert === undefined && lists(patch.config))
    const sets = patch => adds(patch) || (patch.id === id && patch.insert === undefined && Object.hasOwn(patch, 'config'))
    return overlayPaths.some(file => layers.loadOverlayPatches('dsh', file).some(sets))
      || (layers.loadOptionalPatches('dsh', join(home, layers.PROFILE_PATCH_FILENAME)) ?? []).some(adds)
  }
  const modelRows = () => {
    const editor = ctx.get('configEditor')
    if (typeof editor?.entries !== 'function') return
    const rows = editor.entries()
    const row = rows.find(one => one?.options?.id === ROW)
    let tool = rows.find(one => one?.options?.id === TOOL)
    // With agent presets, the presets own the tool instead.
    if (tool?.fiber === undefined) tool = undefined
    return row || tool ? { editor, row, tool } : undefined
  }
  const modelState = async () => {
    const rows = modelRows()
    if (!rows) return
    const { row, tool } = rows
    const layers = ctx.get('profileContext') ? await (row ?? tool).parent.tree.import('@deepseek-ai/dsh-app-boot') : undefined
    const choice = choiceOf(row?.options.config)
    const locked = !choice ? 'Set by hand in a form dshblood cannot edit; change it in cordis.patch.yml'
      : row && row.fiber === undefined ? 'Its settings row is switched off in cordis.patch.yml'
        : [ROW, ...toolOff(tool) ? [TOOL] : []].some(id => outranked(layers, id)) ? HELD : ''
    return { ...rows, layers, locked, allowed: [], fallback: null, ...choice, revision: revisionOf(row?.options.config) }
  }

  // Each edit is first checked under Harness's lock without writing. The row that can be stale goes first;
  // should the tool then fail after all, that save is taken back.
  const saveModels = async ({ editor, row, tool, layers }, choice, revision) => {
    const select = current => {
      if (revisionOf(current) !== revision) throw STALE
      const { defaultModel: _, ...rest } = current
      return { ...rest, ...choice }
    }
    const enable = current => ({ ...current, modelSelection: true, modelDiscovery: true })
    const guarded = (entry, change) => current => {
      const next = change(current)
      if (outranked(layers, entry.options.id)) throw OUTRANKED
      return next
    }
    const edits = [...row ? [[row, guarded(row, select)]] : [], ...toolOff(tool) ? [[tool, guarded(tool, enable)]] : []]
    for (const [entry, change] of edits) {
      try { await editor.edit(entry, current => { change(current); throw VALID }) } catch (error) { if (error !== VALID) throw error }
    }
    // Harness can only remove a row unconditionally, so one this save adds is switched off instead.
    let previous = { enabled: false, allowedModels: [] }
    let saved = choice
    if (!row) await editor.insert({ id: ROW, name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings', config: choice })
    else await editor.edit(row, current => { saved = guarded(row, select)(current); previous = current; return saved })
    if (!toolOff(tool)) return
    try {
      await editor.edit(tool, guarded(tool, enable))
    } catch (error) {
      const added = editor.entries().find(one => one?.options?.id === ROW)
      try {
        // A save another window made since is never overwritten.
        if (added) await editor.edit(added, current => { if (revisionOf(current) !== revisionOf(saved)) throw STALE; return previous })
      } catch (undo) {
        throw new Halfway(undo === STALE ? 'The models were saved and then changed in another window, but choosing a model could not be switched on. Review them, then try again.'
          : 'The save stopped halfway and could not be undone. Reopen /settings to see what is allowed.')
      }
      throw error
    }
  }

  // The models Harness listed last, by provider, and the reads still in flight for this configuration.
  let catalog = new Map()
  let modelReads = new Map()
  let catalogFull = false
  let modelEpoch = 0
  let modelStamp
  let modelGate = new AbortController()
  let settingsTicket = 0
  const providerNamespaces = () => {
    const names = new Set(['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-api-key', 'llm-deepseek-account'])
    try { for (const one of ctx.get('llm')?.listConfigurableProviders?.() ?? []) if (one.settingsNs) names.add(one.settingsNs) } catch {}
    return names
  }
  const modelConfig = () => {
    let providers = ''
    try {
      const configurable = (ctx.get('llm')?.listConfigurableProviders?.() ?? []).map(one => [one.provider, one.settingsNs, one.settingsPath, one.declared])
      providers = JSON.stringify([(ctx.get('llm')?.listProviders() ?? []).map(one => one.id), configurable])
    } catch {}
    return providers
  }
  const catalogList = () => {
    const out = []
    try {
      for (const { id } of ctx.get('llm')?.listProviders() ?? []) {
        const list = catalog.get(id)
        if (list) out.push(...list)
      }
    } catch {}
    return out
  }
  const invalidateModels = () => {
    modelStamp = undefined
    modelEpoch += 1
    modelReads = new Map()
    catalogFull = false
    const old = modelGate
    modelGate = new AbortController()
    old.abort()
  }
  for (const event of ['credentials/reference-updated', 'credentials/record-updated', 'llm/adapters-updated', 'llm/models-updated']) {
    ctx.on(event, invalidateModels)
  }
  ctx.on('settings/document-updated', ns => { if (ns === undefined || providerNamespaces().has(ns)) invalidateModels() })
  const modelNow = () => {
    const now = modelConfig()
    if (modelStamp === undefined) modelStamp = now
    else if (modelStamp !== now) invalidateModels()
    if (modelStamp === undefined) modelStamp = now
    return modelEpoch
  }
  let pinned = []               // allowed when the list was opened: they stay on top, so a tick moves nothing
  const nameOf = route => catalogList().find(one => one.route === route)?.name || route.slice(route.indexOf('/') + 1)
  const modelSettings = async open => {
    const state = await modelState()
    if (!state) return []
    const allowed = state.allowed.map(written)
    const fallback = state.fallback ? written(state.fallback) : ''
    if (open) pinned = allowed
    const { revision, locked } = state
    const tick = route => ({ value: route, label: nameOf(route), detail: route, mark: allowed.includes(route) ? 'allowed' : '' })
    const main = 'Same as main session'
    const names = allowed.map(nameOf).join(', ')
    const all = [...new Set([...pinned, ...allowed, ...catalogList().map(({ route }) => route)])]
    return [
      { id: 'allowed', group: 'Subagents', name: 'Allowed models', value: allowed.length === 0 ? 'None' : names.length <= 60 ? names : `${allowed.length} models`, many: true, revision, locked, choices: all.map(tick),
        about: 'Models you can ask for by name, or part of it, when you want a subagent. With none allowed, subagents run on the main session\'s model. Applies to the next subagent.' },
      { id: 'default', group: 'Subagents', name: 'Default model', value: fallback ? nameOf(fallback) : main, revision, locked,
        about: 'Runs a subagent you named no model for. Forked subagents always use the main session\'s model.',
        choices: allowed.length === 0 && !fallback ? [] : [{ value: '', label: main, detail: '', mark: fallback ? '' : 'current' },
          ...[...new Set([...allowed, ...fallback ? [fallback] : []])].map(route => ({ value: route, label: nameOf(route), detail: route, mark: route === fallback ? 'current' : '' }))] },
    ]
  }
  const buildSettings = async open => {
    const models = await modelSettings(open).catch(() => [])
    return { models, rows: [...models, ...numberRows()] }
  }
  // `done` is what became of a change: empty when it worked. Only a direct answer carries it.
  const tellSettings = async (open, done) => {
    const { models, rows } = await buildSettings(open)
    send('live/settings', { rows, done })
    return models.length > 0
  }

  // Reads still in flight are shared; a settled or timed out read is dropped so the next listing reads fresh.
  const readProvider = (id, epoch) => {
    const key = `${epoch}\0${id}`
    let read = modelReads.get(key)
    if (read === undefined) {
      read = Promise.resolve().then(() => ctx.get('llm').listModels(id))
        .then(models => ({ list: models.map(model => ({ route: `${id}/${model.id}`, name: model.name })) }))
        .catch(bad => ({ bad }))
      modelReads.set(key, read)
      const done = () => { if (modelReads.get(key) === read) modelReads.delete(key) }
      read.then(done, done)
    }
    return { key, read }
  }
  const waitRead = (read, gate) => {
    if (gate.signal.aborted) return Promise.resolve({ aborted: true })
    return new Promise(resolve => {
      let done = false
      let timer
      const finish = value => {
        if (done) return
        done = true
        clearTimeout(timer)
        gate.signal.removeEventListener('abort', abort)
        resolve(value)
      }
      const abort = () => finish({ aborted: true })
      timer = setTimeout(() => finish({ timedOut: true }), PATIENCE)
      gate.signal.addEventListener('abort', abort, { once: true })
      read.then(finish)
    })
  }
  // The models of every provider, or of one. `each` hears of a provider that did not answer, which must not hide the others.
  const listModels = async (each, only, epoch, gate, settle = false) => {
    const llm = ctx.get('llm')
    const ids = llm.listProviders().map(({ id }) => id).filter(id => !only || id === only)
    let complete = true
    const lists = await Promise.all(ids.map(async (id, i) => {
      const { key, read } = readProvider(id, epoch)
      const result = await waitRead(read, gate)
      if (!settle && (result.aborted || gate.signal.aborted || modelNow() !== epoch)) return []
      if (result.timedOut) {
        if (modelReads.get(key) === read) modelReads.delete(key)
        complete = false
        each?.(i, id, [], new Error('timed out'))
        return []
      }
      if (result.bad) { complete = false; each?.(i, id, [], result.bad); return [] }
      catalog.set(id, result.list)
      each?.(i, id, result.list, undefined)
      return result.list
    }))
    if (!only && !settle && !gate.signal.aborted && complete) catalogFull = true
    return lists.flat()
  }
  // Fills the list on screen. While a provider takes long, those that have answered are shown, at most every PART_MS.
  const tellModels = async of => {
    for (let restarts = 0; ; restarts += 1) {
      const settle = restarts >= MODEL_RESTARTS
      const epoch = modelNow()
      const gate = settle ? new AbortController() : modelGate
      const rows = []
      let last = Date.now()
      let early
      const show = () => {
        early = undefined
        last = Date.now()
        if (!settle && (gate.signal.aborted || modelNow() !== epoch)) return false
        send('live/models', { models: rows.flat(), of })
        return true
      }
      await listModels((i, id, list, bad) => {
        if (of && of !== id) return
        if (!settle && gate.signal.aborted) return
        rows[i] = bad ? [{ down: id, why: short(bad) }] : list
        early ??= setTimeout(show, Math.max(0, last + PART_MS - Date.now()))
      }, of, epoch, gate, settle).finally(() => clearTimeout(early))
      if (!settle && (gate.signal.aborted || modelEpoch !== epoch || modelNow() !== epoch || !show())) continue
      if (settle) show()
      return
    }
  }
  // Lists every provider until the catalogue is stable, then sends the result without `done`.
  const refreshSettings = async ticket => {
    for (let restarts = 0; ; restarts += 1) {
      const settle = restarts >= MODEL_RESTARTS
      const epoch = modelNow()
      const gate = settle ? new AbortController() : modelGate
      await listModels(undefined, undefined, epoch, gate, settle)
      if (ticket !== settingsTicket) return
      if (!settle && (gate.signal.aborted || modelEpoch !== epoch || modelNow() !== epoch)) continue
      const { rows } = await buildSettings(false)
      if (ticket !== settingsTicket) return
      if (!settle && (gate.signal.aborted || modelEpoch !== epoch || modelNow() !== epoch)) continue
      send('live/settings', { rows })
      return
    }
  }

  // Changes one of them. Returns what to say when it did not simply work.
  const change = async (id, value, revision) => {
    const def = NUMBERS.find(one => one.id === id)
    if (def) {
      const n = Number(value)
      if (value !== '' && !fits(n, def)) return 'That number is not possible.'
      if (!/^\d+$/.test(revision)) throw STALE
      await ctx.get('settings').mutate(def.ns, [value === '' ? { op: 'unset', path: [def.key] } : { op: 'set', path: [def.key], value: n }], Number(revision))
      return
    }
    const state = await modelState()
    if (!state) return 'This Harness profile cannot give subagents their own model'
    if (state.locked) return `Read-only: ${state.locked}`
    if (state.revision !== revision) throw STALE
    let { allowed, fallback } = state
    // A provider has no slash in its name; a model may.
    const at = value.indexOf('/')
    const route = value === '' && id === 'default' ? null : at > 0 ? routeOf({ provider: value.slice(0, at), model: value.slice(at + 1) }) : undefined
    if (route === undefined || !['default', 'allowed'].includes(id)) return 'That is not a model.'
    if (id === 'default') fallback = route
    else if (allowed.some(one => written(one) === value)) {
      allowed = allowed.filter(one => written(one) !== value)
      if (fallback && written(fallback) === value) fallback = null
    } else if (allowed.length < ALLOWED_MOST) allowed = [...allowed, route]
    else return `At most ${ALLOWED_MOST} models can be allowed.`
    // Harness refuses an enabled setting without models.
    await saveModels(state, { enabled: allowed.length > 0, allowedModels: allowed, ...fallback && { defaultModel: fallback } }, revision)
  }

  // Tells the main agent which models a subagent may have, as it could not find one by its name otherwise.
  // Harness rereads this before each request, and sends it only when it changed.
  const child = agent => agent === undefined || (agent.session.header.delegationDepth ?? 0) > 0
  ctx.inject?.(['systemPrompt'], scope => {
    scope.systemPrompt.context({
      name: 'dshrs:subagent-models', order: scope.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 1, interpolate: false,
      text: ({ agent }) => {
        if (child(agent)) return ''
        let rows
        try { rows = modelRows() } catch {}
        const { allowed = [], fallback } = choiceOf(rows?.row?.options.config) ?? {}
        if (rows?.tool?.options.config?.modelSelection !== true || allowed.length === 0) return ''
        const line = ({ provider, model }) => `provider \`${provider}\`, model \`${model}\``
        return [
          'Models the user allows for the `subagent` tool:', ...allowed.slice(0, 40).map(route => `- ${line(route)}`),
          ...allowed.length > 40 ? [`- and ${allowed.length - 40} more: call \`list_subagent_models\``] : [],
          'This list is current and may include models you do not know; they exist. When the user describes a subagent by a word that matches a name here, even partly, they mean that model: pass its exact provider and model, and do not search the workspace for the word. If several match, prefer the closest name; if none does, say so instead of using another model.',
          `Without a provider and model, a subagent runs on ${fallback ? line(fallback) : 'your own model'}. \`subagent_fork\` always runs on your own model.`,
        ].join('\n')
      },
    })
  })

  // Left to itself, the model watches with a schedule: a whole turn each time, even when nothing changed.
  const WATCHING = [
    'When the user asks you to watch something that changes on its own, such as a pull request, CI, a deployment or a log, start `bash` with `run_in_background`: a script that reads the state every 30 to 60 seconds (every second for local files), prints what changed and exits as soon as there is something to act on, failures included. Give it the state you have already handled to compare with, let a failed read neither end it nor count as a change, and make it give up after the time the user gave, or two hours.',
    'Then say what you are watching and that it lasts only while this session is open, and end your turn. Do not wait for it with `job_output`: its exit wakes you. Act on what it found, and start it again while there is more to watch.',
    'Use `schedule_create` instead when the user names a time or an interval, or wants it to outlast this session. It runs a whole turn each time, even when nothing changed.',
  ].join('\n')
  ctx.inject?.(['systemPrompt', 'tools'], scope => {
    scope.systemPrompt.section({
      name: 'dshrs:watching', order: scope.systemPrompt.getSectionOrder('TOOL_SCHEDULE') + 1, interpolate: false,
      text: ({ agent, scope: viewer }) =>
        !child(agent) && ['bash', 'job_output', 'schedule_create'].every(one => scope.tools.get(one, viewer) !== undefined) ? WATCHING : '',
    })
  })

  // `/providers`: who serves models, and how to get in. Each step the user must take is one `live/ask`.
  const valueAt = (value, path) => path.reduce((at, one) => at === null || typeof at !== 'object' ? undefined : at[one], value)
  // A settings schema is a graph: objects name fields in `dict`, records and arrays have theirs in `inner`, unions in `list`.
  const schemaNode = ({ uid, refs = {} } = {}, path) => {
    const down = (node, one) => {
      if (node?.type === 'object') return refs[node.dict?.[one]]
      if (node?.type === 'dict' || (node?.type === 'array' && /^(0|[1-9]\d*)$/.test(one))) return refs[node.inner]
      if (node?.type === 'union') for (const id of node.list ?? []) { const found = down(refs[id], one); if (found) return found }
    }
    return { node: path.reduce(down, refs[uid]), refs }
  }
  const credentialField = ({ node, refs }) => {
    const names = one => one?.meta?.role === 'credential-ref' || (one?.type === 'union' && (one.list ?? []).some(id => names(refs[id])))
    if (node?.type === 'union') for (const id of node.list ?? []) { const field = credentialField({ node: refs[id], refs }); if (field) return field }
    if (node?.type === 'object') return Object.keys(node.dict ?? {}).find(key => names(refs[node.dict[key]]))
  }
  // Where the key of a provider goes that names no place itself: the rule of dshrs and Harness's own page.
  const derivedRef = provider => {
    const ref = `${provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
    return /^[A-Za-z_]\w*$/.test(ref) ? ref : undefined
  }

  // What the settings say of each provider; its keys are only read by `providerRows`.
  const routes = () => {
    const llm = ctx.get('llm')
    const active = new Set(llm.listProviders().map(({ id }) => id))
    const sections = new Map((ctx.get('settings')?.describe({ redactSecrets: true }) ?? []).map(one => [one.ns, one]))
    const flows = new Map((ctx.get('authorization')?.list() ?? []).map(flow => [flow.key, flow]))
    return llm.listConfigurableProviders().map(one => {
      const section = sections.get(one.settingsNs)
      const profile = valueAt(section?.value, one.settingsPath)
      const field = credentialField(schemaNode(section?.schema, one.settingsPath))
      const ref = (field && valueAt(profile, [field])) || undefined
      return {
        ...one, field, ref, flow: flows.get(`llm-pi-ai/${one.provider}`), revision: section?.revision, env: one.nativeAuth?.env ?? [], custom: one.declared === true,
        inherited: one.settingsPath.length > 0 && valueAt(section?.base, one.settingsPath) !== undefined,
        state: active.has(one.provider) ? 'active' : profile !== undefined ? 'configured' : 'dormant',
      }
    })
  }
  const providerRows = async () => {
    const credentials = ctx.get('credentials')
    const rows = await Promise.all(routes().map(async row => {
      const { ref, flow } = row
      const [key, record] = await Promise.all([ref && credentials?.describe(ref).catch(() => {}), flow && credentials?.describeRecord(flow.key).catch(() => {})])
      return { ...row, set: key?.configured === true, signedIn: record?.configured === true }
    }))
    const rank = { active: 0, configured: 1, dormant: 2 }
    return rows.sort((a, b) => rank[a.state] - rank[b.state] || (a.provider < b.provider ? -1 : 1))
  }
  // Who else reads a key: those that name it, and those set up without naming one that Harness looks it up for.
  const sharers = (rows, ref, provider) => rows.filter(row => row.provider !== provider && (row.ref ? row.ref === ref : row.state !== 'dormant' && row.env.includes(ref))).map(row => row.provider).sort()
  const pick = (rows, id) => {
    const row = rows.find(({ provider }) => provider === id)
    const to = row?.ref ?? derivedRef(id)
    return row && { ...row, to, others: sharers(rows, to, id) }
  }

  const short = error => { const text = String(error?.message ?? error).replace(/\s+/g, ' ').trim(); return text.length > 200 ? `${text.slice(0, 199)}…` : text }
  // An "API key" way of signing in is the same as the key itself.
  const ways = ({ flow, field }) => (flow?.methods ?? []).filter(({ id }) => !(field && id === 'api-key'))
  const providerChoice = row => {
    const { provider, displayName, state, custom, ref, set, field, env, error } = row
    const methods = ways(row).map(({ label }) => label).join(', ')
    const facts = [custom && 'custom', row.signedIn ? 'signed in' : methods && `sign in: ${methods}`,
      ref ? `key ${ref} ${set ? 'set' : 'missing'}` : field && env[0] && `API key (${env[0]})`, error && short(error)]
    return {
      value: `/providers ${provider}`, label: displayName && displayName !== provider ? `${provider} (${displayName})` : provider,
      mark: state === 'active' ? '✓ active' : state === 'configured' ? 'configured' : '', detail: facts.filter(Boolean).join(' · '),
    }
  }
  const providerActions = row => {
    const { provider, state, custom, flow, field, ref, env, settingsPath, to, others, inherited } = row
    const out = []
    const add = (act, label, detail) => out.push({ value: `/providers ${provider} ${act}`, label, detail })
    if (state === 'active') add('models', 'Choose a model', `models served by ${provider}`)
    if (custom) { add('edit', 'Edit provider', 'endpoint, protocol, key and models'); return out }
    for (const { id, label } of ways(row)) add(`signin:${id}`, `Sign in · ${label}`, flow.label)
    if (row.signedIn) add('forget', 'Forget sign-in', 'deletes the local record; the issuer is not told')
    // One that is only signed in to takes no key, unless one is recorded.
    const signInOnly = !ref && env.length === 0 && flow && flow.methods.every(({ id }) => id !== 'api-key')
    // Choosing one is the consent, so it says who else is affected, and comes back with their names.
    const names = others.length ? ` ${others.join()}` : ''
    const also = others.length ? `also the key of ${others.join(', ')} · ` : ''
    if (field && !signInOnly && to) add(`setkey${names}`, 'Set API key', `${also}stored by Harness as ${to}`)
    if (field && !signInOnly && row.set) add(`clearkey${names}`, 'Clear API key', `${also}unset ${ref}`)
    if (settingsPath.length > 0) {
      if (state === 'dormant') add('activate', 'Activate route', 'add its profile to your settings')
      else add('deactivate', 'Remove route', inherited ? 'not possible here: declared by an inherited configuration layer' : 'remove its profile from your settings')
    }
    return out
  }

  // Asks the user, and resolves with the answer: a text, or the id of a choice. `signal` withdraws the question.
  let asked = 0
  const answers = new Map()
  const ask = (question, signal) => {
    let id
    const promise = new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      id = ++asked
      const end = () => { signal?.removeEventListener('abort', gone); return answers.delete(id) }
      const gone = () => { if (end()) { send('live/ask', { id, gone: true }); reject(new Error('withdrawn')) } }
      answers.set(id, { yes: value => { if (end()) resolve(value) }, no: () => { if (end()) reject(new Error('cancelled')) } })
      signal?.addEventListener('abort', gone, { once: true })
      send('live/ask', { id, ...question })
    })
    promise.questionId = id
    return promise
  }

  const announce = text => send('live/said', { text })
  // A sign-in error without the provider's reply, which can hold tokens and is quoted in many ways:
  // what follows the first separator goes, except a standard OAuth error code. The rule of dshrs.
  const withoutReply = error => {
    const text = String(error?.message ?? error)
    if (/is not valid JSON/.test(text)) return 'the provider sent a reply that is not valid JSON'
    const at = text.search(/:(?:\s|$)|\b(?:body|details)=|[{[]\s*"/)
    if (at < 0) return text
    const [code] = /\b(?:access_denied|expired_token|invalid_(?:client|grant|request|scope)|unauthorized_client|unsupported_grant_type|server_error|temporarily_unavailable)\b/.exec(text.slice(at)) ?? []
    return `${text.slice(0, at).trimEnd()}: ${code ? `${code} ` : ''}[details not shown]`
  }
  let signing                   // stops the sign-in that is running
  const signIn = async (row, method) => {
    if (signing) return announce('A sign-in is already pending.')
    const { provider, flow } = row
    const stop = signing = new AbortController()
    const { signal } = stop
    const title = `Sign in · ${flow.label}`
    let notice = {}             // what the user must do elsewhere, which a question does not replace
    const typed = []            // what an error must not repeat
    let shown
    // Without a question there is only this, until the sign-in ends or the user stops it.
    const wait = () => {
      shown = new AbortController()
      ask({ signIn: true, title, text: 'Waiting for the sign-in…', ...notice }, AbortSignal.any([signal, shown.signal])).catch(error => { if (error.message === 'cancelled') stop.abort(error) })
    }
    let again                   // asks the question on screen once more, with what the user must do since
    wait()
    try {
      const { status } = await ctx.get('authorization').begin({
        key: flow.key, method, signal,
        interaction: {
          notify: ({ message, url, code }) => {
            if (signal.aborted) return
            notice = { ...message && { text: message }, url: /^https?:\/\//.test(url ?? '') ? url : undefined, code }
            if (again) return again.abort()
            shown.abort()
            wait()
          },
          prompt: async ({ signal: own, kind, message, placeholder, options }) => {
            shown.abort()
            try {
              for (;;) {
                const mine = again = new AbortController()
                try {
                  const value = await ask({ signIn: true, title, ...notice, ...message && { text: message }, hint: placeholder, typed: kind !== 'select', secret: kind === 'secret', options }, AbortSignal.any([signal, mine.signal, ...own ? [own] : []]))
                  if (kind !== 'select') typed.push(value.trim())
                  return value
                } catch (error) {
                  if (!mine.signal.aborted || signal.aborted || own?.aborted) throw error
                }
              }
            } catch (error) {
              if (error.message === 'cancelled') stop.abort(error)
              throw error
            } finally {
              again = undefined
              if (!signal.aborted) wait()
            }
          },
        },
      })
      if (status !== 'authorized' || signal.aborted) return announce('Sign-in cancelled.')
      // The settings may have changed while the user was in the browser.
      const now = await providerRow(provider)
      if (now?.state === 'dormant' && now.settingsPath.length > 0) {
        try { await setRoute(now, {}) } catch { return announce(`Signed in to ${provider}, but its route is not active yet · /providers ${provider} activate`) }
      }
      announce(`Signed in to ${provider}.`)
    } catch (error) {
      announce(signal.aborted ? 'Sign-in cancelled.' : `Sign-in failed: ${scrub(withoutReply(error), ...typed)}`)
    } finally {
      signing = undefined
      shown.abort()
    }
  }
  const providerRow = async id => pick(routes(), id)
  const setRoute = async ({ settingsNs, settingsPath: path, revision }, value) => {
    await ctx.get('settings').mutate(settingsNs, [value ? { op: 'set', path, value } : { op: 'unset', path }], revision)
    invalidateModels()
  }

  const runAction = async (row, act, sessionId) => {
    const { provider, ref, field, flow, settingsNs, settingsPath, to, others, inherited } = row
    const credentials = ctx.get('credentials')
    if (act === 'models') return tellModels(provider)
    if (act === 'edit') return editCustom(sessionId, provider)
    if (act.startsWith('signin:')) return signIn(row, act.slice(7))
    if (act === 'forget') { await credentials.deleteRecord(flow.key); invalidateModels(); return announce(`${provider}: local sign-in forgotten (the issuer was not told)`) }
    if (act === 'clearkey') {
      // Asked only if others lose it too: a narrow list may not have shown them all.
      let named
      const lost = async () => {
        const now = await providerRow(provider)
        named = now?.ref === ref
        return named && now.others.length > 0 && loses(ref, now.others)
      }
      if (!await agreed('Clear API key', 'Keep key', 'Clear key', lost, question => ask({ ...question, more: false }))) return
      if (!named) return announce(`${provider}: its settings changed meanwhile, so the key was not cleared. Try again.`)
      const cleared = await clearKey(ref)
      invalidateModels()
      return announce(`${provider}: ${cleared.said}`)
    }
    if (act === 'activate') { await setRoute(row, {}); return announce(`${provider}: route activated`) }
    // Harness would write it back.
    if (act === 'deactivate' && inherited) return announce(`${provider} is declared by an inherited configuration layer; remove it there.`)
    if (act === 'deactivate') { await setRoute(row); return announce(`${provider}: route removed from your settings`) }
    if (act !== 'setkey') return
    const key = await ask({ title: 'API key', text: `Key for ${provider}, stored as ${to}.${others.length ? ` It becomes the key of ${others.join(', ')} too.` : ''} It goes only to Harness's credential store.`, typed: true, secret: true }).catch(() => {})
    if (key === undefined) return
    if (!/^[\x21-\x7e]+$/.test(key)) return announce('That key contains characters no HTTP header can carry.')
    // The settings may have changed while the key was typed.
    const now = await providerRow(provider)
    if (!now || now.ref !== ref || now.others.join() !== others.join()) return announce(`${provider}: its settings changed meanwhile, so the key was not stored. Try again.`)
    // The place is recorded first: a key that nothing names is never read.
    if (!ref) await ctx.get('settings').mutate(settingsNs, [{ op: 'set', path: [...settingsPath, field], value: to }], now.revision)
    // What went wrong is not repeated, in case it says the key.
    try {
      await credentials.set(to, key)
      invalidateModels()
    } catch {
      const left = ref ? undefined : await providerRow(provider).catch(() => {})
      // A place without a key would only stand in the way, unless something else changed it since.
      if (left?.ref === to) {
        const all = ctx.get('settings').describe({ redactSecrets: true }).find(({ ns }) => ns === settingsNs)
        const made = now.state === 'dormant' && settingsPath.length > 0 && Object.keys(valueAt(all?.user, settingsPath) ?? {}).join() === field
        await ctx.get('settings').mutate(settingsNs, [{ op: 'unset', path: made ? settingsPath : [...settingsPath, field] }], left.revision).catch(() => {})
      }
      return announce(`${provider}: Harness could not store the key.`)
    }
    announce(`${provider}: key stored behind ${to}`)
  }

  // Custom providers: hand-declared routes, edited as a draft and saved in one go. The rules are dshrs's.
  // Whatever would send a saved key or header somewhere new, or change a key that others use, is asked first.
  const CUSTOM_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
  const PROBE = '\0probe'       // stands for any provider in a path through the schema
  const MODELS_MOST = 5000
  const FOUND_MOST = 2000
  const TEXT_MOST = 4096
  const unionValues = (schema, path) => {
    const { node, refs } = schemaNode(schema, path)
    const target = node?.type === 'array' ? refs[node.inner] : node
    return target?.type === 'union' ? (target.list ?? []).map(id => refs[id]).filter(one => one?.type === 'const' && typeof one.value === 'string').map(({ value }) => value) : []
  }
  const reasoningLevels = schema => {
    const { node, refs } = schemaNode(schema, ['providers', PROBE, 'models', '0', 'reasoningEfforts'])
    for (const id of node?.type === 'union' ? node.list ?? [] : []) {
      const keys = refs[id]?.type === 'dict' ? refs[refs[id].sKey] : undefined
      if (keys?.type === 'union') return (keys.list ?? []).map(key => refs[key]?.value).filter(value => typeof value === 'string')
    }
    return []
  }
  // The settings whose schema takes hand-declared routes.
  const customSection = () => {
    if (!ctx.get('credentials')) throw new Error('this Harness profile has no credential store')
    const found = (ctx.get('settings')?.describe({ redactSecrets: true }) ?? []).find(({ schema }) => unionValues(schema, ['providers', PROBE, 'api']).length > 0
      && schemaNode(schema, ['providers', PROBE, 'baseURL']).node && schemaNode(schema, ['providers', PROBE, 'models']).node?.type === 'array')
    if (!found) throw new Error('this Harness profile takes no custom providers')
    return found
  }
  const takesCustom = () => { try { return Boolean(customSection()) } catch { return false } }
  const isCustom = provider => ctx.get('llm').listConfigurableProviders().some(one => one.provider === provider && one.declared === true)
  const refOf = profile => typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv !== '' ? profile.apiKeyEnv : undefined
  // A key whose state cannot be read counts as one that may be set.
  const keyState = async ref => {
    if (ref === undefined) return
    try { const { configured, source } = await ctx.get('credentials').describe(ref); return { set: configured, maybe: configured, source } } catch { return { set: false, maybe: true, source: 'state unknown' } }
  }
  // Harness deletes only what it stored, so what is true afterwards is read again.
  const clearKey = async ref => {
    await ctx.get('credentials').unset(ref)
    invalidateModels()
    const state = await keyState(ref)
    return { state, said: state.set ? `${ref} is still set outside Harness's store (${state.source ?? 'source unknown'}); remove it there` : state.maybe ? `could not check whether ${ref} was cleared` : `${ref} cleared` }
  }
  const loses = (ref, others) => ({
    said: `Delete the stored credential ${ref}?\n${others.length ? `${others.join(', ')} also use it, and other features may.` : 'Other routes or Harness features that name it will lose it too.'}`, bound: others.join(' '),
  })
  const bare = url => url?.replace(/\/+$/, '')
  const plain = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  const numbered = n => n < 1000 ? `${n}` : n < 1e6 ? `${+(n / 1000).toFixed(1)}k` : `${+(n / 1e6).toFixed(1)}M`

  const levelsText = value => value === undefined ? '' : value === false ? '-' : Object.entries(value).map(([level, wire]) => wire === level ? level : `${level}=${wire ?? ''}`).join(', ')
  const readLevels = (text, known, kept) => {
    if (text.trim() === '') return undefined
    if (text.trim() === '-') return false
    const out = {}
    for (const part of text.split(',').map(one => one.trim()).filter(Boolean)) {
      const [, level, wire] = /^([^=]*?)\s*(?:=\s*(.*))?$/.exec(part)
      if (known.length && !known.includes(level) && !(plain(kept) && level in kept)) throw new Error(`Unknown reasoning level ${level}; Harness offers ${known.join(', ')}`)
      if (level in out) throw new Error(`Reasoning level ${level} is listed twice`)
      out[level] = wire === undefined ? level : wire || null
    }
    return out
  }
  const modelText = one => [one.name, one.contextWindow && `${numbered(one.contextWindow)} ctx`, one.maxTokens && `${numbered(one.maxTokens)} out`, one.input?.join('+'),
    one.reasoningEfforts === false ? 'no reasoning' : one.reasoningEfforts && `${Object.keys(one.reasoningEfforts).length} levels`].filter(Boolean).join(' · ')
  const FIELDS = ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']

  // What is saved of a provider, as a draft; or an empty one.
  const loadDraft = async (provider, added) => {
    const section = customSection()
    const draft = {
      create: provider === undefined, provider: provider ?? '', section, protocols: unionValues(section.schema, ['providers', PROBE, 'api']),
      levels: reasoningLevels(section.schema), inputs: unionValues(section.schema, ['providers', PROBE, 'models', '0', 'input']), typed: '', key: 'type', models: [], headers: [], shared: [],
    }
    if (draft.create) return Object.assign(draft, { displayName: '', baseURL: '', api: draft.protocols[0] })
    const path = ['providers', provider]
    const profile = valueAt(section.value, path)
    // One that was just added may not be listed yet.
    if (!profile || !(added || isCustom(provider))) throw new Error(`${provider} is not a custom provider any more`)
    const models = Array.isArray(profile.models) ? profile.models : []
    if (models.length > MODELS_MOST) throw new Error(`${provider} has ${models.length} models; edit it in its settings file`)
    if ([profile.displayName, profile.baseURL, ...models.flatMap(({ id, name }) => [id, name])].some(text => text?.length > TEXT_MOST)) throw new Error(`${provider} has a value too long to edit safely here`)
    // The values as written: the effective ones have the defaults filled in, which here mean "inherit".
    const own = valueAt(section.user, [...path, 'models'])
    const ref = refOf(profile)
    return Object.assign(draft, {
      key: ref ? 'keep' : 'none', profile, ref, refState: await keyState(ref), shared: ref ? sharers(routes(), ref, provider) : [], headers: Object.keys(profile.headers ?? {}).sort(),
      inherited: valueAt(section.base, path) !== undefined, refInherited: valueAt(section.base, [...path, 'apiKeyEnv']) !== undefined,
      displayName: profile.displayName ?? '', baseURL: profile.baseURL ?? '', api: profile.api,
      models: models.map((model, i) => {
        const shown = Array.isArray(own) && own.length === models.length ? own[i] : model
        const kept = Object.fromEntries(FIELDS.filter(key => shown[key] !== undefined && !(key === 'input' && !shown.input.length)).map(key => [key, shown[key]]))
        return { from: model.id, was: kept, id: model.id, ...kept }
      }),
    })
  }
  const modelKey = model => JSON.stringify([model.from, model.id, ...FIELDS.map(key => model[key])])
  const drafted = draft => JSON.stringify([draft.provider, draft.displayName, draft.baseURL, draft.api, draft.key, draft.typed, draft.models.map(modelKey)])

  // The saved models as written, with nothing redacted or filled in. They go back to the settings and nowhere else.
  const writtenModels = (ns, provider, saved) => {
    const { user, base, value } = ctx.get('settings').describe().find(one => one.ns === ns) ?? {}
    return [user, base, value].map(layer => valueAt(layer, ['providers', provider, 'models']))
      .find(models => Array.isArray(models) && models.length === saved.length && models.every((model, i) => model?.id === saved[i].id))
  }

  // Changes of a list of models, addressed by their place in the saved one.
  const modelOps = (path, saved, models, written) => {
    const ops = []
    let whole
    const kept = new Set()
    let next = saved.length
    for (const model of models) {
      const at = model.from === undefined ? -1 : saved.findIndex(({ id }, i) => id === model.from && !kept.has(i))
      if (at < 0) {
        ops.push({ op: 'set', path: [...path, String(next++)], value: Object.fromEntries(['id', ...FIELDS].filter(key => model[key] !== undefined).map(key => [key, model[key]])) })
        continue
      }
      kept.add(at)
      const edits = FIELDS.filter(key => JSON.stringify(model[key]) !== JSON.stringify(model.was[key])).map(key => [key, model[key]])
      if (model.id !== model.from) edits.unshift(['id', model.id])
      if (edits.every(([, value]) => value !== undefined)) {
        for (const [key, value] of edits) ops.push({ op: 'set', path: [...path, String(at), key], value })
        continue
      }
      // Harness answers an unset with what is inherited at that place, maybe another model's: the whole model is written.
      whole ??= written()
      if (!whole) throw new Error(`${model.from} cannot be read as written, so nothing was saved; edit it in its settings file`)
      ops.push({ op: 'set', path: [...path, String(at)], value: Object.fromEntries(Object.entries({ ...whole[at], ...Object.fromEntries(edits) }).filter(([, value]) => value !== undefined)) })
    }
    // From the end, so the places before stay what they are.
    for (let at = saved.length - 1; at >= 0; at--) if (!kept.has(at)) ops.push({ op: 'unset', path: [...path, String(at)] })
    return ops
  }

  // What must be agreed to before a draft's key or headers go to its address; nothing if all stays as it was.
  const exposure = async (draft, { ref, typed, headers }) => {
    const { create, provider, baseURL, api, profile } = draft
    // The draft, and so what is said here, is about the settings it was made from.
    const section = customSection()
    if (section.revision !== draft.section.revision) throw new Error('Settings changed elsewhere · nothing was sent or saved · F5 reloads')
    const stays = !create && bare(profile.baseURL) === bare(baseURL)
    const state = await keyState(ref)
    const from = state?.source ? ` (${state.source})` : ''
    const lines = []
    if (state?.maybe && !(draft.ref === ref && stays && draft.key !== 'none')) {
      lines.push(typed ? `The saved ${ref}${from} would serve ${baseURL} until the new key is stored, or for good if storing it fails.` : `The saved ${ref}${from} would be sent to ${baseURL} (value not shown).`)
    }
    if (!create && !stays && headers.length) lines.push(`Saved headers sent there: ${headers.join(', ')}`)
    const others = typed && ref ? sharers(routes(), ref, provider) : []
    if (others.length) lines.push(`The typed key replaces ${ref} for ${others.join(', ')} too.`)
    if (!lines.length) return ''
    // The rest is part of what is agreed to, even if it was not said.
    return { said: [...!create && !stays ? [`From: ${profile.baseURL}`, `To: ${baseURL}`] : [], ...lines].join('\n'), bound: JSON.stringify([lines, baseURL, api, section.revision]) }
  }
  // One question of the editor. Once the user has left it while it was busy, nothing more is asked.
  let walkedOff = false
  const askNext = (question, signal) => walkedOff ? Promise.reject(new Error('cancelled')) : ask(question, signal)
  const agrees = (title, text, no, yes, by = askNext) => by({ title, text, options: [{ id: '', label: no }, { id: 'yes', label: yes }], more: true }).then(value => value === 'yes', () => false)
  // Asks until the answer is about what is true now.
  const agreed = async (title, no, yes, compute, by) => {
    for (let last; ;) {
      const now = await compute()
      if (!now || now.bound === last) return true
      if (!await agrees(title, now.said, no, yes, by)) return false
      last = now.bound
    }
  }
  // What went wrong, unless it says a part of what was typed.
  const scrub = (error, ...secrets) => {
    const text = short(error)
    for (const secret of secrets) {
      const n = Math.min(8, secret?.length ?? 0)
      for (let i = 0; n > 0 && i + n <= secret.length; i += 1) if (text.includes(secret.slice(i, i + n))) return 'the reason is left out, as it repeats what was typed'
    }
    return text
  }
  const checkKey = key => { if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('That key contains characters no HTTP header can carry') }

  // Saves a draft. Returns what to say, and whether the editor is done.
  const saveDraft = async (draft, sessionId) => {
    const { create, provider, baseURL, api, displayName, profile, models } = draft
    const typed = draft.key === 'type' ? draft.typed.trim() : ''
    if (ctx.agents.get(sessionId)?.status === 'running') throw new Error('A turn is running · save when it finishes')
    if (!CUSTOM_ID.test(provider)) throw new Error(provider ? 'Provider IDs are lowercase words joined by hyphens, starting with a letter' : 'Enter a provider ID')
    if (!/^https?:\/\/./.test(baseURL)) throw new Error(baseURL ? 'The base URL begins with http:// or https://' : 'Enter the base URL')
    if ([displayName, baseURL, provider, typed].some(text => text.length > TEXT_MOST)) throw new Error(`Each field takes at most ${TEXT_MOST} characters`)
    if (models.length > MODELS_MOST) throw new Error(`A provider can have at most ${MODELS_MOST} models here`)
    if (typed) checkKey(typed)
    if (draft.key === 'type' && !typed) throw new Error('Type the API key, or choose another key option')
    const llm = ctx.get('llm')
    if (create && (valueAt(draft.section.value, ['providers', provider]) || valueAt(draft.section.base, ['providers', provider])
      || [...llm.listConfigurableProviders().map(one => one.provider), ...llm.listProviders().map(one => one.id)].includes(provider))) throw new Error(`${provider} is already a provider ID in this profile`)
    if (draft.key === 'none' && draft.ref && draft.refInherited) throw new Error(`${draft.ref} is named by an inherited layer and cannot be removed here; keep or replace the key`)
    // A new provider without a key can take the one that is already there under its name.
    const derived = derivedRef(provider)
    const there = create && !typed ? await keyState(derived) : undefined
    let reuse = false
    if (there?.maybe) {
      const said = await askNext({ title: 'Save provider', text: `${derived} may already be set${there.source ? ` (${there.source})` : ''}. Use it for this provider? It would be sent to ${baseURL}.`, more: true,
        options: [{ id: '', label: "Don't save" }, { id: 'none', label: 'Save without a key' }, { id: 'use', label: `Use ${derived}` }] }).catch(() => '')
      if (!said) return { said: 'Not saved · nothing was sent' }
      reuse = said === 'use'
    }
    const ref = typed ? draft.ref ?? derived : reuse ? derived : draft.key === 'keep' ? draft.ref : undefined
    if (typed && !ref) throw new Error(`Harness has no place for a key of ${provider}`)
    // That a key found under the name goes to the address was just agreed to.
    if (!await agreed('Save provider', "Don't save", 'Save and send', () => exposure(draft, { ref: reuse ? undefined : ref, typed: Boolean(typed), headers: draft.headers }))) return { said: 'Not saved · nothing was sent' }

    const path = ['providers', provider]
    let ops = []
    if (create) {
      ops.push({ op: 'set', path, value: { api, baseURL, models: modelOps([], [], models).map(({ value }) => value), ...displayName && { displayName }, ...ref && { apiKeyEnv: ref } } })
    } else {
      for (const [key, value] of Object.entries({ displayName, baseURL, api })) {
        if (value !== (profile[key] ?? '')) ops.push(value ? { op: 'set', path: [...path, key], value } : { op: 'unset', path: [...path, key] })
      }
      if (draft.key === 'none' && draft.ref) ops.push({ op: 'unset', path: [...path, 'apiKeyEnv'] })
      else if (ref && !draft.ref) ops.push({ op: 'set', path: [...path, 'apiKeyEnv'], value: ref })
      const saved = Array.isArray(profile.models) ? profile.models : []
      ops = ops.concat(modelOps([...path, 'models'], saved, models, () => writtenModels(draft.section.ns, provider, saved)))
    }
    if (!ops.length && !typed) return { said: 'Nothing to save' }
    if (ops.length) {
      try {
        await ctx.get('settings').mutate(draft.section.ns, ops, draft.section.revision)
        invalidateModels()
      } catch (error) {
        if (error?.code === 'SETTINGS_CONFLICT') throw new Error('Settings changed elsewhere · nothing saved · F5 reloads and discards this draft')
        throw error
      }
    }
    if (typed) {
      try { await ctx.get('credentials').set(ref, typed); invalidateModels() } catch (error) {
        return { said: `Settings saved, but the key was not stored: ${scrub(error, typed)} · Ctrl+S retries the key`, retry: true }
      }
    }
    return { done: create ? `${provider}: custom provider added` : ops.length ? `${provider}: provider saved` : `${provider}: key stored` }
  }

  // The models that the address lists, to choose from.
  const fetchModels = async draft => {
    const { provider, baseURL, api, create } = draft
    if (!/^https?:\/\/./.test(baseURL)) throw new Error('Enter the base URL first')
    const typed = draft.key === 'type' ? draft.typed.trim() : ''
    if (typed) checkKey(typed)
    // Harness adds the saved key and headers only if it is told whose they are, and then both.
    const saved = !create && ((!typed && draft.key === 'keep' && draft.ref) || draft.headers.length > 0)
    const ref = saved && !typed ? draft.ref : undefined
    if (saved && !await agreed('Fetch available models', "Don't send", 'Send to this endpoint', () => exposure(draft, { ref, typed: false, headers: draft.headers }))) return 'Nothing was sent · type a key to fetch without saved credentials'
    const stop = new AbortController()
    const over = new AbortController()
    askNext({ title: 'Fetch available models', text: 'Fetching available models…' }, over.signal).catch(error => { if (error.message === 'cancelled') stop.abort() })
    let found
    try {
      found = await ctx.get('llm').discoverModels(draft.section.ns, { baseURL, api, ...typed && { apiKey: typed }, ...saved && { provider } }, AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]))
    } catch (error) {
      if (stop.signal.aborted) return 'Fetch cancelled'
      throw new Error(`Fetch failed: ${scrub(error, typed)}`)
    } finally {
      over.abort()
    }
    // What an address says of its models is only taken as far as it makes sense.
    const words = text => typeof text === 'string' && text.trim() !== '' && text.length <= TEXT_MOST
    const count = n => Number.isSafeInteger(n) && n > 0 ? n : undefined
    const once = new Map()
    for (const one of Array.isArray(found) ? found : []) {
      if (!words(one?.id) || once.has(one.id)) continue
      once.set(one.id, { id: one.id, name: words(one.name) ? one.name : undefined, contextWindow: count(one.contextWindow), maxTokens: count(one.maxTokens),
        inputModalities: Array.isArray(one.inputModalities) ? one.inputModalities.filter(words) : undefined })
      if (once.size > FOUND_MOST) break
    }
    if (!once.size) return 'The endpoint listed no models · add them by hand'
    const shown = [...once.values()].slice(0, FOUND_MOST)
    const has = new Set(draft.models.map(({ id }) => id))
    const detail = one => modelText({ ...one, name: one.name === one.id ? undefined : one.name, input: one.inputModalities })
    const chosen = await askNext({
      title: `Available models${once.size > shown.length ? ` · first ${shown.length}` : ''}`, typed: true, many: true, hint: 'Filter…', more: true,
      options: shown.map(one => ({ id: one.id, label: one.id, detail: detail(one), on: has.has(one.id) })),
    }).catch(() => {})
    if (chosen === undefined) return ''
    const want = new Set(JSON.parse(chosen))
    const offered = new Set(shown.map(({ id }) => id))
    const added = shown.filter(({ id }) => want.has(id) && !has.has(id))
    const kept = draft.models.filter(({ id }) => !offered.has(id) || want.has(id))
    const removed = draft.models.length - kept.length
    draft.models = [...kept, ...added.map(({ id, name, contextWindow, maxTokens, inputModalities }) => ({
      id, name: name === id ? undefined : name, contextWindow, maxTokens, input: inputModalities?.filter(one => draft.inputs.includes(one)),
    }))]
    for (const model of draft.models) if (!model.input?.length) delete model.input
    return added.length + removed ? `${added.length} added · ${removed} removed · save to keep` : ''
  }

  // The form of one model, `at` its place in the draft or nothing for a new one.
  const editModel = async (draft, at) => {
    const old = draft.models[at] ?? {}
    let now = { id: old.id ?? '', name: old.name ?? '', contextWindow: `${old.contextWindow ?? ''}`, maxTokens: `${old.maxTokens ?? ''}`, input: old.input?.join(', ') ?? '', reasoning: levelsText(old.reasoningEfforts) }
    let notice = ''
    let focus = 'id'
    for (;;) {
      const field = (id, label, detail, mark) => ({ id, label, detail, mark, field: true, value: now[id] })
      const { act, fields } = JSON.parse(await askNext({
        title: at === undefined ? 'Add model' : `Edit model · ${old.id}`, form: true, at: focus, notice, more: true,
        options: [
          field('id', 'Model ID', 'Required'), field('name', 'Name', 'Optional'), field('contextWindow', 'Context', 'Inherit'), field('maxTokens', 'Max output', 'Inherit'),
          field('input', 'Input', `Inherit · ${draft.inputs.join(', ')}`), field('reasoning', 'Reasoning', 'Inherit · enter chooses levels', 'pick'),
          { id: 'save', label: 'Done' }, ...at === undefined ? [] : [{ id: 'remove', label: 'Remove model' }],
        ],
      }))
      now = fields
      notice = ''
      focus = act
      if (act === 'close') return ''
      if (act === 'remove') { draft.models.splice(at, 1); return 'Model removed · save to keep' }
      if (act === 'reasoning') {
        const value = (() => { try { return readLevels(now.reasoning, [], undefined) } catch { return undefined } })()
        const chosen = await askNext({
          title: 'Reasoning levels', many: true, more: true, options: [
            { id: '', label: 'Disabled', detail: 'the model does not reason', on: value === false }, ...draft.levels.map(id => ({ id, label: id, on: plain(value) && id in value })),
          ], text: 'Without a choice the model inherits what Harness knows of it.',
        }).then(JSON.parse, () => {})
        if (chosen) {
          const levels = chosen.filter(Boolean)
          now.reasoning = levels.length ? levelsText(Object.fromEntries(levels.map(id => [id, plain(value) && id in value ? value[id] : id]))) : chosen.length ? '-' : ''
        }
        continue
      }
      if (act !== 'save') { focus = act.split(' ').at(-1); continue }
      try {
        const tokens = (text, name) => {
          if (text.trim() === '') return undefined
          if (!/^[1-9]\d{0,14}$/.test(text.replace(/[_, ]/g, ''))) throw new Error(`${name} must be a whole number of tokens`)
          return Number(text.replace(/[_, ]/g, ''))
        }
        const id = now.id.trim()
        if ([id, now.name, now.input, now.reasoning].some(text => text.length > TEXT_MOST)) throw new Error(`Each field takes at most ${TEXT_MOST} characters`)
        if (!id) throw new Error('A model needs an ID')
        if (draft.models.some((one, i) => one.id === id && i !== at)) throw new Error(`${id} is already listed`)
        const input = now.input.split(/[,+]/).map(one => one.trim()).filter(Boolean)
        const strange = input.find(one => draft.inputs.length && !draft.inputs.includes(one))
        if (strange) throw new Error(`Unknown input type ${strange}; Harness offers ${draft.inputs.join(', ')}`)
        const model = {
          from: old.from, was: old.was, id, name: now.name.trim() || undefined, contextWindow: tokens(now.contextWindow, 'Context'), maxTokens: tokens(now.maxTokens, 'Max output'),
          input: input.length ? input : undefined, reasoningEfforts: readLevels(now.reasoning, draft.levels, old.reasoningEfforts),
        }
        if (at === undefined) draft.models.push(model)
        else draft.models[at] = model
        return at === undefined ? 'Model added · save to keep' : ''
      } catch (error) {
        notice = error.message
        focus = 'id'
      }
    }
  }

  // What a provider still offers; dshblood knows whether that includes the model in use.
  const tellLeft = provider => {
    const models = valueAt(customSection().value, ['providers', provider, 'models']) ?? []
    send('live/left', { provider, models: models.map(({ id }) => id) })
  }

  let editing = false
  const editCustom = async (sessionId, provider) => {
    if (editing) return
    editing = true
    walkedOff = false
    let draft
    let added = false
    // What to say once the form is closed.
    let after = () => {}
    let notice = ''
    let focus = provider === undefined ? 'provider' : 'displayName'
    try {
      draft = await loadDraft(provider)
      let saved = drafted(draft)
      for (;;) {
        const { create, ref, refState, key, headers, shared, inherited } = draft
        const field = (id, label, detail, more) => ({ id, label, detail, field: true, value: draft[id], ...more })
        const keys = { type: 'type a key', keep: `${ref} ${refState?.set ? '••••' : refState?.maybe ? '' : 'not set'}${refState?.source ? ` (${refState.source})` : ''}`, none: ref ? `none · stop naming ${ref}` : 'none' }
        const { act, fields } = JSON.parse(await askNext({
          title: create ? 'Add custom provider' : `Edit provider · ${provider}`, form: true, at: focus, notice, more: true,
          options: [
            create ? field('provider', 'Provider ID', 'lowercase-words, fixed once saved') : { id: 'fixed', label: 'Provider ID', detail: `${provider} · fixed${inherited ? ' · declared by an inherited configuration layer' : ''}` },
            field('displayName', 'Display name', 'optional'), field('baseURL', 'Base URL', 'https://gateway.example/v1'), { id: 'api', label: 'Protocol', detail: `‹ ${draft.api ?? 'none'} ›` },
            { id: 'key', label: 'API key', detail: `‹ ${keys[key]} ›` }, ...key === 'type' ? [field('typed', '', 'Harness needs one; a local server takes any placeholder', { secret: true })] : [],
            ...shared.length ? [{ id: 'shared', label: '', detail: `shared with ${shared.join(', ')}` }] : [], ...headers.length ? [{ id: 'headers', label: 'Headers', detail: `${headers.join(', ')} (kept)` }] : [],
            { id: 'models', label: 'Models', detail: `${draft.models.length} configured` },
            ...draft.models.map((model, i) => ({ id: `model ${i}`, label: '', detail: [model.id, modelText(model)].filter(Boolean).join('  ') })),
            { id: 'add', label: '+ Add model' }, ...typeof ctx.get('llm').discoverModels === 'function' ? [{ id: 'fetch', label: 'Fetch available models' }] : [], { id: 'save', label: 'Save provider' },
            ...ref && refState?.maybe ? [{ id: 'forget', label: 'Delete saved key…' }] : [], ...!create && !inherited ? [{ id: 'remove', label: 'Remove provider…' }] : [],
          ],
        }))
        Object.assign(draft, fields)
        for (const id of ['provider', 'displayName', 'baseURL']) draft[id] = draft[id].trim()
        notice = ''
        const [what, ...rest] = act.split(' ')
        focus = ['<', '>', 'drop'].includes(what) ? rest.join(' ') : act
        try {
          if (act === 'close') {
            focus = 'save'
            if (drafted(draft) === saved || await agrees('Discard changes', 'Discard the changes in this editor? Nothing was saved.', 'Keep editing', 'Discard changes')) return
          } else if (act === 'reload') {
            focus = 'displayName'
            if (drafted(draft) === saved || await agrees('Reload', 'Discard the changes in this editor and read what is saved?', 'Keep editing', 'Discard changes')) {
              draft = await loadDraft(provider, added)
              saved = drafted(draft)
              if (!draft.create) tellLeft(provider)
            }
          } else if (focus === 'api' && what !== 'drop') {
            const by = draft.protocols.indexOf(draft.api) + (what === '<' ? -1 : 1)
            draft.api = draft.protocols.at(by % draft.protocols.length)
          } else if (focus === 'key' && what !== 'drop') {
            const all = ['type', ...ref ? ['keep'] : [], 'none']
            draft.key = all.at((all.indexOf(key) + (what === '<' ? -1 : 1)) % all.length)
            draft.typed = ''
          } else if (what === 'drop' && rest[0] === 'model') {
            draft.models.splice(Number(rest[1]), 1)
            notice = 'Model removed · save to keep'
          } else if (what === 'model') notice = await editModel(draft, Number(rest[0]))
          else if (act === 'add') notice = await editModel(draft)
          else if (act === 'fetch') notice = await fetchModels(draft)
          else if (act === 'save') {
            const { said, done, retry } = await saveDraft(draft, sessionId)
            if (done) { after = () => { announce(done); tellLeft(draft.provider) }; return }
            notice = said
            if (retry) {
              // From here on it is there, and only the key is missing.
              const { provider: id, typed } = draft
              provider = id
              added = true
              // The model in use may be gone, whether or not the key follows.
              tellLeft(id)
              draft = await loadDraft(id, true)
              saved = drafted(draft)
              Object.assign(draft, { key: 'type', typed })
            }
          } else if (act === 'forget') {
            // Which key it is, and who else uses it, may change while this is read.
            const lost = () => {
              if (refOf(valueAt(customSection().value, ['providers', provider])) !== ref) throw new Error('Settings changed elsewhere · nothing was deleted · F5 reloads')
              return loses(ref, sharers(routes(), ref, provider))
            }
            if (await agreed('Delete saved key', 'Keep key', 'Delete key', lost)) {
              const { state, said } = await clearKey(ref)
              draft.refState = state
              notice = said
            }
          } else if (act === 'remove') {
            if (ctx.agents.get(sessionId)?.status === 'running') throw new Error('A turn is running · remove it when it finishes')
            if (await agrees('Remove provider', `Remove ${provider} from this profile? Its key is kept.`, 'Keep', 'Remove provider')) {
              await ctx.get('settings').mutate(draft.section.ns, [{ op: 'unset', path: ['providers', provider] }], draft.section.revision)
              invalidateModels()
              after = () => { announce(`${provider}: provider removed${ref ? ` · key ${ref} kept` : ''}`); tellLeft(provider) }
              return
            }
          }
        } catch (error) {
          notice = error?.code === 'SETTINGS_CONFLICT' ? 'Settings changed elsewhere · F5 reloads' : scrub(error, draft.typed.trim())
        }
      }
    } catch (error) {
      after = () => announce(walkedOff ? `Custom provider: ${notice || 'the editor was left · what was not saved is gone'}` : `Custom provider: ${scrub(error, draft?.typed?.trim())}`)
    } finally {
      editing = false
      send('live/ask', { id: asked, gone: true })
      after()
    }
  }

  // `/mcp`: Harness's MCP manager. The profile keeps servers and credential references; keys stay in Harness's store.
  const MCP_NS = 'mcp-manager'
  const MCP_NAME = /^[A-Za-z0-9_-]{1,32}$/u
  const MCP_ENV = /^[A-Za-z_][A-Za-z0-9_]*$/u
  const MCP_HEADER = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
  const MCP_HAS_REF = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/gu
  const MCP_TOKEN_ONLY = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u
  const MCP_BEARER_ONLY = /^Bearer \$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/u
  const MCP_MASK = '••••'
  const MCP_KEY_HINT = 'The server refused the header credential · check the key, then remove this server and add it again.'
  const MCP_OAUTH_HINT = 'Browser sign-in is not available from the sdk profile · use a header credential, or authorize it in another DSH client with the same home if that server supports it.'
  const mcpText = value => stripVTControlCharacters(String(value ?? '')).replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim()
  const mcpClip = (value, most = 1000) => {
    const chars = [...mcpText(value)]
    return chars.length > most ? `${chars.slice(0, most - 1).join('')}…` : chars.join('')
  }
  const mcpDelay = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
  const mcpClean = text => text.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '')
  const mcpTilde = text => text === '~' ? homedir() : text.startsWith('~/') ? join(homedir(), text.slice(2)) : text
  const mcpWords = input => {
    const out = []
    let word = '', any = false, quote = ''
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]
      if (quote === "'") {
        if (ch === "'") quote = ''
        else { word += ch; any = true }
        continue
      }
      if (quote === '"') {
        if (ch === '"') { quote = ''; continue }
        if (ch === '\\' && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) { i += 1; word += input[i]; any = true; continue }
        word += ch; any = true; continue
      }
      if (ch === "'" || ch === '"') { quote = ch; any = true; continue }
      if (ch === '\\' && i + 1 < input.length) { i += 1; word += input[i]; any = true; continue }
      if (/\s/u.test(ch)) { if (any) { out.push(word); word = ''; any = false } continue }
      word += ch; any = true
    }
    if (quote) throw new Error('Close the quote in /mcp add.')
    if (any) out.push(word)
    return out
  }
  const mcpParse = raw => {
    const words = mcpWords(raw)
    const split = words.indexOf('--')
    const front = split < 0 ? words : words.slice(0, split)
    const tail = split < 0 ? [] : words.slice(split + 1)
    const positionals = []
    const env = []
    const headers = []
    let transport, scope
    for (let i = 0; i < front.length; i += 1) {
      let word = front[i]
      if (!word.startsWith('-') || word === '-') { positionals.push(word); continue }
      let value
      const eq = /^--([a-z-]+)=(.*)$/su.exec(word)
      if (eq) { word = `--${eq[1]}`; value = eq[2] }
      const joined = /^(-[eHst])(.+)$/su.exec(word)
      if (joined) { word = joined[1]; value = joined[2] }
      const take = () => {
        if (value !== undefined) return value
        if (i + 1 >= front.length) throw new Error(`${word} needs a value.`)
        i += 1
        return front[i]
      }
      if (word === '--env' || word === '-e') {
        env.push(take())
        // Like `claude mcp add`, one option takes several.
        while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(front[i + 1] ?? '')) { i += 1; env.push(front[i]) }
      }
      else if (word === '--header' || word === '-H') headers.push(take())
      else if (word === '--transport' || word === '-t') transport = take().toLowerCase()
      else if (word === '--scope' || word === '-s') scope = take().toLowerCase()
      else if (word === '--client-secret' || word === '--callback-port' || word === '--oauth') {
        throw new Error('OAuth sign-in is not available from the sdk profile; pass a header credential with --header instead.')
      } else throw new Error(`Unknown option ${word.replace(/=.*$/su, '')} · put command arguments after --.`)
    }
    if (scope !== undefined && scope !== 'user') {
      throw new Error(`--scope ${scope} is not supported · dsh-blood writes the shared Harness profile, so use --scope user or omit it.`)
    }
    if (transport !== undefined) {
      if (transport === 'streamable-http' || transport === 'http') transport = 'http'
      else if (transport === 'stdio') transport = 'stdio'
      else if (transport === 'sse') throw new Error('Harness supports stdio and streamable HTTP; SSE is not available here.')
      else throw new Error(`Unknown transport "${transport}" · use stdio or http.`)
    }
    if (positionals.length === 0) throw new Error('Usage: /mcp add [--env KEY[=value]] [--header "Name[: value]"] <name> <command-or-url> [args...]')
    const name = positionals[0]
    if (!MCP_NAME.test(name)) throw new Error('Server names use letters, digits, "_" and "-", up to 32 characters.')
    let kind, command = '', args = [], url = ''
    if (split >= 0) {
      if (positionals.length !== 1) throw new Error('Put the server name before -- and the command after it.')
      if (tail.length === 0) throw new Error('Put the program after --.')
      kind = 'stdio'; command = tail[0]; args = tail.slice(1)
    } else {
      if (positionals.length < 2) throw new Error('Usage: /mcp add [--env KEY[=value]] [--header "Name[: value]"] <name> <command-or-url> [args...]')
      const target = positionals[1]
      if (/^https?:\/\//iu.test(target)) {
        if (positionals.length > 2) throw new Error('A URL server takes no arguments; use --header for headers.')
        kind = 'http'; url = target
      } else { kind = 'stdio'; command = target; args = positionals.slice(2) }
    }
    if (transport === 'http' && kind !== 'http') throw new Error('HTTP transport needs a URL.')
    if (transport === 'stdio' && kind !== 'stdio') throw new Error('stdio transport needs a command, not a URL.')
    if (kind === 'http') {
      let parsed
      try { parsed = new URL(url) } catch { throw new Error('The server URL is not valid.') }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('The server URL begins with http:// or https://.')
      if (parsed.username || parsed.password) throw new Error('Put credentials in --header instead of the URL so they stay out of the profile.')
    }
    if (kind === 'stdio' && command === '') throw new Error('A stdio server needs a program.')
    if (kind === 'stdio') {
      command = mcpTilde(command)
      args = args.map(mcpTilde)
    }
    const envMap = new Map()
    for (const item of env) {
      const at = item.indexOf('=')
      const key = at < 0 ? item : item.slice(0, at)
      let value = at < 0 ? '' : item.slice(at + 1)
      if (value === MCP_MASK) value = ''
      if (!MCP_ENV.test(key)) throw new Error(`Environment name "${key}" uses letters, digits and "_", starting with a letter or "_".`)
      envMap.set(key, value)
    }
    const headerMap = new Map()
    for (const item of headers) {
      const colon = item.indexOf(':'), equal = item.indexOf('=')
      const at = colon >= 0 ? colon : equal
      const key = (at < 0 ? item : item.slice(0, at)).trim()
      let value = at < 0 ? '' : item.slice(at + 1).trim()
      if (value === MCP_MASK) value = ''
      if (!MCP_HEADER.test(key)) throw new Error(`Header name "${key}" is not valid.`)
      headerMap.set(key.toLowerCase(), [key, value])
    }
    if (kind === 'http' && envMap.size > 0) throw new Error('Environment variables are only for stdio servers; use --header for an HTTP server.')
    if (kind === 'stdio' && headerMap.size > 0) throw new Error('Headers are only for HTTP servers; add a URL target or use --env for a stdio server.')
    return { name, kind, command, args, url, env: envMap, headers: headerMap }
  }
  const mcpRefsIn = value => {
    if (typeof value === 'string') return [...value.matchAll(MCP_HAS_REF)].map(one => one[1])
    if (Array.isArray(value)) return value.flatMap(mcpRefsIn)
    if (value !== null && typeof value === 'object') return Object.values(value).flatMap(mcpRefsIn)
    return []
  }
  const mcpSettings = () => {
    try {
      const section = ctx.get('settings')?.describe({ redactSecrets: true }).find(one => one.ns === MCP_NS)
      return section && {
        section, servers: section.value?.servers ?? {}, base: section.base?.servers ?? {}, user: section.user?.servers ?? {},
      }
    } catch { return undefined }
  }
  // Headers that say who is asking. Any other, such as `Accept`, is no key that could be refused.
  const MCP_KEY_HEADER = /authoriz|authentic|cookie|token|secret|credential|password|(?:^|[-_])(?:auth|key|apikey|session|signature)(?:$|[-_])/iu
  // What to say when a server wants authorization: whoever gave it a key needs another key, not a browser.
  const mcpSignIn = (entry, error, waits = false) => {
    if (!waits && (entry?.transport === 'stdio' || !/oauth|unauthori[sz]ed|\b40[13]\b/iu.test(error))) return
    return !waits && !entry?.oauth && Object.keys(entry?.headers ?? {}).some(header => MCP_KEY_HEADER.test(header))
      ? { state: 'waiting-credentials', status: 'key refused', hint: MCP_KEY_HINT }
      : { state: 'waiting-authorization', status: 'needs browser sign-in', hint: MCP_OAUTH_HINT }
  }
  const mcpDiagnostic = (status, entry) => {
    const error = status.state === 'closed'
      ? (status.result?.cleanupError ?? (status.result?.closeConfirmed === false ? 'connection closure was not confirmed' : ''))
      : status.state === 'failed' && status.reason === 'cleanup'
        ? (status.result?.cleanupError ?? (status.result?.closeConfirmed === false ? 'connection closure was not confirmed' : ''))
        : (status.lastError ?? '')
    const signIn = mcpSignIn(entry, error, status.state === 'waiting-authorization')
    if (status.state === 'connected') return { state: 'connected', status: 'connected', tools: status.toolCount }
    if (status.state === 'connecting') return { state: 'connecting', status: status.attempt === 0 ? 'connecting' : `connecting · attempt ${status.attempt + 1}` }
    if (status.state === 'reconnecting') {
      return {
        state: 'reconnecting', error, ...signIn,
        status: `${signIn ? `${signIn.status} · ` : ''}reconnecting ${status.attempt}/${status.maxAttempts}`,
      }
    }
    if (status.state === 'disabled') return { state: 'disabled', status: 'off' }
    if (status.state === 'waiting-credentials') return { state: 'waiting-credentials', status: 'waiting for credentials', error }
    if (status.state === 'waiting-authorization') return { error, ...signIn }
    if (status.state === 'failed') {
      const why = { 'gave-up': 'gave up reconnecting', 'reconnect-disabled': 'reconnect is off', 'unclosed-generation': 'previous connection did not close', load: 'could not load', cleanup: 'cleanup incomplete' }[status.reason] ?? status.reason ?? 'failed'
      return {
        state: 'failed', error, ...signIn,
        status: `${signIn ? `${signIn.status} · ` : ''}failed · ${why}`,
      }
    }
    if (status.state === 'closed') return { state: 'closed', status: 'closed', error }
    return { state: 'failed', status: String(status.state ?? 'unknown'), error }
  }
  const mcpRows = () => {
    const manager = ctx.get('mcpManager')
    if (!manager) return { rows: [], trouble: 'This Harness profile has no MCP manager.' }
    const found = mcpSettings()
    const rows = manager.list().map(view => {
      const entry = found?.servers[view.name]
      const inConfig = entry !== undefined
      const removed = !view.configured
      const canToggle = Boolean(found && inConfig && !removed)
      const canRemove = canToggle && !Object.hasOwn(found.base, view.name)
      let why = ''
      if (!found) why = 'Harness settings are unavailable; test or restart it here.'
      else if (removed) why = view.status.state === 'failed'
        ? 'Harness could not finish cleaning up this removed server; restart the Host.'
        : 'Harness is still cleaning up this removed server.'
      else if (!inConfig) why = 'Registered by a plugin; test or restart it here.'
      else if (!canRemove) why = 'Declared by an inherited configuration layer; switch it off instead.'
      let diag = mcpDiagnostic(view.status, entry)
      if (removed) diag = { ...diag, state: 'removed', status: view.status.state === 'failed' ? 'removed · cleanup failed' : 'removed · finishing cleanup' }
      return {
        name: view.name, ...diag, error: diag.error ? mcpClip(diag.error, 1000) : '', hint: diag.hint ?? '',
        canToggle, canRemove, why,
      }
    })
    return { rows, trouble: '' }
  }
  let mcpOpen = false
  let mcpTimer
  let mcpSeen = ''
  const tellMcp = ({ force = false, done = false, notice, bad = false } = {}) => {
    if (!mcpOpen) return
    clearTimeout(mcpTimer)
    mcpTimer = undefined
    let snapshot
    try { snapshot = mcpRows() } catch (error) { snapshot = { rows: [], trouble: mcpClip(short(error), 500) } }
    const text = JSON.stringify([snapshot.rows, snapshot.trouble])
    if (!force && notice === undefined && text === mcpSeen) return
    mcpSeen = text
    send('live/mcp', {
      rows: snapshot.rows, trouble: snapshot.trouble,
      ...(done ? { done: true } : {}),
      ...(notice === undefined ? {} : { notice }),
      ...(bad ? { bad: true } : {}),
    })
  }
  const mcpChanged = () => {
    if (!mcpOpen || mcpTimer !== undefined) return
    mcpTimer = setTimeout(() => { mcpTimer = undefined; try { tellMcp() } catch {} }, MCP_MS)
    mcpTimer.unref?.()
  }
  const mcpDone = (text, bad = false) => {
    if (mcpOpen) tellMcp({ force: true, done: true, notice: text, bad })
    else announce(text)
  }
  ctx.on('mcp-manager/status', () => mcpChanged())
  ctx.on('settings/document-updated', ns => { if (ns === undefined || ns === MCP_NS) mcpChanged() })
  const mcpToolWord = n => `${n} ${n === 1 ? 'tool' : 'tools'}`
  const mcpQuote = text => /^[A-Za-z0-9_@%+=:,./-]+$/u.test(text) ? text
    // A line break would let an argument pass for a line of the dialog.
    : /[\u0000-\u001f\u007f]/u.test(text) ? `$'${text.replace(/[\\']/gu, '\\$&').replace(/[\u0000-\u001f\u007f]/gu, one => `\\x${one.charCodeAt(0).toString(16).padStart(2, '0')}`)}'`
      : `'${text.replace(/'/gu, "'\\''")}'`
  const mcpCommandLine = (command, args) => [command, ...args].map(mcpQuote).join(' ')
  const mcpAllocate = async (base, taken) => {
    const credentials = ctx.get('credentials')
    for (let i = 1; i <= 99; i += 1) {
      const ref = i === 1 ? base : `${base}_${i}`
      if (taken.has(ref)) continue
      let info
      try { info = await credentials.describe(ref) } catch { throw new Error('Harness could not read its credential store.') }
      if (!info?.configured) return ref
    }
    throw new Error('Could not find a free credential name.')
  }
  const mcpCredentialPlan = async (spec, found) => {
    const passes = (kind, value) => {
      if (value === '') return false
      if (MCP_TOKEN_ONLY.test(value) || (kind === 'header' && MCP_BEARER_ONLY.test(value))) return true
      if (value.includes('${credential:')) {
        throw new Error(kind === 'header'
          ? 'A header template must be ${credential:REF} or "Bearer ${credential:REF}"; use --header Name without a value to store a literal header securely.'
          : 'An env template must be the whole value: ${credential:REF}; use --env NAME without a value to store it securely.')
      }
      return false
    }
    const needs = []
    for (const [key, value] of spec.env) if (!passes('env', value)) needs.push({ kind: 'env', key, value: value === '' ? undefined : value })
    for (const [lower, [header, value]] of spec.headers) if (!passes('header', value)) needs.push({ kind: 'header', key: lower, header, value: value === '' ? undefined : value })
    if (needs.length === 0) return { plan: [] }
    if (!ctx.get('credentials')) throw new Error('This Harness profile has no credential store; keys cannot be kept out of the profile.')
    const taken = new Set()
    for (const entry of Object.values(found.servers)) for (const ref of mcpRefsIn(entry)) taken.add(ref)
    const plan = []
    for (const need of needs) {
      const label = need.kind === 'env' ? `ENV_${mcpClean(need.key)}` : `HEADER_${mcpClean(need.header)}`
      const ref = await mcpAllocate(`MCP_${mcpClean(spec.name)}_${mcpClean(label)}`, taken)
      taken.add(ref)
      plan.push({ ...need, ref })
    }
    return { plan }
  }
  const mcpEntryOf = (spec, credentials) => {
    const env = {}
    for (const [key, value] of spec.env) {
      const need = credentials.plan.find(one => one.kind === 'env' && one.key === key)
      env[key] = need ? `\${credential:${need.ref}}` : value
    }
    const headers = {}
    for (const [lower, [header, value]] of spec.headers) {
      const need = credentials.plan.find(one => one.kind === 'header' && one.key === lower)
      headers[header] = need ? `\${credential:${need.ref}}` : value
    }
    return spec.kind === 'stdio'
      ? { transport: 'stdio', command: spec.command, ...(spec.args.length ? { args: spec.args } : {}), ...(Object.keys(env).length ? { env } : {}) }
      : { transport: 'streamable-http', url: spec.url, ...(Object.keys(headers).length ? { headers } : {}) }
  }
  const mcpWait = async name => {
    const end = Date.now() + MCP_WAIT
    for (;;) {
      let snapshot
      try { snapshot = mcpRows() } catch { snapshot = { rows: [] } }
      const row = snapshot.rows.find(one => one.name === name)
      if (row && !(row.state === 'connecting' && row.status === 'connecting')) return row
      if (Date.now() >= end) return row
      await mcpDelay(50)
    }
  }
  const mcpAddResult = (name, row) => {
    if (!row) return `${name}: Saved · still starting`
    if (row.state === 'connected') return `${name}: Connected · ${mcpToolWord(row.tools ?? 0)}`
    if (row.state === 'connecting') return `${name}: Saved · still connecting`
    const why = [row.status, row.error ? short(row.error) : '', row.hint].filter(Boolean).join(' · ')
    return `${name}: Saved · ${why}`
  }
  const mcpFind = name => {
    const manager = ctx.get('mcpManager')
    if (!manager) throw new Error('This Harness profile has no MCP manager.')
    if (typeof name !== 'string' || name === '') throw new Error('An MCP server name is required.')
    const snapshot = mcpRows()
    const row = snapshot.rows.find(one => one.name === name)
    if (!row) throw new Error(`Harness lists no MCP server ${name}.`)
    return { manager, row, settings: mcpSettings() }
  }
  const mcpWhy = error => error?.code === 'SETTINGS_CONFLICT' || String(error?.message ?? error).includes('changed since')
    ? 'settings changed elsewhere; try again'
    : mcpClip(short(error), 240)
  // Removes what was stored for a server that was not added. Returns the references that may still be there.
  const mcpTakeBack = async refs => {
    const left = []
    for (const ref of refs) {
      try { await ctx.get('credentials').unset(ref) } catch {}
      try { if ((await ctx.get('credentials').describe(ref)).configured) left.push(ref) } catch { left.push(ref) }
    }
    return left
  }
  const mcpAdd = async raw => {
    if (!raw || !raw.trim()) return announce('Usage: /mcp add [--env KEY[=value]] [--header "Name[: value]"] <name> <command-or-url> [args...]')
    let spec
    try { spec = mcpParse(raw) } catch (error) { return announce(mcpClip(short(error), 300)) }
    const manager = ctx.get('mcpManager')
    if (!manager) return announce('This Harness profile has no MCP manager.')
    const found = mcpSettings()
    if (!found) return announce('Harness settings are unavailable; MCP servers cannot be added here.')
    try {
      if (manager.list().some(one => one.name === spec.name) || Object.hasOwn(found.servers, spec.name)) {
        return announce(`An MCP server named ${spec.name} already exists.`)
      }
    } catch (error) { return announce(`Could not read MCP servers: ${mcpClip(short(error), 240)}`) }
    let credentials
    try { credentials = await mcpCredentialPlan(spec, found) } catch (error) { return announce(mcpClip(short(error), 300)) }
    const entry = mcpEntryOf(spec, credentials)
    const lines = spec.kind === 'stdio'
      ? [`Command: ${mcpCommandLine(spec.command, spec.args)}`, 'It runs as a local process with your permissions.']
      : [`URL: ${spec.url}`, 'Servers that need browser sign-in cannot be signed in from the sdk profile.']
    if (spec.kind === 'http') {
      try { if (new URL(spec.url).search) lines.push('Query parameters stay in the profile; pass secrets with --header instead.') } catch {}
    }
    for (const [key, value] of spec.env) {
      const one = credentials.plan.find(need => need.kind === 'env' && need.key === key)
      lines.push(one
        ? `Environment ${key}: stored as credential ${one.ref}${one.value === undefined ? ' · asked privately next' : ''}`
        : `Environment ${key}: ${value}`)
    }
    for (const [, [header, value]] of spec.headers) {
      const one = credentials.plan.find(need => need.kind === 'header' && need.header === header)
      lines.push(one
        ? `Header ${header}: stored as credential ${one.ref}${one.value === undefined ? ' · asked privately next' : ''}`
        : `Header ${header}: ${value}`)
    }
    const question = ask({
      title: `Add MCP server · ${spec.name}`, text: lines.join('\n'),
      options: [{ id: '', label: 'Cancel' }, { id: 'add', label: 'Add and connect' }], more: true, exact: true,
    })
    let answer
    try { answer = await question } catch {
      send('live/ask', { id: question.questionId, gone: true })
      return announce('MCP server not added.')
    }
    if (answer !== 'add') {
      send('live/ask', { id: question.questionId, gone: true })
      return announce('MCP server not added.')
    }
    const created = []
    let written = false
    try {
      for (const one of credentials.plan) {
        if (one.value !== undefined) continue
        const label = one.kind === 'env' ? `Environment ${one.key}` : `Header ${one.header}`
        let typed
        try {
          typed = await ask({
            title: `MCP credential · ${spec.name}`,
            text: `${label} for ${spec.name}, stored as ${one.ref}. It goes only to Harness's credential store.`,
            typed: true, secret: true,
          })
        } catch { throw new Error(`no value was given for ${one.kind === 'env' ? one.key : one.header}`) }
        const value = String(typed ?? '').trim()
        if (value === '') throw new Error(`no value was given for ${one.kind === 'env' ? one.key : one.header}`)
        one.value = value
      }
      const now = mcpSettings()
      if (!now) throw new Error('Harness settings are unavailable; the server was not added.')
      if (Object.hasOwn(now.servers, spec.name)) throw new Error(`An MCP server named ${spec.name} already exists.`)
      const store = ctx.get('credentials')
      for (const one of credentials.plan) {
        if (!store) throw new Error('This Harness profile has no credential store.')
        let info
        try { info = await store.describe(one.ref) } catch { throw new Error('Harness could not read its credential store.') }
        if (info?.configured) throw new Error(`Credential ${one.ref} changed meanwhile; try /mcp add again.`)
      }
      for (const one of credentials.plan) {
        created.push(one.ref)
        await store.set(one.ref, one.value)
      }
      await ctx.get('settings').mutate(MCP_NS, [{ op: 'set', path: ['servers', spec.name], value: entry }], now.section.revision)
      written = true
      announce(mcpAddResult(spec.name, await mcpWait(spec.name)))
    } catch (error) {
      const left = written ? [] : await mcpTakeBack(created)
      const why = error?.code === 'SETTINGS_CONFLICT' || String(error?.message ?? error).includes('changed since')
        ? 'Settings changed elsewhere meanwhile; try /mcp add again.'
        : scrub(error, ...credentials.plan.map(one => one.value))
      announce(`${spec.name}: ${written ? 'added, but' : 'not added'} · ${mcpClip(short(why), 240)}${left.length ? ` · could not take back ${left.join(', ')}, which may still be in Harness's credential store` : ''}`)
    } finally {
      send('live/ask', { id: question.questionId, gone: true })
    }
  }
  const mcpToggle = async name => {
    try {
      const { row, settings } = mcpFind(name)
      if (!row.canToggle) return mcpDone(`${name}: ${row.why || 'cannot be switched off here'}`, true)
      if (!settings) return mcpDone(`${name}: Harness settings are unavailable.`, true)
      const enabled = settings.servers[name]?.enabled === false
      await ctx.get('settings').mutate(MCP_NS, [{ op: 'set', path: ['servers', name, 'enabled'], value: enabled }], settings.section.revision)
      mcpDone(`${name}: ${enabled ? 'on' : 'off'}`, false)
    } catch (error) { mcpDone(`${name}: ${mcpWhy(error)}`, true) }
  }
  const mcpTest = async name => {
    try {
      const { manager, row, settings } = mcpFind(name)
      if (row.state === 'removed') return mcpDone(`${name}: ${row.why}`, true)
      const result = await manager.probe(name)
      const cleanup = !result.closeConfirmed ? ' · cleanup not confirmed' : result.cleanupError ? ` · cleanup: ${mcpClip(result.cleanupError, 200)}` : ''
      if (!result.ok) {
        const signIn = mcpSignIn(settings?.servers[name], result.message)
        return mcpDone(`${name}: test failed at ${result.stage} · ${mcpClip(result.message, 500)} · ${result.durationMs} ms${cleanup}${signIn ? ` · ${signIn.hint}` : ''}`, true)
      }
      const count = result.toolNames.length + (result.truncated ? '+' : '')
      const label = `${count} ${result.toolNames.length === 1 && !result.truncated ? 'tool' : 'tools'}`
      const names = result.toolNames.slice(0, 5).map(tool => mcpClip(tool, 100)).filter(Boolean).join(', ') + (result.toolNames.length > 5 || result.truncated ? '…' : '')
      const server = result.serverInfo ? ` · ${mcpClip(result.serverInfo.name, 120)} ${mcpClip(result.serverInfo.version, 60)}` : ''
      mcpDone(`${name}: Connected · ${label}${server}${names ? ` (${names})` : ''} · ${result.durationMs} ms${cleanup}`, false)
    } catch (error) { mcpDone(`${name}: test failed · ${mcpClip(short(error), 300)}`, true) }
  }
  const mcpRestart = async name => {
    try {
      const { manager, row } = mcpFind(name)
      if (row.state === 'removed') return mcpDone(`${name}: ${row.why}`, true)
      if (row.state === 'disabled') return mcpDone(`${name}: off · turn it on to connect`, false)
      await manager.restart(name)
      mcpDone(`${name}: restarting`, false)
    } catch (error) { mcpDone(`${name}: could not restart · ${mcpClip(short(error), 300)}`, true) }
  }
  const mcpRemove = async name => {
    let question
    try {
      const { row, settings } = mcpFind(name)
      if (!row.canRemove) return mcpDone(`${name}: ${row.why || 'cannot be removed here'}`, true)
      if (!settings) return mcpDone(`${name}: Harness settings are unavailable.`, true)
      const agreed = structuredClone(settings.servers[name])
      const refs = [...new Set(mcpRefsIn(agreed))]
      let keptCount = 0
      const store = ctx.get('credentials')
      if (store) {
        for (const ref of refs) if ((await store.describe(ref).catch(() => undefined))?.configured) keptCount += 1
        const grant = settings.servers[name]?.oauth?.credentialKey
        if (typeof grant === 'string' && grant !== '' && (await store.describeRecord(grant).catch(() => undefined))?.configured) keptCount += 1
      }
      const kept = keptCount
        ? ` · ${keptCount} stored credential${keptCount === 1 ? '' : 's'} kept in Harness's store`
        : ''
      question = ask({
        title: `Remove MCP server · ${name}`,
        text: `Remove ${name} from Harness's profile?${keptCount ? ` Its ${keptCount} stored credential${keptCount === 1 ? '' : 's'} will stay in Harness's store.` : ''}`,
        options: [{ id: '', label: 'Keep' }, { id: 'remove', label: 'Remove' }], more: true, exact: true,
      })
      let answer
      try { answer = await question } catch { return mcpDone(`${name}: kept`, false) }
      if (answer !== 'remove') {
        send('live/ask', { id: question.questionId, gone: true })
        return mcpDone(`${name}: kept`, false)
      }
      const now = mcpFind(name)
      if (!now.row.canRemove) return mcpDone(`${name}: ${now.row.why || 'cannot be removed here'}`, true)
      if (!now.settings) throw new Error('Harness settings are unavailable.')
      // Another client may have put a different server there meanwhile, which nobody agreed to remove.
      if (!isDeepStrictEqual(now.settings.servers[name], agreed)) return mcpDone(`${name}: changed elsewhere meanwhile, so it was kept · press x to look again`, true)
      await ctx.get('settings').mutate(MCP_NS, [{ op: 'unset', path: ['servers', name] }], now.settings.section.revision)
      mcpDone(`${name}: removed from the profile${kept}`, false)
    } catch (error) {
      mcpDone(`${name}: could not remove · ${mcpWhy(error)}`, true)
    } finally {
      if (question?.questionId !== undefined) send('live/ask', { id: question.questionId, gone: true })
    }
  }

  // Attachments. They are read and stored here, so what goes to dshblood and back is only a reference.
  const KINDS = [['image/png', /^\x89PNG\r\n\x1a\n/], ['image/jpeg', /^\xff\xd8\xff/], ['image/gif', /^GIF8[79]a/], ['image/webp', /^RIFF.{4}WEBP/s]]
  const IMAGE_BYTES = 50 * 2 ** 20
  const reads = new Map()       // what stops each request that is not answered yet
  const sized = n => n < 1024 ? `${n} B` : n < 2 ** 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 2 ** 20).toFixed(1)} MB`
  // Opened without waiting, since a pipe would never answer; what is checked is what was opened.
  const opened = async (path, use) => {
    const called = basename(path)
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(error => { throw new Error(`${called}: ${{ ENOENT: 'no such file', EACCES: 'permission denied' }[error.code] ?? error.code}`) })
    try {
      const about = await file.stat()
      if (!about.isFile()) throw new Error(`${called} is not a regular file`)
      return await use(file, about)
    } finally {
      await file.close()
    }
  }
  const storeImage = (path, name, signal) => opened(path, async (file, { size }) => {
    if (size > IMAGE_BYTES) throw new Error(`${name}: Harness accepts images up to 50.0 MB each`)
    const read = []
    // One byte more than there was tells whether it grew.
    for await (const part of file.createReadStream({ end: size, autoClose: false, signal })) read.push(part)
    const data = Buffer.concat(read)
    if (data.length !== size) throw new Error(`${name} changed while it was being attached`)
    const [mediaType] = KINDS.find(([, begins]) => begins.test(data.toString('latin1', 0, 12))) ?? []
    if (!mediaType) throw new Error(`${name} is not a PNG, JPEG, WebP or GIF image`)
    signal.throwIfAborted()
    const [attachment] = await ctx.get('attachments').saveImages([{ data: new Uint8Array(data), mediaType, name }])
    return { name, size: sized(data.length), block: JSON.stringify({ type: 'image', attachment }) }
  })
  const storeFile = (path, name, signal) => opened(path, async (file, { size, mtimeMs }) => {
    const attachment = await ctx.get('attachments').saveFileStream({ data: file.createReadStream({ autoClose: false }), name, signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) })
    if ((await file.stat()).mtimeMs !== mtimeMs) throw new Error('the file changed while it was being attached')
    return { name, size: sized(size), file: true, block: JSON.stringify({ type: 'file', attachment }) }
  })

  // What the system's own tools need of the environment. The keys of the providers are not for them.
  const plainEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|DISPLAY|XAUTHORITY|__CF\w*|(LC|XDG|WAYLAND|DBUS|PULSE|PIPEWIRE|ALSA)_\w+)$/.test(key)))
  const tool = (command, args, signal) => new Promise((resolve, reject) => execFile(command, args, { encoding: 'buffer', timeout: 10_000, maxBuffer: 2 ** 27, signal, env: { ...plainEnv(), LC_ALL: 'en_US.UTF-8' } }, (error, out) => error ? reject(error) : resolve(out)))
  // The image on the clipboard, or else its text.
  const clipboard = async (images, signal) => {
    const mac = process.platform === 'darwin'
    const wayland = Boolean(process.env.WAYLAND_DISPLAY)
    if (images) {
      const folder = await mkdtemp(join(tmpdir(), 'dshblood-'))
      const path = join(folder, 'clipboard.png')
      try {
        if (mac) await tool('osascript', ['on run argv', 'set picture to the clipboard as «class PNGf»', 'set out to open for access (POSIX file (item 1 of argv)) with write permission', 'write picture to out', 'close access out', 'end run'].flatMap(line => ['-e', line]).concat(path), signal)
        else await writeFile(path, await (wayland ? tool('wl-paste', ['--type', 'image/png'], signal) : tool('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], signal)))
        // These tools report "no image" as an error, an empty file or both.
        if ((await stat(path)).size > 0) return await storeImage(path, 'clipboard.png', signal).catch(error => { throw Object.assign(error, { said: true }) })
      } catch (error) {
        if (error.said || signal.aborted) throw error
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    }
    const text = await (mac ? tool('pbpaste', [], signal) : wayland ? tool('wl-paste', ['--no-newline'], signal) : tool('xclip', ['-selection', 'clipboard', '-o'], signal)).catch(error => {
      if (error.code === 'ENOENT') throw new Error(`${error.path} is not installed, which reads the clipboard`)
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('The clipboard has too much text')
      if (error.killed) throw new Error('The clipboard did not answer')
      return ''
    })
    if (text.length === 0) throw new Error(images ? 'The clipboard has no image or text' : 'The clipboard has no text')
    return { text: text.toString() }
  }

  // Dictation. macOS records through its own script host, so nothing has to be installed or built for it.
  // The sound goes to a file that only this user can read, and from there to Deepgram as it grows.
  const RATE = 16000
  const RECORD = `
    ObjC.import('AVFoundation'); ObjC.import('unistd')
    function run([path]) {
      const allowed = $.NSClassFromString('AVCaptureDevice').authorizationStatusForMediaType($('soun'))
      if (allowed == 1 || allowed == 2) throw new Error('Microphone access is off for this terminal, see System Settings')
      const recorder = $.AVAudioRecorder.alloc.initWithURLSettingsError($.NSURL.fileURLWithPath(path), $({ AVFormatIDKey: 1819304813, AVSampleRateKey: ${RATE},
        AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false }), null)
      if (recorder.isNil() || !recorder.record) throw new Error('No microphone input device')
      const there = name => $.NSFileManager.defaultManager.fileExistsAtPath(name)
      while (there(path) && !there(path + '.stop') && $.getppid() != 1) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.03))
      recorder.stop
    }`
  // Where the samples of a WAV file begin, once that is written.
  const samplesAt = head => {
    for (let at = 12; at + 8 <= head.length; at += 8 + head.readUInt32LE(at + 4)) if (head.toString('latin1', at, at + 4) === 'data') return at + 8
  }
  // Gives `hear` the sound as it comes, and returns what ends that.
  const recordSound = async (hear, failed) => {
    const mac = process.platform === 'darwin'
    const folder = await mkdtemp(join(ownFolder, 'voice-'))
    const path = join(folder, 'sound.wav')
    // The shell only sets the mode that the file gets, and becomes the recorder.
    const child = mac ? spawn('/bin/sh', ['-c', 'umask 077; exec osascript "$@"', 'sh', '-l', 'JavaScript', '-e', RECORD, path], { stdio: ['ignore', 'ignore', 'pipe'], env: plainEnv() })
      : spawn('arecord', ['-q', '-t', 'raw', '-f', 'S16_LE', '-r', String(RATE), '-c', '1'], { stdio: ['ignore', 'pipe', 'pipe'], env: plainEnv() })
    recorder = child
    let stopping = false
    let wrong = ''
    child.stderr.on('data', data => { wrong = (wrong + data).slice(-500) })
    const gone = new Promise(resolve => {
      child.on('error', () => { resolve(); if (!stopping) failed(`Could not start ${mac ? 'osascript' : 'arecord'} to record`) })
      child.on('close', () => { resolve(); if (!stopping) failed(/(?:Error: )+(.*?) \(-?\d+\)/.exec(wrong)?.[1] ?? 'Could not record from the microphone') })
    })
    let at = 0
    let reading = Promise.resolve()
    const grow = async () => {
      const file = await open(path).catch(() => {})
      if (!file) return
      try {
        const { size } = await file.stat()
        if (at === 0) at = samplesAt((await file.read(Buffer.alloc(8192), 0, 8192, 0)).buffer.subarray(0, Math.min(size, 8192))) ?? 0
        const whole = at === 0 ? 0 : size - at & ~1
        if (whole <= 0) return
        const { bytesRead, buffer } = await file.read(Buffer.alloc(whole), 0, whole, at)
        at += bytesRead & ~1
        hear(buffer.subarray(0, bytesRead & ~1))
      } finally {
        await file.close()
      }
    }
    const next = () => (reading = reading.then(grow).catch(() => {}))
    const watching = mac ? setInterval(next, 40) : undefined
    let half = Buffer.alloc(0)
    child.stdout?.on('data', data => {
      const all = Buffer.concat([half, data])
      half = all.subarray(all.length & ~1)
      if (all.length > 1) hear(all.subarray(0, all.length & ~1))
    })
    return async () => {
      stopping = true
      if (mac) await writeFile(`${path}.stop`, '').catch(() => {})
      else child.kill()
      const late = setTimeout(() => child.kill('SIGKILL'), 2000)
      await gone
      clearTimeout(late)
      clearInterval(watching)
      if (mac) await next()
      await rm(folder, { recursive: true, force: true })
    }
  }

  let speaking
  let recorder
  // The key goes to Deepgram, or to a stand-in on this computer.
  const voiceUrl = () => {
    const url = new URL(process.env.DSHBLOOD_VOICE_URL || 'wss://api.deepgram.com/v1/listen')
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) throw new Error('not private')
    return url
  }
  const listen = async run => {
    const say = more => send('live/voice', { run, ...more })
    if (speaking) return say({ bad: 'Previous recording is still winding down · try again shortly' })
    const key = process.env.DEEPGRAM_API_KEY
    if (!key) return say({ bad: 'DEEPGRAM_API_KEY is not set' })
    // The error of a header would show the key.
    if (!/^[\x21-\x7e]+$/.test(key)) return say({ bad: 'DEEPGRAM_API_KEY has characters that no key has' })
    let url
    try { url = voiceUrl() } catch { return say({ bad: 'DSHBLOOD_VOICE_URL must begin with wss://, or be on this computer' }) }
    const asked = { model: process.env.DSHRS_VOICE_MODEL || 'nova-3', encoding: 'linear16', sample_rate: RATE, channels: 1, interim_results: true, smart_format: true }
    for (const [name, value] of Object.entries(asked)) url.searchParams.set(name, value)
    let deepgram
    try { deepgram = new WebSocket(url, { headers: { Authorization: `Token ${key}` } }) } catch { return say({ bad: 'Deepgram connection failed · check DEEPGRAM_API_KEY' }) }
    const me = speaking = { run, talking: true }
    const early = []
    let ended = false
    let opened = false
    let energy = 0
    let samples = 0
    let told = 0
    let from
    let patience
    const end = async bad => {
      if (ended) return
      ended = true
      clearTimeout(patience)
      if (!me.dropped) say(bad ? { bad } : { done: true })
      try {
        deepgram.close()
        await (await recording)?.()
      } catch {} finally {
        if (speaking === me) speaking = undefined
      }
    }
    const finish = () => {
      deepgram.send('{"type":"Finalize"}')
      clearTimeout(patience)
      patience = setTimeout(end, 1200)
    }
    const hear = sound => {
      if (ended) return
      for (let i = 0; i < sound.length; i += 2) energy += (sound.readInt16LE(i) / 32768) ** 2
      samples += sound.length / 2
      if (me.talking && Date.now() - told >= 50) {
        say({ level: Math.min(100, Math.round(Math.sqrt(energy / samples) * 1600)) })
        told = Date.now()
        energy = samples = 0
      }
      if (opened) deepgram.send(sound)
      else early.push(sound)
    }
    patience = setTimeout(() => end('Deepgram connection timed out'), 15_000)
    deepgram.onopen = () => {
      clearTimeout(patience)
      opened = true
      for (const sound of early.splice(0)) deepgram.send(sound)
      if (me.quiet) finish()
    }
    deepgram.onmessage = ({ data }) => {
      let said
      try { said = JSON.parse(data) } catch { return }
      if (said?.type !== 'Results' || ended) return
      const text = flat(String(said.channel?.alternatives?.[0]?.transcript ?? ''))
      // The same words may be said twice, but not from the same moment on.
      const again = said.is_final && said.start !== undefined && said.start === from
      if (said.is_final) from = said.start
      if (text && !again) say(said.is_final ? { final: text } : { partial: text })
      if (me.quiet && said.from_finalize) end()
    }
    deepgram.onerror = () => end(opened ? 'Deepgram connection failed' : 'Deepgram connection failed · check DEEPGRAM_API_KEY')
    deepgram.onclose = () => end(me.quiet ? '' : 'Deepgram connection failed')
    const recording = recordSound(hear, end).catch(error => { end(String(error?.message ?? error)) })
    me.stop = async drop => {
      if (!me.talking && !drop) return
      me.talking = false
      if (drop) { me.dropped = true; return end() }
      await (await recording)?.()
      me.quiet = true
      if (opened && !ended) finish()
    }
  }

  // The artwork of Harness's own home page, as runs of dots for a terminal. The first frames and the
  // last show nothing. Packed as in dshrs: 0nnnnnnn skips up to 128 dots, 1nnnvvvv draws up to 8.
  const packWhale = async () => {
    const from = createRequire(realpathSync(process.argv[1]))
    const atlas = from.resolve.paths('x').map(folder => join(folder, '@deepseek-ai/dsh-client-ui-brand-official/src/client/assets/breach-atlas.webp')).find(existsSync)
    const { data, info } = await from('sharp')(await readFile(atlas)).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    if (info.width !== 2304 || info.height !== 1296 || info.channels !== 3) throw new Error('another size')
    const runs = []
    const ends = [0]
    for (let frame = 9; frame < 111; frame++) {
      let level = 0
      let n = 0
      const flush = () => { for (; n > 0; n -= level ? 8 : 128) runs.push(level ? 0x80 | Math.min(n, 8) - 1 << 4 | level : Math.min(n, 128) - 1) }
      for (let y = 0; y < 108; y++) {
        let i = ((Math.floor(frame / 12) * 108 + y) * 12 + frame % 12) * 192 * 3
        for (let x = 0; x < 192; x++, i += 3) {
          // Red is a dot's radius, green its opacity.
          const dot = Math.min(15, Math.floor((data[i] * data[i + 1] + 600) / 1200))
          if (dot !== level) { flush(); n = 0; level = dot }
          n++
        }
      }
      flush()
      ends.push(runs.length)
    }
    return Buffer.concat([Buffer.from(new Uint32Array(ends).buffer), Buffer.from(runs)]).toString('base64')
  }

  // Why the user cannot write to a subagent, or choose its model.
  const refuse = async (sessionId, child, signal) => {
    const found = (await ctx.get('subagents').listDescendants(sessionId, signal)).find(({ id }) => id === child)
    if (found?.mode === 'continuable') return
    throw new Error(found === undefined || found.kind === 'diagnostic' ? 'it does not belong to this session'
      : found.mode === 'external' ? 'it runs outside Harness' : 'it does one task and takes no messages')
  }

  // Past events in the shape live ones have, so the screen needs no second way to read them.
  const replay = (method, sessionId, events, kinds, first, id) => {
    const shown = events.filter(({ type, data }) => SHOWN.has(type) && (type !== 'user/message' || kinds.includes(data.source?.kind) || (data.source?.kind === 'schedule' && kinds.includes('user-shell'))))
    const rows = shown.slice(-ROWS)
    first?.(rows.length < shown.length, rows[0])
    for (const { type, data } of rows) {
      if (kinds.includes('user-shell')) for (const text of planned({ type, data })) send('live/note', { sessionId, text })
      const { stream, ...rest } = data
      send(method, { sessionId, id, event: { type, data: { ...rest, stream: type === 'assistant/message' ? thinking(stream) : undefined } } })
    }
    return rows.length < shown.length
  }

  // Pages of what is saved, for `/older`, `/turns` and `/sessions <text>`. A page names the ones it leads to in the
  // form that asks for them, so dshblood sends that back and nothing about a reader is kept here.
  const LEAF_EVENTS = 100
  const LEAF_TURNS = 100
  const LEAF_LINES = 5000       // of a diff
  const LEAF_TEXT = 10_000      // characters of one row
  const LEAF_ALL = 2 ** 20      // and of about all of them together
  const said = content => {
    const names = (content ?? []).filter(({ attachment }) => attachment).map(({ type, attachment }) => `${type === 'file' ? '▤' : '▣'} ${attachment.name ?? type}`)
    return [textOf(content), ...names].filter(Boolean).join('\n')
  }
  const flat = text => (text ?? '').replace(/\s+/g, ' ').trim()
  // Half of a pair of characters would not be text.
  const cut = (text, most, more = '…') => text.length <= most ? text : text.slice(0, most).replace(/[\ud800-\udbff]$/, '') + more
  const rowOf = ({ type, data }) => {
    const mark = (sign, text) => text && `${sign} ${text}`
    if (type === 'user/message') return data.source?.kind === 'user' ? mark('›', said(data.content)) : undefined
    if (type === 'assistant/message') return mark('●', textOf(data.message?.content))
    if (type === 'tool/call') return mark('◇', data.name)
    if (type === 'command/run') return `› /${data.name}${data.args ?? ''}`
    if (type === 'command/done') return mark('●', data.text)
  }
  const missing = file => `this needs an extra plugin; start with --patch examples/${file}.patch.yml`
  const optional = (name, file) => {
    const service = ctx.get(name)
    if (service === undefined) throw new Error(missing(file))
    return service
  }
  // Where the transcript on screen begins, if that is not the start of the session.
  const shownFrom = new Map()
  const leaves = {
    older: async ({ before, limit = LEAF_EVENTS, end, at }, id) => {
      const session = ctx.agents.get(id)?.session
      const last = session?.seq ?? 0
      // The end stays where it was first seen, so going back and forth shows the same pages.
      const stop = end ?? last
      const to = Math.min(at !== undefined ? at + 1 : before ?? shownFrom.get(id) ?? stop, stop)
      const from = Math.max(0, to - limit)
      const events = to > from ? [...await agentOf(id).session.readEvents(from, to)] : []
      const rows = events.map(event => ({ seq: event.seq, text: rowOf(event) })).filter(({ text }) => text)
      const hidden = at !== undefined && !rows.some(({ seq }) => seq === at)
      const ahead = Math.min(stop - to, LEAF_EVENTS)
      return {
        title: 'Saved transcript · /older', rows, atEnd: at !== undefined,
        empty: hidden ? 'The match itself is not shown on this page; these are the events around it.' : rows.length ? '' : 'Nothing to show on this page.',
        see: { page: 'older', before: to, limit, end: stop },
        older: from > 0 && { page: 'older', before: from, end: stop },
        newer: ahead > 0 && { page: 'older', before: to + ahead, limit: ahead, end: stop },
        latest: { page: 'older', before: Number.MAX_SAFE_INTEGER },
      }
    },
    turns: async ({ before = Infinity, prior = [] }, id) => {
      const { page, more } = await turnsOf(id, before ?? Infinity, LEAF_TURNS)
      const next = prior.at(-1)
      return {
        title: 'Turns · saved outline', list: true, empty: 'No turns are recorded.',
        rows: page.map(one => ({
          text: `Turn ${one.turn}`, mark: one.changes && `Δ ${one.changes.total}`,
          detail: cut(flat(one.prompt || one.response), 300) || 'No preview recorded', see: { page: 'turn', turn: one.turn },
        })),
        older: more && { page: 'turns', before: page[0].turn, prior: [...prior, before === Infinity ? null : before].slice(-128) },
        newer: next !== undefined && { page: 'turns', ...next !== null && { before: next }, prior: prior.slice(0, -1) },
      }
    },
    turn: async ({ turn }, id) => {
      const { page: [one] } = await turnsOf(id, turn + 1, 1)
      if (one?.turn !== turn) throw new Error('this turn is no longer recorded')
      const { changes } = one
      return {
        title: `Turn ${turn} · Harness previews`,
        rows: [
          { kind: 'head', text: 'Prompt preview' }, { text: `${one.prompt || 'No prompt preview recorded'}\n` },
          { kind: 'head', text: 'Response preview' }, { text: `${one.response || 'No response preview recorded'}\n` },
          { kind: 'head', text: changes ? `Changes: ${changes.total} ${changes.total === 1 ? 'file' : 'files'} · +${changes.added} -${changes.deleted}` : 'No changed-file summary recorded' },
        ],
        open: changes && { page: 'files', seq: one.changed },
      }
    },
    files: async ({ seq }, id) => {
      const { files = [], total = 0, added = 0, deleted = 0 } = optional('workspaceChanges', 'turn-review').summary(id, seq) ?? {}
      return {
        title: `Changed files · ${files.length}/${total} listed · +${added} -${deleted}`, list: true, empty: 'No changed files are available for this turn.',
        rows: files.map((file, index) => ({
          text: flat(file.display ?? file.path) || 'Unknown file', detail: Number.isInteger(file.added) ? `+${file.added} -${file.deleted}` : '',
          see: { page: 'diff', seq, index, name: flat(file.display ?? file.path) },
        })),
      }
    },
    diff: async ({ seq, index, name }, id) => {
      const diff = await optional('workspaceChanges', 'turn-review').diff(id, seq, index, AbortSignal.timeout(15_000))
      const lines = diff?.kind === 'binary' ? ['Binary file · no text diff'] : diff?.kind === 'oversized' ? ['Harness did not retain a text comparison for this file']
        : diff?.kind === 'text' ? [...diff.coarse ? ['Harness calculated a coarse comparison'] : [], ...diff.hunks.flatMap(one => [`@@ -${one.oldStart},${one.oldLines} +${one.newStart},${one.newLines} @@`, ...one.lines])] : []
      if (lines.length > LEAF_LINES) lines.splice(LEAF_LINES, Infinity, `… ${lines.length - LEAF_LINES} more lines are not shown`)
      return { title: `Diff · ${name}`, rows: lines.map(text => ({ kind: 'diff', text })), empty: 'Harness has no textual comparison for this file.' }
    },
    found: async ({ query, cursor, prior = [] }) => {
      const service = ctx.get('sessionQuery')
      const { items, nextCursor } = await service.searchSessions({ query, cursor: cursor ?? undefined, limit: 50, sessionFilters: [{ kind: 'parent', values: [null] }] }, { signal: AbortSignal.timeout(PATIENCE) })
        .catch(error => { throw error?.code === 'SESSION_QUERY_SEARCH_DISABLED' ? new Error(missing('session-search')) : error })
      const ids = [...new Set(items.map(({ header }) => header.id))]
      // Titles are nice to have.
      const read = ids.length ? await service.readTitleSnapshots(ids, AbortSignal.timeout(1500)).catch(() => []) : []
      const titles = new Map(read.map(one => [one.sessionId, one.value?.title?.title]))
      const back = prior.at(-1)
      return {
        title: `Session content matches · ${flat(query).slice(0, 40)}`, list: true, empty: 'No session has this text.',
        rows: items.map(({ header, live, bestMatch }) => ({
          text: flat(titles.get(header.id)) || header.id, mark: live ? 'open here' : '', detail: cut(flat(bestMatch.snippet), 300),
          see: { page: 'older', at: bestMatch.seq, session: header.id },
        })),
        older: nextCursor && { page: 'found', query, cursor: nextCursor, prior: [...prior, cursor ?? null].slice(-128) },
        newer: back !== undefined && { page: 'found', query, cursor: back, prior: prior.slice(0, -1) },
      }
    },
  }
  // The turns before `before`, oldest first, with what each changed.
  const turnsOf = async (id, before, limit) => {
    const session = ctx.agents.get(id)?.session
    if (session === undefined) return { page: [], more: false }
    const { asOfSeq, values: { turnOutline } = {} } = ctx.get('sessionProjections')?.getProjections(session, ['turnOutline']) ?? {}
    if (turnOutline === undefined) throw new Error(missing('turn-review'))
    const all = turnOutline.filter(({ turn }) => turn < before)
    const page = all.slice(-limit).map(one => ({ ...one }))
    const workspace = ctx.get('workspaceChanges')
    if (workspace && page.length) {
      // What a turn changed is announced after it, and a later announcement goes before an earlier one.
      const waiting = new Map(page.map(one => [one.turn, one]))
      const events = await session.readEvents(page[0].seq, Math.min(asOfSeq + 1, session.seq))
      for (const { type, data, seq } of events.toReversed()) {
        const one = type === 'workspace/changes' ? waiting.get(data.turn) : undefined
        if (!one) continue
        waiting.delete(one.turn)
        Object.assign(one, { changed: seq, changes: workspace.summary(id, seq) })
      }
    }
    return { page, more: all.length > page.length }
  }

  const handlers = {
    // Shows a subagent's conversation from its beginning, then as it goes on. Without a child, it ends.
    'live/watch': async ({ child, id }) => {
      watched = child
      watching = id
      if (child === '') return
      const agent = ctx.agents.get(child)
      let events, values, first
      if (agent) {
        const end = agent.session.seq
        first = agent.session.inheritedEventCount ?? 0
        const from = Math.max(first, end - EVENTS)
        events = end > from ? [...await agent.session.readEvents(from, end)] : []
        // What came meanwhile, until nothing did. From here on nothing waits, so the live events follow without a gap.
        for (let seq = end; seq < agent.session.seq;) {
          const to = agent.session.seq
          events.push(...await agent.session.readEvents(seq, to))
          seq = to
        }
      } else {
        let read
        try {
          read = await within(PATIENCE, signal => observing(child, signal, async (seen, selected) => {
            const end = seen.data.seq
            const from = Math.max(seen.inheritedEventCount ?? 0, end - EVENTS)
            return {
              values: selected(FACTS),
              first: seen.inheritedEventCount ?? 0,
              events: end > from ? [...await seen.data.readEvents(from, end)] : [],
            }
          }))
        } catch (error) {
          if (watching === id) throw error
          return
        }
        values = read.values
        first = read.first
        events = read.events
        // It was started again while its log was read.
        if (watching === id && ctx.agents.get(child)) return handlers['live/watch']({ child, id })
      }
      if (watching !== id) return
      replay('live/past', child, events, ['user', 'agent-message', 'subagent-settled'], cut => send('live/watching', { sessionId: child, id, copied: first > 0, more: cut || events.length >= EVENTS }), id)
      const route = agent ? agent.model.current() : values?.modelSelection?.next
      send('live/watched', { sessionId: child, id, running: agent?.status === 'running', ...route })
      for (const { type, block, text } of parts.get(child) ?? []) send(type, { sessionId: child, block, text })
      send('live/facts', { sessionId: child, quiet: true, facts: factsOf(agent, agent ? undefined : values) })
    },

    // The user's message to a subagent. One that has ended goes on with it.
    'live/tell': async ({ sessionId, child, id, text, steer }) => {
      const signal = AbortSignal.timeout(2 * PATIENCE)
      await refuse(sessionId, child, signal)
      try {
        const { messageId } = await ctx.get('subagents').prompt({
          requestId: randomUUID(), childSessionId: child, delivery: steer ? 'steer' : 'queue', content: [{ type: 'text', text }],
        }, signal)
        send('live/told', { sessionId: child, id, messageId })
      } catch (error) {
        throw error?.code === 'subagent/delivery-unavailable' ? new Error('as many subagents run as may at once') : error
      }
    },

    'live/halt': ({ sessionId, child }) => {
      const kid = kids.get(child)
      if (kid === undefined || kid.ended !== undefined) return
      ctx.get('subagents').interrupt(child, { kind: 'user' })
    },

    // `/work` is on screen, with the output of the job `show`. Without a session on screen, it ends.
    'live/work': async ({ sessionId, open, show }) => {
      if (show !== board.show) Object.assign(board, { show, from: 0, said: [], cut: false, told: false })
      if (open === (board.id === sessionId)) return tellBoard()
      Object.assign(board, { id: open ? sessionId : '', text: '', old: [] })
      look(open)
      if (!open) return
      tellBoard()
      await readPlans()
      const found = ctx.agents.get(sessionId) ? await ctx.get('subagents')?.listDescendants(sessionId, AbortSignal.timeout(PATIENCE)) ?? [] : []
      board.old = found.filter(({ kind }) => kind !== 'diagnostic')
      tellBoard()
    },

    // Stops a job or a subagent, or changes a schedule.
    'live/act': async ({ sessionId, key, act, revision }) => {
      const say = (text, bad) => { tellBoard(); send('live/acted', { sessionId, text, bad }) }
      try {
        if (act === 'stop') {
          const kid = kids.get(key)
          const why = kid && (rootOf(key) === sessionId ? fixed(kid, sessionId) : 'It belongs to another session.')
          if (why) return say(why, true)
          if (kid) handlers['live/halt']({ sessionId, child: key })
          else if (ctx.get('jobs')?.kill(key, sessionId, 'cancelled by the user') === 'already-finished') return say('That job has already finished.')
          return say('Stop requested.')
        }
        if (!['delete', 'pause', 'resume'].includes(act)) return say('That cannot be done.', true)
        const schedule = ctx.get('schedule')
        const plan = (await schedule.catalog()).find(({ id }) => String(id) === key)
        if (plan === undefined || plan.status === 'ended') return say('That schedule has already ended.', true)
        if (!owns(plan, sessionId)) return say('Open the session of that schedule to change it.', true)
        const reply = await schedule.edit({ id: plan.id, expectedUpdatedAt: revision, ...act === 'delete' ? { action: 'delete' } : { action: 'update', patch: { active: act === 'resume' } } })
        await readPlans()
        if (reply?.code === 'schedule_not_found') return say('That schedule has already ended.', true)
        if (reply?.code !== undefined) return say('The schedule changed meanwhile. Review it, then try again.', true)
        say({ pause: 'Schedule paused.', resume: 'Schedule resumed.', delete: 'Schedule deleted.' }[act])
      } catch (error) {
        say(`It did not work: ${String(error?.message ?? error)}`, true)
      }
    },

    // It runs on the model from its next step.
    'live/kid-model': async ({ sessionId, child, provider, model, reasoningEffort }) => {
      const signal = AbortSignal.timeout(2 * PATIENCE)
      await refuse(sessionId, child, signal)
      await ctx.get('subagents').selectModelByUser({ childSessionId: child, provider, model, ...reasoningEffort && { reasoningEffort } }, signal)
      send('live/kid-model', { sessionId: child, provider, model, reasoningEffort })
    },

    // The call Harness's own session controller makes; queued prompts survive it.
    // Harness parks what the turn never took until the next prompt wakes it, so it is returned instead.
    'live/stop': ({ sessionId, waiting }) => {
      const agent = agentOf(sessionId)
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      send('live/returned', { sessionId, why: 'stop', ids: waiting.filter(id => agent.inbox.remove(id)) })
    },

    // Prompts that still wait, to edit them or to drop them.
    'live/recall': ({ sessionId, waiting, why, cleared = 0 }) => {
      // Before the first prompt nothing can wait.
      const inbox = ctx.agents.get(sessionId)?.inbox
      if (!inbox) return send('live/returned', { sessionId, why, ids: [], others: cleared })
      const ids = waiting.filter(id => inbox.remove(id))
      // Cancelling is for all that waits, also what an earlier run left. A prompt with uploads
      // of another client's stays, as they would be orphaned.
      const left = why === 'cancel' ? inbox.nextTurn.filter(({ source }) => source?.kind === 'user' && source.rpcId === undefined) : []
      send('live/returned', { sessionId, why, ids, others: cleared + left.filter(({ id }) => inbox.remove(id)).length })
    },

    'live/review': async ({ sessionId, n, see }) => {
      try {
        const leaf = await leaves[see.page](see, sessionId)
        const written = page => page ? JSON.stringify(page) : ''
        let room = LEAF_ALL
        const fit = leaf.rows.findIndex(({ text, detail = '' }) => (room -= Buffer.byteLength(text.slice(0, LEAF_TEXT) + detail)) < 0)
        if (fit > 0) leaf.rows.splice(fit, Infinity, { ...leaf.rows[fit], text: `… ${leaf.rows.length - fit} more rows are too long to show` })
        send('live/review', {
          n, ...leaf, see: written(leaf.see), older: written(leaf.older), newer: written(leaf.newer), latest: written(leaf.latest), open: written(leaf.open),
          rows: leaf.rows.map(({ seq: _, ...row }) => ({ ...row, text: cut(row.text, LEAF_TEXT, '\n… the rest is not shown'), mark: row.mark || '', see: written(row.see) })),
        })
      } catch (error) {
        send('live/review', { n, bad: String(error?.message ?? error) })
      }
    },

    // Starts or ends a recording. With `drop` nobody waits for its text.
    'live/voice': ({ run, on, drop }) => on ? listen(run) : speaking?.run === run ? speaking.stop(drop) : undefined,

    // A Harness without the artwork has no whale.
    'live/whale': async ({ n }) => { send('live/whale', { n, frames: await packWhale().catch(() => '') }) },

    // Reads an image, a file or the clipboard for the next message. `n` names the request.
    'live/attach': async ({ n, how, path, cwd, images }) => {
      const stop = new AbortController()
      reads.set(n, stop)
      const { signal } = stop
      try {
        // Not every path is written as a shell would have it, but one that was dropped on the terminal is.
        const written = resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()))
        const real = await stat(written).then(() => written, () => written.replace(/\\(.)/g, '$1'))
        send('live/attached', { n, ...await (how === 'paste' ? clipboard(images, signal) : how === 'image' ? storeImage(real, basename(real), signal) : storeFile(real, basename(real), signal)) })
      } catch (error) {
        send('live/attached', { n, bad: String(error?.message ?? error) })
      } finally {
        reads.delete(n)
      }
    },

    // The user gave up what was asked for so far.
    'live/unattach': ({ upto }) => { for (const [n, stop] of reads) if (n <= upto) stop.abort() },

    // The transcript on screen begins anew, so `/older` begins at the end again.
    'live/cleared': ({ sessionId }) => { shownFrom.delete(sessionId) },

    // Joins the running turn at its next step. If the turn has just ended, it starts one.
    'live/steer': ({ sessionId, id, text }) => agentOf(sessionId).steer(Object.freeze({
      id, role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text })]),
      source: Object.freeze({ kind: 'user' }),
    })),

    // The SDK gives new sessions the model `initialize` names; one that is open has its own.
    'live/model': ({ sessionId, provider, model, reasoningEffort }) => {
      ctx.agents.get(sessionId)?.model.select({ provider, model, ...reasoningEffort && { reasoningEffort } })
    },

    'live/models': ({ of } = {}) => tellModels(typeof of === 'string' && of ? of : undefined),

    // `open` is a list of models that was opened, which needs all there are.
    'live/settings': async ({ open }) => {
      const ticket = ++settingsTicket
      const initial = await buildSettings(open)
      if (ticket !== settingsTicket) return
      send('live/settings', { rows: initial.rows })
      if (initial.models.length === 0) return
      await refreshSettings(ticket)
    },

    'live/set': async ({ id, value, revision }) => {
      let bad
      try {
        bad = await change(id, value, revision)
      } catch (error) {
        const why = String(error?.message ?? error)
        bad = error === STALE || error?.code === 'SETTINGS_CONFLICT' || why.endsWith('already exists') ? 'It changed elsewhere meanwhile. Review it, then try again.'
          : error === OUTRANKED || why.includes('overridden by a home patch') ? `Read-only: ${HELD}` : error instanceof Halfway ? why : 'Harness could not update this setting.'
      }
      const hasModels = await tellSettings(false, bad ?? '')
      if (bad !== undefined || !hasModels || (catalogFull && catalogList().length > 0)) return
      const ticket = ++settingsTicket
      await refreshSettings(ticket)
    },

    // The providers; with `id`, what can be done about that one; with `act` too, does it.
    'live/providers': async ({ sessionId, id, act }) => {
      if (id === '+') return editCustom(sessionId)
      const rows = await providerRows()
      if (!id) return send('live/providers', { items: [...takesCustom() ? [{ value: '/providers + add', label: '+ Add custom provider', detail: 'a gateway or local server Harness should route to' }] : [], ...rows.map(providerChoice)] })
      const row = pick(rows, id)
      // Without an answer the list on screen would wait for one.
      const refused = text => { send('live/providers', { id, gone: true }); announce(text) }
      if (!row) return refused(`Harness lists no provider ${id}.`)
      const actions = providerActions(row)
      if (!act) return send('live/providers', { id, items: actions })
      const offered = actions.some(({ value }) => value === `/providers ${id} ${act}`)
      const [what] = act.split(' ')
      const key = what === 'setkey' || what === 'clearkey'
      // A shared key changes only for those who were named, also when the command was typed.
      if (key && !offered && actions.some(({ value }) => value.split(' ')[2] === what)) {
        return refused(`${id}: nothing was changed, as ${row.to} is ${row.others.length ? `also the key of ${row.others.join(', ')}` : 'not shared any more'} · look again with /providers ${id}`)
      }
      if (!offered) return refused(`${id}: ${act === 'models' ? 'it is not active, so it has no models to choose' : `there is no "${act}" to do now`} · /providers ${id}`)
      await runAction(row, key ? what : act, sessionId)
    },

    // `/mcp` is on screen, or `/mcp add` asks to add one. Harness keeps the servers in its own profile.
    'live/mcp': async ({ open, add, act, name }) => {
      if (open !== undefined) {
        mcpOpen = Boolean(open)
        clearTimeout(mcpTimer)
        mcpTimer = undefined
        mcpSeen = ''
        if (mcpOpen) tellMcp({ force: true })
        return
      }
      if (typeof add === 'string') return mcpAdd(add)
      if (['toggle', 'test', 'restart', 'remove'].includes(act) && (typeof name !== 'string' || name === '')) {
        throw new Error('An MCP server name is required.')
      }
      if (act === 'toggle') return mcpToggle(name)
      if (act === 'test') return mcpTest(name)
      if (act === 'restart') return mcpRestart(name)
      if (act === 'remove') return mcpRemove(name)
      throw new Error(`Unknown MCP action "${String(act ?? '')}".`)
    },

    // `left`: the user did not wait for the question that follows the answer.
    'live/answer': ({ id, value, left }) => {
      if (left) {
        walkedOff = true
        for (const [other, one] of [...answers]) if (other > id) one.no()
        return
      }
      const one = answers.get(id)
      value === undefined ? one?.no() : one?.yes(value)
    },

    'live/efforts': async ({ provider, model }) => {
      const { reasoning, context } = await ctx.get('llm').resolveModelInfo(provider, model)
      send('live/efforts', { provider, model, window: context?.contextWindow, usual: reasoning?.defaultEffort, efforts: reasoning?.efforts ?? [] })
    },

    // The model a session was last used with, read from its log without opening it.
    'live/route': async ({ wanted }) => {
      const ticket = ++routed
      const agent = ctx.agents.get(wanted)
      let route = agent?.model.current()
      let cwd = agent?.session.header.cwd
      if (route === undefined) {
        try {
          const read = await within(PATIENCE, signal => observing(wanted, signal, (seen, values) => ({
            route: values(['modelSelection']).modelSelection?.next,
            cwd: seen.header?.cwd,
          })))
          route = read.route
          cwd = read.cwd
        } catch (error) {
          if (ticket === routed) throw error
          return
        }
      }
      if (ticket === routed) send('live/route', { route: route ?? undefined, cwd })
    },

    // The user's own command: outside the agent's sandbox and permissions, and no turn.
    'live/shell': async ({ sessionId, id, command }) => {
      const agent = agentOf(sessionId)
      const stop = new AbortController()
      const { signal } = stop
      shells.set(id, stop)
      let timer
      const end = result => send('live/shell-end', { sessionId, id, ...result })
      try {
        const shell = ctx.get('agentPresets')?.serviceFor(agent, 'shell') ?? ctx.get('shell')
        const workdir = await ctx.get('workingDirectory').ensure(agent, signal)
        const started = performance.now()
        const running = await shell.execute(shell.resolve({
          command: `exec 2>&1\n${command}`,    // one stream keeps the order
          workdir, onExpiry: 'none', signal,
          dshEnv: ctx.get('shellEnv')?.collect({ agent, signal }),
          sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: workdir, sessionId: agent.session.id },
        }))
        let offset = 0
        let tail = ''
        timer = setInterval(() => {
          const read = running.observed.stdout.readFrom(offset)
          offset = read.nextOffset
          if (read.text === '') return
          // It never begins inside a character.
          const all = Buffer.from(tail + read.text)
          let from = Math.max(0, all.length - SHELL_BYTES)
          while ((all[from] & 0xc0) === 0x80) from += 1
          tail = all.subarray(from).toString()
          send('live/shell-output', { sessionId, id, text: tail })
        }, SHELL_MS)
        const { stdout, exitCode, signal: killed, aborted } = await running.result()
        clearInterval(timer)
        const result = {
          output: stdout.text, exitCode, signal: killed, stopped: aborted, truncated: stdout.truncated,
          durationMs: Math.round(performance.now() - started),
          ...stdout.spillPath === undefined ? {} : { spillPath: stdout.spillPath },
        }
        const idle = agent.status !== 'running'
        const recorded = record(agent, shellMessage(command, result))
        end(idle && !await recorded ? { ...result, unrecorded: true } : result)
        if (!idle && !await recorded) send('live/note', { sessionId, text: `Not saved to the conversation, so the model will not see it: !${command}` })
      } catch (error) {
        if (!signal.aborted) throw error
        end({ output: '', stopped: true })
      } finally {
        clearInterval(timer)
        shells.delete(id)
      }
    },
    // Runs the command of a plugin's. The SDK would send it to the model as a prompt.
    'live/command': async ({ sessionId, id, command }) => {
      const agent = agentOf(sessionId)
      const service = ctx.get('commands')
      const name = command.slice(1).split(/\s/, 1)[0]
      if (service.find(agent, name) !== service.find(undefined, name)) return send('live/command-end', { sessionId, id, bad: `/${name} is a different command in this session` })
      const stop = new AbortController()
      shells.set(id, stop)
      let bad
      const before = commandsDone
      try {
        if (await service.execute(agent, command, [], stop.signal) === undefined) bad = `No Harness plugin offers /${name} any more`
      } catch (error) {
        // Harness usually has recorded that it failed, and why.
        if (commandsDone === before) bad = short(error)
      } finally {
        shells.delete(id)
      }
      send('live/command-end', { sessionId, id, bad })
    },
    'live/unshell': ({ id }) => shells.get(id)?.abort(),

    // Compacting is not a turn, so it is stopped by itself.
    'live/uncompact': ({ sessionId }) => {
      const agent = agentOf(sessionId)
      if (agent.status !== 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
    },

    'live/permissions': ({ sessionId }) => {
      const presets = ctx.get('permissionPresets')
      const { options, defaultPreset } = presets.catalog()
      const agent = ctx.agents.get(sessionId)
      send('live/permissions', {
        sessionId,
        current: agent ? presets.current(agent.session) : defaultPreset,
        options: options.map(one => ({ ...one, sandbox: presets.resolve(one.value).sandbox })),
      })
    },

    'live/commands': ({ sessionId }) => {
      tell(sessionId, true)
      if (crews.has(sessionId)) tellCrew(sessionId, true)
      main = sessionId
      tellCounts(sessionId, true)
      readPlans().catch(() => {})
      tellCommands(true)
      readAhead()
    },

    // What `/name` can run besides commands. Before the first prompt there is no agent to ask for.
    'live/skills': async ({ sessionId, cwd }) => {
      const signal = AbortSignal.timeout(PATIENCE)
      const agent = ctx.agents.get(sessionId)
      const catalog = ctx.get('sessionSkillCatalog')
      const found = agent && catalog ? (await catalog.list({ sessionId }, signal)).skills
        : agent ? await (ctx.get('agentPresets')?.serviceFor(agent, 'skills') ?? ctx.get('skills')).list({ cwd: await ctx.get('workingDirectory').ensure(agent, signal), scope: agent, signal })
          : await ctx.get('skills').list({ cwd, signal })
      send('live/skills', {
        sessionId, cwd,
        skills: found.filter(one => one.invocation?.userInvocable !== false)
          .map(({ name, description }) => ({ name, about: (description ?? '').split('\n')[0] })),
      })
    },

    // The newest session of a folder.
    'live/latest': async ({ sessionId, cwd }) => {
      const [latest] = (await roots()).filter(one => one.cwd === cwd && one.id !== sessionId)
      send('live/latest', { id: latest?.id })
    },

    // The roots, or with `under` the subagents that began below that one. `select` and `name` go back as they came.
    'live/sessions': async ({ under, select, name }) => {
      const now = Date.now()
      const every = await everySession()
      const byId = new Map(every.map(one => [String(one.id), one]))
      const top = one => {
        for (const seen = new Set(); one?.origin === 'subagent' && !seen.has(one.id); one = byId.get(String(one.parentSession))) seen.add(one.id)
        return one?.origin === 'subagent' ? undefined : one?.id
      }
      const delegated = every.filter(one => one.origin === 'subagent' && top(one) !== undefined)
      const all = under ? delegated.filter(one => String(top(one)) === under) : every.filter(one => one.origin !== 'subagent')
      send('live/sessions', {
        under, select, name, kids: delegated.length, total: all.length,
        sessions: all.map(one => ({ id: one.id, cwd: one.cwd, title: titles.get(String(one.id))?.title, age: Math.max(0, Math.floor((now - at(one)) / 1000)) })),
      })
    },

    // The titles of the sessions on screen. One that cannot be read stays as it was until the list is opened again.
    // Those read by PART_MS are shown then, and each slow one when it comes. dshblood asks for the next after the
    // answer without `more`; work for a batch it left behind stays bounded and is dropped when superseded.
    'live/titles': ({ id, ids }) => titleRequest(id, ids),

    'live/history': async ({ sessionId }) => {
      const agent = agentOf(sessionId)
      const end = agent.session.seq
      const from = Math.max(0, end - EVENTS)
      const events = end === 0 ? [] : (await agent.session.readEvents(from, end))
      const more = replay('session.event', sessionId, events, ['user', 'user-shell', 'subagent-settled'], (cut, first) => {
        if (cut || from > 0) shownFrom.set(sessionId, first?.seq ?? from)
        else shownFrom.delete(sessionId)
      })
      // What the user's last commands wrote waits here for the next prompt.
      for (const data of agent.inbox.nextStep) {
        if (data.source?.kind === 'user-shell') send('session.event', { sessionId, event: { type: 'user/message', data } })
      }
      // Opening a session is using it, though it leaves nothing in the log.
      used.set(sessionId, Date.now())
      send('live/history', { sessionId, cwd: agent.session.header.cwd, running: agent.status === 'running', more: from > 0 || more })
    },
  }

  // What each subagent's model has written of a message that is not finished, block by block.
  const parts = new Map()
  const WRITES = { 'text-delta': 'live/text', 'reasoning-delta': 'live/thought' }
  const follow = (kid, frame, { type: chunk, text, index: block }) => {
    if (frame.type !== 'chunk') { parts.delete(kid.id); return 'Waiting' }
    const type = WRITES[chunk]
    if (!type || !text) return kid.phase
    const all = parts.get(kid.id) ?? []
    parts.set(kid.id, all)
    let part = all.find(one => one.type === type && one.block === block)
    if (!part) all.push(part = { type, block, text: '' })
    part.text = (part.text + text).slice(-PART)
    return type === 'live/text' ? 'Responding' : 'Thinking'
  }

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const sessionId = String(agent.session.id)
    const { type, text, index, name, argumentsDelta } = frame.chunk ?? {}
    const kid = kids.get(sessionId)
    if (kid) {
      const phase = follow(kid, frame, frame.chunk ?? {})
      if (phase !== kid.phase) { kid.phase = phase; changed(sessionId) }
      if (sessionId !== watched) return
    }
    if (WRITES[type]) { if (text) send(WRITES[type], { sessionId, block: index, text }) }
    else if (type === 'tool-call-delta') {
      let call = writing.get(sessionId)
      if (call?.index !== index || call.attempt !== frame.attemptId) {
        writing.set(sessionId, call = { index, attempt: frame.attemptId, name: '', bytes: 0, at: 0 })
      }
      call.name = name || call.name
      call.bytes += Buffer.byteLength(argumentsDelta ?? '')
      const now = performance.now()
      if (now - call.at < TOOL_MS) return
      call.at = now
      send('live/tool', { sessionId, name: call.name, bytes: call.bytes })
    } else if (frame.type === 'end') writing.delete(sessionId)
  })

  const decoder = new StringDecoder('utf8')
  let rest = ''
  socket.on('data', chunk => {
    const lines = (rest + decoder.write(chunk)).split('\n')
    rest = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('{"jsonrpc":"2.0","method":"live/')) continue
      const { method, params } = JSON.parse(line)
      try {
        // Not awaited here: a slow list must not hold up a stop.
        Promise.resolve(handlers[method](params)).catch(error => failed(method, params, error))
      } catch (error) {
        failed(method, params, error)
      }
    }
  })
  const failed = (about, { id, child }, error) => send('live/error', { about, id, child, message: String(error?.message ?? error) })

  // Harness ends when stdin does, but only if something reads it.
  process.stdin.resume()
  // An open socket would keep the process alive after Harness has shut down.
  // dshblood removes this folder too, but not if it crashed or its window was closed.
  ctx.effect(() => () => {
    for (const stop of shells.values()) stop.abort()
    signing?.abort()
    clearTimeout(mcpTimer)
    // The recorder ends when its file is gone, below.
    speaking?.stop?.(true)
    // That waits; this does not.
    recorder?.kill()
    for (const stop of reads.values()) stop.abort()
    clearInterval(looking)
    socket.destroySoon()
    rmSync(ownFolder, { recursive: true, force: true })
  }, 'dsh-blood-link.socket')
  send('live/ready', { ...ctx.get('agentDefaultModel')?.currentSelection(), harness: versionOf() })
}
