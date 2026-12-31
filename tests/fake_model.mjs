// A local OpenAI-style model for live tests: replies word by word, or calls bash when asked to USE_TOOL
// (with ASK: the question tool instead). A reply starts with the name of the model that was asked, if it is not `big`.
// Usage: node fake_model.mjs [MS_BETWEEN_WORDS] [WORDS]; prints its port.
import http from 'node:http'
const pace = Number(process.argv[2] ?? 10), n = Number(process.argv[3] ?? 200)
http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', async () => {
    if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'big', object: 'model' }] })) }
    // Anthropic-style, which keeps the blocks of a message apart: it thinks, writes, thinks again and replies.
    if (req.url.includes('/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const say = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`)
      say('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'big', content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 1 } } })
      for (const [index, [kind, text, ms]] of [['thinking', 'Is it the lexer?', 400], ['text', 'Not the lexer.', 50], ['thinking', 'Then the parser. ', 700], ['text', 'It is the parser.', 50]].entries()) {
        say('content_block_start', { index, content_block: kind === 'text' ? { type: kind, text: '' } : { type: kind, thinking: '', signature: '' } })
        for (const word of text.split(/(?<= )/)) { say('content_block_delta', { index, delta: { type: `${kind}_delta`, [kind]: word } }); await new Promise(r => setTimeout(r, ms)) }
        if (kind === 'thinking') say('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2ln' } })
        say('content_block_stop', { index })
      }
      say('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })
      say('message_stop', {})
      return res.end()
    }
    const { messages, model, reasoning_effort: effort } = JSON.parse(b)
    const asked = messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m).includes('USE_TOOL'))
    const last = JSON.stringify(messages[asked] ?? '')
    const tool = asked >= 0 && !messages.slice(asked).some(m => m.role === 'tool')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const ev = (delta, finish = null, usage) => res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'big', choices: [{ index: 0, delta, finish_reason: finish }], ...usage && { usage } }) + '\n\n')
    // THINK: it reasons for a second and a half first, also between a tool's result and the reply.
    if (b.includes('THINK')) for (const word of 'First I look at the parser.\nThen come the callers of it, one by one'.split(/(?<= )/)) { ev({ reasoning_content: word }); await new Promise(r => setTimeout(r, 100)) }
    // SPAWN: it starts two subagents. ROLE: it is one of them, and writes slowly.
    const spawn = messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m).includes('SPAWN'))
    const plan = messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m).includes('PLAN'))
    const role = spawn < 0 && plan < 0 && /ROLE:(\w+)/.exec(b)?.[1]
    if (role) {
      const again = JSON.stringify(messages.findLast(m => m.role === 'user')).includes('MORE')
      if (role === 'scout' && !messages.some(m => m.role === 'tool')) { ev({ reasoning_content: 'The callers may be in the parser.' }); ev({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ description: 'Search callers', command: 'sleep 1; echo found-here' }) } }] }); ev({}, 'tool_calls') }
      else { for (let i = 0; i < (again ? 3 : role === 'scout' ? 40 : 15) && !res.destroyed; i++) { ev({ content: `${again ? 'more' : role}-${i} ` }); await new Promise(r => setTimeout(r, 100)) } ev({}, 'stop', { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930 }) }
    }
    else if (spawn >= 0 && !messages.slice(spawn).some(m => m.role === 'tool')) {
      for (const [index, who] of ['scout', 'critic'].entries()) ev({ tool_calls: [{ index, id: `spawn_${index}`, type: 'function', function: { name: 'subagent', arguments: JSON.stringify({ description: who, prompt: `ROLE:${who} Look at the plan.` }) } }] })
      ev({}, 'tool_calls')
    }
    // PLAN: a background job, a schedule and a background workflow.
    else if (plan >= 0 && !messages.slice(plan).some(m => m.role === 'tool')) {
      const start = new Date(Date.now() + 3600e3).toISOString().replace(/[-:]|\.\d+/g, '')
      const calls = [
        ['bash', { description: 'Watch the build', command: 'echo started; printf "\\033[31moops\\033[0m\\n" >&2; sleep 60', run_in_background: true }],
        ['schedule_create', { title: 'Watch both PRs', prompt: 'Check the two pull requests.', target: 'this_session', rrule: `DTSTART:${start}\nRRULE:FREQ=MINUTELY;INTERVAL=5;COUNT=24` }],
        ['workflow', { script: "phase('Look'); await agent('ROLE:scout Look.', { label: 'looker' }); return 'ok'", meta: { name: 'audit', description: 'Audits it' }, run_in_background: true }],
      ]
      for (const [index, [name, args]] of calls.entries()) ev({ tool_calls: [{ index, id: `plan_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
      ev({}, 'tool_calls')
    }
    else if (tool && last.includes('ASK')) { ev({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ask_user_question', arguments: JSON.stringify({ questions: [
      { id: 'db', header: 'Storage', question: 'Which database should it use?', options: [{ label: 'SQLite (Recommended)', description: 'One file, no server.' }, { label: 'Postgres' }] },
      { id: 'os', question: 'Which systems?', multi_select: true, options: [{ label: 'macOS' }, { label: 'Linux' }, { label: 'Windows' }] },
      { id: 'name', question: 'What is it called?' }] }) } }] }); ev({}, 'tool_calls') }
    else if (tool) { ev({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ description: 'List files', command: 'echo hi > made.txt; ls', ...last.includes('ESCALATE') && { sandbox_permissions: 'danger-full-access', justification: 'needs it' } }) } }] }); ev({}, 'tool_calls', { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 }) }
    // TELL: it says what the user's own command wrote.
    else { if (b.includes('TELL')) ev({ content: `<<heard ${/user-shell-output>[^]*alpha[^]*beta/.test(b) ? 'alpha beta' : 'nothing'}>> ` }); if (model !== 'big') ev({ content: `<${model} ${effort ?? '-'}> ` }); const answer = messages.at(-1); if (answer.role === 'tool' && JSON.stringify(answer).includes('db')) ev({ content: `<<${JSON.stringify(answer.content)}>> ` }); for (let i = 0; i < n && !res.destroyed; i++) { ev({ content: `@${(performance.timeOrigin + performance.now()).toFixed(3)} word ` }); await new Promise(r => setTimeout(r, pace)) } ev({}, 'stop', { prompt_tokens: 1200, completion_tokens: n, total_tokens: 1200 + n }) }
    res.end('data: [DONE]\n\n')
  })
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })
