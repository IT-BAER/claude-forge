import { expect, mock, test } from 'claude-code/testing'
import { commandSuggestions, headOf } from '../hooks/register.mjs'

const textOf = (n: any): string => (typeof n === 'string' ? n : (n?.children || []).map(textOf).join(''))
// A hover help Box: the key row, then one row per line
const linesOf = (box: any): string[] => (box?.children || []).map(textOf)
const styleOf = (n: any) => n && { ...n, ...n.props }

const BASE = 'D:/home/t/.claude/mods-data/session-band'
const LIVE = `${BASE}/live/sess-1.json`
const CMD = `${BASE}/commands/sess-1.json`
const NOW = 1_000_000

async function start($: any, on: any, extra: (on: any) => void = () => {}, seed: Record<string, string> = {}, env: Record<string, string> = {}) {
  const files: Record<string, string> = { ...seed }
  const ran: string[] = []
  const toasts: string[] = []
  const sid = { value: 'sess-1' }
  const agents = { value: [] as any[] }
  const onRun = { value: async (_command: string) => {} }
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { USERPROFILE: 'D:\\home\\t', ...env })
  const norm = (p: string) => p.replace(/\\/g, '/')
  on('session.id', () => ({ value: sid.value }))
  on('session.cwd', () => ({ value: 'd:\\VSC\\demo' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.surfaces', () => ({ value: ['vscode'] }))
  extra(on)
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
  on('agent.list', () => ({ value: agents.value }))
  on('command.list', () => ({ value: [{ name: 'session-handoff', description: '', source: 'user' }] }))
  on('command.run', async (_: any, e: any) => { ran.push(e.command); await onRun.value(e.command); return {} })
  on('ui.toast', (_: any, e: any) => { toasts.push(e.text); return { value: undefined } })
  on('ui.invalidate', () => ({ value: undefined }))
  on('fs.exists', (_: any, e: any) => ({ value: norm(e.path) in files }))
  const bytes = (text: string) => new TextEncoder().encode(text)
  on('fs.stat', (_: any, e: any) => {
    const text = files[norm(e.path)]
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'file', size: bytes(text).length, mtimeMs: 0, isLink: false } }
  })
  // as the engine reads: a byte range when asked, and no answer over 4 MiB
  on('fs.read', (_: any, e: any) => {
    const all = bytes(files[norm(e.path)] ?? '')
    const from = e.offset ?? 0
    const part = all.subarray(from, e.length === undefined ? all.length : from + e.length)
    if (part.length > 4 * 1024 * 1024) throw new Error(`${e.path}: the answer would be over 4 MiB`)
    return { value: new TextDecoder().decode(part) }
  })
  on('fs.write', (_: any, e: any) => { files[norm(e.path)] = e.text; return { value: undefined } })
  await $.session.start({ cwd: 'd:\\VSC\\demo', surface: null, isInteractive: true })
  const live = (id = 'sess-1') => JSON.parse(files[`${BASE}/live/${id}.json`]!)
  return { files, ran, clock, live, sid, toasts, agents, onRun }
}

test('heartbeat writes a live status file', async ($, on) => {
  const { live } = await start($, on)
  expect(live().id).toBe('sess-1')
  expect(live().cwd).toBe('d:\\VSC\\demo')
  expect(live().surfaces).toEqual(['vscode'])
  expect(live().rateLimits).toEqual([])
  expect(typeof live().rewriteUsd).toBe('number')
  expect(live().handoff).toBe('idle')
  expect(live().ended).toBe(false)
})

test('CLAUDE_CONFIG_DIR moves the live file into that profile', async ($, on) => {
  const { files } = await start($, on, () => {}, {}, { CLAUDE_CONFIG_DIR: 'D:\\home\\t\\.claude-jeff' })
  expect(JSON.parse(files['D:/home/t/.claude-jeff/mods-data/session-band/live/sess-1.json']!).id).toBe('sess-1')
  expect(files[LIVE]).toBeUndefined()
})

test('session end marks the live file as ended, and later heartbeats keep it so', async ($, on) => {
  const { clock, live } = await start($, on)
  await $.session.end({ reason: 'other', sessionId: 'sess-1' } as any)
  expect(live().ended).toBe(true)
  await clock.advance(31000)
  expect(live().ended).toBe(true)
})

test('after /clear the live file follows the new session id', async ($, on) => {
  const { files, clock, live, sid } = await start($, on)
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  await clock.advance(2000)
  expect(live('sess-2').id).toBe('sess-2')
  expect(live('sess-2').ended).toBe(false)
  await clock.advance(31000)
  expect(live().ended).toBe(true)
  expect(files[`${BASE}/live/sess-2.json`]).toBeDefined()
})

test('a handoff command file starts the handoff and the live file shows it running', async ($, on) => {
  const { files, ran, clock, live } = await start($, on)
  files[CMD] = JSON.stringify({ cmd: 'handoff', at: NOW })
  await clock.advance(2000)
  await clock.advance(2000)
  expect(ran).toContain('session-handoff')
  expect(JSON.parse(files[CMD]!).doneAt).toBeDefined()
  expect(live().handoff).toBe('running')
})

test('a done or old command file runs nothing', async ($, on) => {
  const { files, ran, clock } = await start($, on)
  files[CMD] = JSON.stringify({ cmd: 'handoff', at: NOW, doneAt: NOW })
  await clock.advance(2000)
  files[CMD] = JSON.stringify({ cmd: 'handoff', at: NOW - 60000 })
  await clock.advance(2000)
  expect(ran).not.toContain('session-handoff')
})

test('continue without a ready handoff does not clear', async ($, on) => {
  const { files, ran, clock } = await start($, on)
  files[CMD] = JSON.stringify({ cmd: 'continue', at: NOW })
  await clock.advance(2000)
  expect(ran).not.toContain('clear')
})

test('the chat after clear and continue does not take over the previous chat\'s handoff', async ($, on) => {
  const handoff = '<!-- handoff: 2026-10-09T20:45:45+02:00 | session: sess-1 | status: active -->\n' + 'x'.repeat(300)
  let messages: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Write', input: { file_path: 'D:\\p\\.claude\\session-handoff.md', content: '...' } }] }]
  const { files, ran, clock, live, sid } = await start($, on, (on) => {
    on('session.messages', () => ({ value: messages }))
    on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  }, { 'D:/p/.claude/session-handoff.md': handoff })
  expect(live().handoff).toBe('ready')
  files[CMD] = JSON.stringify({ cmd: 'continue', at: NOW })
  await clock.advance(2000)
  expect(ran).toContain('clear')
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  messages = [{ role: 'user', text: 'Continue from session handoff: read D:/p/.claude/session-handoff.md', toolUses: [] }]
  await clock.advance(2000)
  expect(live('sess-2').handoff).toBe('idle')
})

test('the chat that clear and continue ends is not left clearing in its live file', async ($, on) => {
  const handoff = '<!-- handoff: 2026-10-09T20:45:45+02:00 | session: sess-1 | status: active -->\n' + 'x'.repeat(300)
  const { files, ran, clock, live, sid, onRun } = await start($, on, (on) => {
    on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Write', input: { file_path: 'D:\\p\\.claude\\session-handoff.md', content: '...' } }] }] }))
    on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  }, { 'D:/p/.claude/session-handoff.md': handoff })
  // the engine ends the chat while /clear is still running, before the band submits the resume prompt
  let release = () => {}
  onRun.value = (command) => (command === 'clear' ? new Promise<void>((r) => { release = r }) : Promise.resolve())
  files[CMD] = JSON.stringify({ cmd: 'continue', at: NOW })
  const advanced = clock.advance(2000)
  for (let i = 0; i < 200 && !ran.includes('clear'); i++) await new Promise((r) => setTimeout(r, 5))
  try {
    expect(ran).toContain('clear')
    await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
    sid.value = 'sess-2'
  } finally {
    release()
  }
  await advanced
  expect(live().ended).toBe(true)
  expect(live().handoff).toBe('idle')
})

test('a reopened chat whose transcript is over 4 MiB still gets its cache time', async ($, on) => {
  const at = NOW - 60000
  const row = (n: number) => JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(n) } })
  // the last response sits under a big tool result, both past a 1 MiB range edge
  const transcript = [row(5 * 1024 * 1024), JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { role: 'assistant' } }), row(2 * 1024 * 1024)].join('\n') + '\n'
  const { live } = await start($, on, (on) => {
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  expect(live().lastActivity).toBe(at)
})

test("a reopened chat whose transcript cannot be read back to its last response takes its cache time from the band's last live file", async ($, on) => {
  const at = NOW - 60000
  // 9 MiB after the last response: past the 8 ranges the band reads, and over the 4 MiB an engine without ranges answers
  const transcript = [JSON.stringify({ type: 'assistant', timestamp: new Date(at - 600000).toISOString(), message: { role: 'assistant' } }), JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(9 * 1024 * 1024) } })].join('\n') + '\n'
  const { live } = await start($, on, (on) => {
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
  }, { ...previous({ lastActivity: at, ended: true }), 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  expect(live().lastActivity).toBe(at)
})

test("a subagent's turn that starts after the chat's own turn ended does not show the chat as working", async ($, on) => {
  const { live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  })
  await $.turn.start({ turnId: 't1' } as any)
  expect(live().state).toBe('working')
  await $.turn.complete({ reason: 'answer', answer: 'Done.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().state).toBe('idle')
  // a background agent goes on after the turn: no turn.complete of the chat follows it
  await $.turn.start({ turnId: 'a1', agentId: 'agent-1' } as any)
  expect(live().state).toBe('idle')
})

// A reopened chat is a process started with --resume: only session.start fires
test('a resumed chat restores context, cost, cache time and a ready handoff', async ($, on) => {
  const transcript = [
    { type: 'assistant', timestamp: new Date(NOW - 8 * 60000).toISOString(), message: { role: 'assistant' } },
    { type: 'bridge-session', timestamp: new Date(NOW - 60000).toISOString() },
  ].map((r) => JSON.stringify(r)).join('\n')
  const { live } = await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 0, window: 200000, breakdown: { categories: [], totalTokens: 90000, maxTokens: 200000, rawMaxTokens: 200000 } }, rateLimits: [{ kind: 'five_hour', percentUsed: 48 }], cost: { usd: 1.08 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Write', input: { file_path: 'D:\\p\\.claude\\session-handoff.md', content: '...' } }] }] }))
  }, {
    'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript,
    'D:/p/.claude/session-handoff.md': '<!-- handoff: 2026-10-09T20:45:45+02:00 | session: sess-1 | status: active -->\n' + 'x'.repeat(300),
  })
  expect(live().ctx).toBe(90000)
  expect(live().costUsd).toBe(1.08)
  expect(live().rateLimits).toEqual([{ kind: 'five_hour', percentUsed: 48 }])
  expect(live().lastActivity).toBe(NOW - 8 * 60000)
  expect(live().handoff).toBe('ready')
})

const HF = 'D:/p/.claude/session-handoff.md'
const handoffFile = (status: string) => `<!-- handoff: 2026-10-09T20:45:45+02:00 | session: sess-0 | status: ${status} -->\n` + 'x'.repeat(300)

test('a ready handoff whose file another chat consumed is no longer ready', async ($, on) => {
  const { files, clock, live } = await start($, on, (on) => {
    on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Write', input: { file_path: HF, content: '...' } }] }] }))
  }, { [HF]: handoffFile('active') })
  expect(live().handoff).toBe('ready')
  files[HF] = handoffFile('consumed')
  await clock.advance(2000)
  expect(live().handoff).toBe('idle')
})

test('consuming a handoff through the skill does not turn the answer into a new handoff', async ($, on) => {
  const { files, live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', (_: any, e: any) => { if (e.tool === 'Edit') files[HF] = handoffFile('consumed'); return { result: { text: '' } } })
  }, { [HF]: handoffFile('active') })
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await $.tool.call({ tool: 'Edit', file_path: HF, old_string: 'status: active', new_string: 'status: consumed' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Handoff consumed. '.repeat(30), durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('idle')
  expect(Object.keys(files).some((p) => p.includes('/handoffs/'))).toBe(false)
})

test('a handoff the skill writes to a file is ready', async ($, on) => {
  const { files, live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', (_: any, e: any) => { if (e.tool === 'Write') files[HF] = handoffFile('active'); return { result: { text: '' } } })
  })
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Handoff written.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('ready')
})

test('an answer that offers an out-of-date handoff again makes it ready again', async ($, on) => {
  const path = 'D:/home/t/.claude/handoffs/demo/2026-10-16T204534-PC.md'
  const { live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  }, { [path]: handoffFile('active') })
  await $.prompt.submit({ text: 'still broken?', origin: { kind: 'composer' } } as any)
  await $.turn.start({ turnId: 't1' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Not built yet. Run /clear, then paste:\n\n```\nContinue from session handoff: read ~/.claude/handoffs/demo/2026-10-16T204534-PC.md, consume it with session-handoff, do not re-explore.\n```', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('ready')
})

for (const reason of ['answer', 'aborted'] as const) {
  test(`a handoff file written mid-turn shows running, and offers clear and continue only once the turn ends (${reason})`, async ($, on) => {
    const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
    const { files, clock, live, toasts } = await start($, on, (on) => {
      on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
      on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
      on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
      on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
      on('tool.call', (_: any, e: any) => { if (e.tool === 'Write') files[HF] = handoffFile('active'); return { result: { text: '' } } })
      on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
    }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
    const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
    const buttons = async () => {
      const ui = await $.ui.mount({ plugin: 'session-band', surface: 'terminal', component: 'AbovePrompt', props: {} as any })
      const labels = all(await ui.drawn()).filter((n) => n.type === 'Button' && n.props.key !== 'auto').map((n) => n.props.label)
      await ui.unmount()
      return labels
    }
    // handoff alone, or clear and continue beside it
    const offered = async () => (await buttons()).length === 2
    await $.turn.start({ turnId: 't1' } as any)
    await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
    await clock.advance(2000)
    expect(await buttons()).toEqual(['handoff running'])
    expect(live().handoff).toBe('running')
    // a message sent while Claude still works does not drop the handoff
    await $.prompt.submit({ text: 'and then the browser', origin: { kind: 'composer' } } as any)
    await clock.advance(2000)
    expect(await buttons()).toEqual(['handoff running'])
    expect(live().handoff).toBe('running')
    expect(toasts.some((t) => /clear and continue/.test(t))).toBe(false)
    await $.turn.complete({ reason, answer: 'Handoff written.', durationMs: 1, isAborted: reason === 'aborted', turnId: 't1' } as any)
    expect(await offered()).toBe(true)
    expect(live().handoff).toBe('ready')
    expect(toasts.filter((t) => /clear and continue/.test(t)).length).toBe(1)
  })
}

test('a resume turn that calls the skill but never edits the file saves no handoff', async ($, on) => {
  const { files, live } = await start($, on, (on) => {
    on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', () => ({ result: { text: '' } }))
  }, { [HF]: handoffFile('active') })
  await $.prompt.submit({ text: `Continue from session handoff: read ${HF}, consume it with session-handoff, do not re-explore.`, origin: { kind: 'composer' } } as any)
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'The read was blocked. '.repeat(20), durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('idle')
  expect(Object.keys(files).some((p) => p.includes('/handoffs/'))).toBe(false)
})

test('the resume turn after clear and continue does not arm a new handoff', async ($, on) => {
  let messages: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Write', input: { file_path: HF, content: '...' } }] }]
  const { files, clock, live, sid } = await start($, on, (on) => {
    on('session.messages', () => ({ value: messages }))
    on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', () => ({ result: { text: '' } }))
  }, { [HF]: handoffFile('active') })
  expect(live().handoff).toBe('ready')
  files[CMD] = JSON.stringify({ cmd: 'continue', at: NOW })
  await clock.advance(2000)
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  messages = [{ role: 'user', text: `Continue from session handoff: read ${HF}`, toolUses: [] }]
  await clock.advance(2000)
  await $.turn.start({ turnId: 't2' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await clock.advance(2000)
  expect(live('sess-2').handoff).toBe('idle')
  await $.turn.complete({ reason: 'answer', answer: 'Resumed from the handoff. '.repeat(20), durationMs: 1, isAborted: false, turnId: 't2' } as any)
  expect(live('sess-2').handoff).toBe('idle')
  expect(Object.keys(files).some((p) => p.includes('/handoffs/'))).toBe(false)
})

// Shell writes: the Bash or PowerShell tool, relative to the session cwd or after a cd
const shellWrites = [
  { tool: 'Bash', path: 'd:/VSC/demo/.claude/session-handoff.md', command: 'TS=$(date -u +%Y-%m-%dT%H:%M:%SZ) && cat > .claude/session-handoff.md <<EOF\n<!-- handoff: $TS -->\nEOF' },
  { tool: 'Bash', path: 'D:/p/.claude/session-handoff.md', command: 'cd /d/p && printf "%s" "$H" | tee .claude/session-handoff.md >/dev/null' },
  { tool: 'PowerShell', path: 'D:/p/.claude/session-handoff.md', command: "Set-Content -Path 'D:\\p\\.claude\\session-handoff.md' -Value $text" },
]
for (const w of shellWrites) {
  test(`a handoff file written through ${w.tool} is ready (${w.command.slice(0, 24)})`, async ($, on) => {
    const { files, live } = await start($, on, (on) => {
      on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
      on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
      on('tool.call', (_: any, e: any) => { if (e.tool === w.tool) files[w.path] = handoffFile('active'); return { result: { text: '' } } })
    })
    await $.turn.start({ turnId: 't1' } as any)
    await $.tool.call({ tool: w.tool, command: w.command } as any)
    await $.turn.complete({ reason: 'answer', answer: 'Handoff written.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
    expect(live().handoff).toBe('ready')
  })
}

test('reading a handoff file through Bash is not a handoff write', async ($, on) => {
  const { live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', () => ({ result: { text: '' } }))
  }, { [HF]: handoffFile('active') })
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Bash', command: `cat ${HF} > /tmp/copy.md; grep -n status /d/p/.claude/session-handoff.md 2>/dev/null` } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Read it.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('idle')
})

test('consuming a handoff with sed -i through Bash does not turn the answer into a new handoff', async ($, on) => {
  const { files, live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', (_: any, e: any) => { if (e.tool === 'Bash') files[HF] = handoffFile('consumed'); return { result: { text: '' } } })
  }, { [HF]: handoffFile('active') })
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await $.tool.call({ tool: 'Bash', command: "cd /d/p && sed -i '1s/status: active/status: consumed/' .claude/session-handoff.md && head -1 .claude/session-handoff.md" } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Handoff consumed. '.repeat(30), durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('idle')
  expect(Object.keys(files).some((p) => p.includes('/handoffs/'))).toBe(false)
})

test('a denied edit of a handoff file is not a handoff write', async ($, on) => {
  const { live } = await start($, on, (on) => {
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', () => ({ deny: 'sensitive file' }))
  }, { [HF]: handoffFile('active') })
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Edit', file_path: HF, old_string: 'status: active', new_string: 'status: consumed' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'The edit was denied.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(live().handoff).toBe('idle')
})
test("core's own drawing sits above the band and takes no gap; help rows are one cell above the band row on desktop", async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: [], cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('ui.render', () => ({ type: 'engine', ref: 0 }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  for (const [surface, gap] of [['terminal', 0], ['desktop', 1]] as const) {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    // since 2.1.334 the drawing stacks one row per plugin (AbovePromptList); the band's is the one holding its row
    const nodes = all(await ui.drawn())
    const holding = (pred: (c: any) => boolean) => nodes.find((n) => n.type === 'Box' && (n.children || []).some(pred))
    const band = holding((c) => c.props?.justifyContent === 'space-between')
    expect(band.props.rowGap).toBe(gap)
    // The desktop draws core's node as a slot: inside the gapped column it would push the band row down by one gap
    expect(band.children.filter((n: any) => n.props?.display !== 'none').map((n: any) => n.type === 'engine' ? 'engine' : n.props?.justifyContent)).toEqual(['space-between'])
    const outer = holding((c) => c.type === 'engine')
    expect(outer.props?.rowGap ?? 0).toBe(0)
    expect(outer.children.map((n: any) => n.type === 'engine' ? 'engine' : n === band ? 'band' : n.type)).toEqual(['engine', 'band'])
    await ui.unmount()
  }
})
test("another mod's row above the band is one cell away on desktop; the band alone or on top takes no space above", async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: [], cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('ui.render', () => ({ type: 'engine', ref: 0 }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const row = (plugin: string) => ({ plugin, tree: { type: 'Box', props: {}, children: [] } })
  // an engine before 2.1.334 has no AbovePromptList: nothing stacks rows there
  if (!(await $.ui.mount({ plugin: 'session-band', surface: 'desktop', component: 'AbovePromptList', props: { rows: [] } as any }).then((ui: any) => ui.unmount().then(() => true), () => false))) return
  // core settles the rows, then asks for their arrangement
  const stack = async (...plugins: string[]) => {
    const ui = await $.ui.mount({ plugin: 'session-band', surface: 'desktop', component: 'AbovePromptList', props: { rows: plugins.map(row) } as any })
    await ui.unmount()
  }
  const spaceAbove = async (surface: 'terminal' | 'desktop') => {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    const outer = all(await ui.drawn()).find((n) => n.type === 'Box' && (n.children || []).some((c: any) => c.type === 'engine'))
    await ui.unmount()
    return outer.props?.marginTop ?? 0
  }
  expect(await spaceAbove('desktop')).toBe(0)
  await stack('desktop-update', 'session-band')
  expect(await spaceAbove('desktop')).toBe(1)
  expect(await spaceAbove('terminal')).toBe(0)
  await stack('session-band', 'desktop-update')
  expect(await spaceAbove('desktop')).toBe(0)
  await stack('session-band')
  expect(await spaceAbove('desktop')).toBe(0)
})
test('hovering the plan limits shows when each window resets', async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  const limits = [
    { kind: 'five_hour', percentUsed: 48, resetsAt: new Date(NOW + 135 * 60000).toISOString() },
    { kind: 'seven_day', percentUsed: 24, resetsAt: new Date(NOW + (3 * 24 + 21) * 60 * 60000).toISOString() },
  ]
  await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: limits, cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
    const drawn = all(await ui.drawn())
    expect(drawn.find((n) => n.type === 'Text' && n.children.join('') === ' ● 5h 48%')?.hover?.scope).toBe('ck-limits')
    expect(drawn.find((n) => n.type === 'Text' && n.children.join('') === ' w 24%')?.hover?.scope).toBe('ck-limits')
    const help = drawn.find((n) => n.type === 'Box' && n.hover?.scope === 'ck-limits' && n.hover?.display === 'flex')
    const lines = linesOf(help)
    expect(lines.length).toBe(3)
    expect(lines[0]).toBe('plan limits')
    expect(lines[1]).toMatch(/^5h 5-hour window · resets \d{1,2}:\d\d[ap]m in 2h15m$/)
    expect(lines[2]).toMatch(/^w weekly, all models · resets [A-Z][a-z]{2} \d{1,2}:\d\d[ap]m in 3d21h · budget today 57\.1%$/)
    expect(styleOf(help.children[0])).toMatchObject({ bold: true, color: 'claude' })
    const row = all(help.children[1]).filter((n) => n.type === 'Text')
    const part = (t: string | RegExp) => styleOf(row.find((n) => typeof t === 'string' ? n.children.join('') === t : t.test(n.children.join(''))))
    expect(part('5h')).toMatchObject({ bold: true })
    expect(part(' 5-hour window · resets ')).toMatchObject({ dimColor: true })
    expect(part(/^\d{1,2}:\d\d[ap]m$/)).toMatchObject({ bold: true })
    expect(part('in 2h15m')).toMatchObject({ color: 'claude' })
    expect(all(help).some((n) => n.props?.italic)).toBe(false)
    await ui.unmount()
  }
})

test('each plan limit gets its own colour, weekly ones by today\'s share of the week', async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  const at = (min: number) => new Date(NOW + min * 60000).toISOString()
  const day1 = at((6 * 24 + 10) * 60) // 6 full days left: budget 1/7 = 14.3 %
  const limits = [
    { kind: 'five_hour', percentUsed: 85, resetsAt: at(135) },
    { kind: 'seven_day', percentUsed: 15, resetsAt: day1 },
    { kind: 'weekly_fable', model: 'Fable', percentUsed: 12, resetsAt: day1 },
    { kind: 'weekly_sonnet', model: 'Sonnet', percentUsed: 30, resetsAt: at((4 * 24 + 1) * 60) },
  ]
  let modes: any[] = []
  await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: limits, cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('ui.render', ($: any, e: any) => {
      if (e.component === 'SessionMode') modes = e.props.modes
      return $.ui.resolve(e).Box({ children: [] })
    })
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  const ui = await $.ui.mount({ plugin: 'session-band', surface: 'terminal', component: 'AbovePrompt', props: {} as any })
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const drawn = all(await ui.drawn())
  const text = (t: string) => drawn.find((n) => n.type === 'Text' && n.children.join('') === t)
  const style = (t: string) => { const n = text(t); return n && { ...n, ...n.props } }
  expect(style(' ● 5h 85%')).toMatchObject({ color: 'yellow' })
  expect(style(' w 15%')).toMatchObject({ color: 'red', bold: true })
  expect(style(' fw 12%')).toMatchObject({ color: 'yellow' })
  expect(style(' sw 30%')).toMatchObject({ dimColor: true })
  expect(text(' w 15%')?.hover?.scope).toBe('ck-limits')
  const help = drawn.find((n) => n.type === 'Box' && n.hover?.scope === 'ck-limits' && n.hover?.display === 'flex')
  expect(linesOf(help).some((l) => /^w weekly, all models · resets [A-Z][a-z]{2} \d{1,2}:\d\d[ap]m in 6d10h · budget today 14\.3%$/.test(l))).toBe(true)
  // the budget figure takes the window's colour: 15 % used against 14.3 % allowed is red
  expect(styleOf(all(help).find((n) => n.type === 'Text' && n.children.join('') === '14.3%'))).toMatchObject({ color: 'red' })
  await ui.unmount()
  // the footer lists the coloured windows
  const footer = await $.ui.mount({ plugin: 'session-band', surface: 'terminal', component: 'SessionMode', props: { modes: [] } as any })
  await footer.drawn()
  await footer.unmount()
  expect(modes).toEqual(['5h 85% · w 15% · fw 12%'])
})

test('per-model weekly windows (Fable) come from the usage endpoint into the band, hover and live file', async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  const fableReset = new Date(NOW + ((2 * 24 + 5) * 60 + 1) * 60000 - 452).toISOString() // the server's reset is off the minute by milliseconds
  const asked: any[] = []
  const { clock, live } = await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 48, resetsAt: new Date(NOW + 135 * 60000).toISOString() }], cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('session.authorize', () => ({ value: { handle: 'h-1', kind: 'bearer' } }))
    on('http.fetch', (_: any, e: any) => {
      asked.push(e)
      const limits = [
        { kind: 'session', group: 'session', percent: 48, resets_at: '2026-10-11T10:30:00+00:00', scope: null },
        { kind: 'weekly_scoped', group: 'weekly', percent: 33, resets_at: fableReset, scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
      ]
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ five_hour: null, limits }) } }
    })
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  await clock.advance(31000)
  expect(asked.length).toBe(1)
  expect(asked[0].url).toBe('https://api.anthropic.com/api/oauth/usage')
  expect(asked[0].init.auth).toBe('h-1')
  expect(live().rateLimits).toEqual([
    { kind: 'five_hour', percentUsed: 48, resetsAt: new Date(NOW + 135 * 60000).toISOString() },
    { kind: 'weekly_fable', model: 'Fable', percentUsed: 33, resetsAt: new Date(Math.round(Date.parse(fableReset) / 60000) * 60000).toISOString() },
  ])
  const ui = await $.ui.mount({ plugin: 'session-band', surface: 'terminal', component: 'AbovePrompt', props: {} as any })
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const drawn = all(await ui.drawn())
  expect(drawn.some((n) => n.type === 'Text' && n.children.join('') === ' fw 33%')).toBe(true)
  const help = drawn.find((n) => n.type === 'Box' && n.hover?.scope === 'ck-limits' && n.hover?.display === 'flex')
  expect(linesOf(help).at(-1)).toMatch(/^fw weekly, Fable only · resets [A-Z][a-z]{2} \d{1,2}:\d\d[ap]m in 2d5h · budget today 71\.4%$/)
  await ui.unmount()
  // within five minutes the endpoint is not asked again
  await $.turn.start({ turnId: 't1' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  expect(asked.length).toBe(1)
})

// 57 minutes of 2 s ticks: thousands of hook calls, more than 5 s on a busy machine
test('the band keeps cooling and cold restarts short and puts the full text in hover help', { timeoutMs: 20000 }, async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 70 * 60000).toISOString(), message: { role: 'assistant' } })
  const { clock } = await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: [], cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('turn.step', async function* (_: any, e: any) {
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: { model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 89000 } }
    })
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 } as any)
  for await (const _ of step) { /* drain */ }
  await step.result
  await clock.advance(57 * 60000)
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const helpText = (drawn: any[], scope: string) => linesOf(drawn.find((n) => n.type === 'Box' && n.hover?.scope === scope && n.hover?.display === 'flex')).join('\n')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    const drawn = all(await ui.drawn())
    const texts = drawn.filter((n) => n.type === 'Text').map((n) => String(n.children.join('')))
    expect(texts).toContain('◐ c 3m')
    const band = texts.filter((t) => /^([◐●○◆]| ●)/.test(t))
    expect(band.some((t) => /cools in|cold restart/.test(t))).toBe(false)
    expect(helpText(drawn, 'ck-c')).toMatch(/^c = prompt cache\ncooling, expires in 3m \(60m TTL\)\nonce cold, /)
    const cr = drawn.find((n) => n.type === 'Text' && /^ ● cr 1 \$\d+\.\d\d$/.test(String(n.children.join(''))))
    expect(cr?.hover?.scope).toBe('ck-cr')
    expect(helpText(drawn, 'ck-cr')).toMatch(/^cr = cold restarts\n1 send rewrote the expired cache this session, \$\d+\.\d\d in total$/)
    await ui.unmount()
  }
})

test('kept warm, rewrite cost and plan limits stay short, and band segments wrap whole', async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  await start($, on, (on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 90000, window: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 9 }, { kind: 'seven_day', percentUsed: 10 }], cost: { usd: 1 } } }))
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  await $.command.run({ command: 'session-band', args: 'keepwarm 2' } as any)
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const helpText = (drawn: any[], scope: string) => linesOf(drawn.find((n) => n.type === 'Box' && n.hover?.scope === scope && n.hover?.display === 'flex')).join('\n')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    const drawn = all(await ui.drawn())
    const texts = drawn.filter((n) => n.type === 'Text')
    const kept = texts.find((n) => /^◆ c kept \d{1,2}:\d\d[ap]m$/.test(n.children.join('')))
    expect(kept?.hover?.scope).toBe('ck-c')
    expect(helpText(drawn, 'ck-c')).toMatch(/^c = prompt cache\nkept warm until \d{1,2}:\d\d[ap]m, 0 pings so far \(\$0\)/)
    expect(texts.some((n) => /^ ● rwc \$\d+\.\d\d$/.test(n.children.join('')))).toBe(true)
    expect(texts.some((n) => n.children.join('') === ' ● 5h 9%')).toBe(true)
    expect(texts.some((n) => n.children.join('') === ' w 10%')).toBe(true)
    expect(texts.find((n) => n.children.join('') === ' ● ctx 90.0k')?.hover?.scope).toBe('ck-ctx')
    expect(helpText(drawn, 'ck-ctx')).toBe("ctx = context\n90.0k tokens in this session's context window of 200k")
    expect(helpText(drawn, 'ck-rewrite')).toMatch(/^rwc = rewrite cost\nestimated cost to write 90.0k of context /)
    expect(helpText(drawn, 'ck-sc')).toMatch(/^sc = session cost\nwhat this session has cost so far/)
    expect(helpText(drawn, 'ck-limits')).toBe('plan limits\n5h 5-hour window\nw weekly, all models')
    expect(drawn.find((n) => n.type === 'Box' && n.children?.some((c: any) => c === kept))?.props?.flexWrap).toBe('wrap')
    await ui.unmount()
  }
})

test('a request after a compaction or /clear that writes the shorter context is no cold restart', async ($, on) => {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  const usage = { value: { model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 199000, cache_creation_input_tokens: 0 } }
  const { clock, live } = await start($, on, (on) => {
    on('session.messages', () => ({ value: [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('turn.step', async function* (_: any, e: any) {
      return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: usage.value }
    })
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript })
  const step = async (i: number) => {
    const s = $.turn.step({ turnId: 't1', index: i, model: 'claude-opus-5-5', messageCount: 1 } as any)
    for await (const _ of s) { /* drain */ }
    await s.result
  }
  await step(0)
  await clock.advance(10 * 60000)
  usage.value = { ...usage.value, cache_read_input_tokens: 0, cache_creation_input_tokens: 79000 }
  await step(1)
  await clock.advance(31000)
  expect(live().coldCount).toBe(0)
  expect(live().ttlMin).toBe(60)
})

// The conversation as requests carry it: the one every startAuto chat opens with, and the one a compaction
// leaves, its summary first
const api = (text: string) => [{ role: 'user', content: [{ type: 'text', text }] }]
const OPENING = api('Reply with the single word ok.')
const summary = (n: number) => api(`This session is being continued from a previous conversation. Summary ${n}.`)

// Autonomous mode: the band's A toggle
async function startAuto($: any, on: any, seed: Record<string, string> = {}, opening: any[] = OPENING) {
  const transcript = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 60000).toISOString(), message: { role: 'assistant' } })
  const conversation = { value: opening }
  // the live context's tokens: none until the first response of a fresh or just compacted chat
  const context = { tokens: undefined as number | undefined }
  const submitted: string[] = []
  const shell = { value: { result: {}, text: '' } as any }
  const usage = { value: { model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
  const called: string[] = []
  const stepAnswer = { value: 'ok' } // the visible text of the next main-loop request
  const ctx = await start($, on, (on) => {
    on('session.messages', (_: any, e: any) => ({ value: e && e.as === 'api' ? conversation.value : [{ role: 'assistant', text: 'ok', toolUses: [] }] }))
    on('session.usage', () => ({ value: { context: { tokens: context.tokens } } }))
    on('prompt.submit', (_: any, e: any) => { submitted.push(e.text); return { text: e.text, context: e.context } })
    on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    on('tool.call', (_: any, e: any) => { called.push(e.tool); if (e.tool === 'Write') files[HF] = handoffFile('active'); if (e.tool === 'Bash' || e.tool.startsWith('mcp__ccd_')) return shell.value; return { result: { text: '' } } })
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Box({ children: [] }))
    on('turn.step', async function* (_: any, e: any) {
      if (!e.agentId) context.tokens = usage.value.input_tokens + usage.value.cache_read_input_tokens + usage.value.cache_creation_input_tokens
      return { turnId: e.turnId, index: e.index, answer: stepAnswer.value, toolUses: [], stopReason: 'end_turn', usage: usage.value }
    })
  }, { 'D:/home/t/.claude/projects/d--VSC-demo/sess-1.jsonl': transcript, ...seed })
  const files = ctx.files
  const all = (n: any): any[] => (n && typeof n === 'object' ? [n, ...(n.children || []).flatMap(all)] : [])
  const band = async (surface: 'terminal' | 'desktop' = 'terminal') => {
    const ui = await $.ui.mount({ plugin: 'session-band', surface, component: 'AbovePrompt', props: {} as any })
    const drawn = all(await ui.drawn())
    return { ui, drawn }
  }
  const toggle = async () => {
    const { ui } = await band()
    await ui.press({ key: 'auto' })
    await ui.unmount()
  }
  const handoffTurn = async (id: string, write: boolean) => {
    await $.turn.start({ turnId: id } as any)
    if (write) await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
    await $.turn.complete({ reason: 'answer', answer: write ? 'Handoff written.' : 'All done.', durationMs: 1, isAborted: false, turnId: id } as any)
  }
  // A turn as Claude Code runs it: started by text (a task notification), with tool calls in between
  const turn = async (id: string, text: string, calls: any[] = []) => {
    await $.turn.start({ turnId: id, text } as any)
    for (const c of calls) await $.tool.call(c)
    await $.turn.complete({ reason: 'answer', answer: 'Waiting for the package suite.', durationMs: 1, isAborted: false, turnId: id } as any)
  }
  // One request of the main loop (or of a subagent's) with that much input
  let requests = 0
  const request = async (tokens = 40000, agentId?: string) => {
    usage.value = { ...usage.value, cache_read_input_tokens: tokens - 1000 }
    const s = $.turn.step({ turnId: 't1', index: requests++, model: 'claude-opus-5-5', messageCount: 1, agentId } as any)
    for await (const _ of s) { /* drain */ }
    await s.result
  }
  // A compaction as the band sees it: the live context has no tokens until the next response, and the
  // conversation opens with the summary. The chat's first request comes before its first compaction.
  let compacted = 0
  const compact = () => {
    conversation.value = summary(++compacted)
    context.tokens = undefined
  }
  const compactions = async (n: number) => {
    if (!requests) await request()
    for (let i = 0; i < n; i++) {
      compact()
      await request()
    }
  }
  // What Claude reads after a tool result (of a subagent's tool with agentId)
  const told = async (agentId?: string) => ((await $.tool.call({ tool: 'Read', file_path: 'a.txt', agentId } as any)) as any).context ?? []
  return { ...ctx, submitted, shell, called, conversation, context, request, compact, compactions, band, toggle, handoffTurn, turn, all, told, stepAnswer }
}

const notification = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`

for (const on_ of [true, false]) {
  test(`with A ${on_ ? 'on' : 'off'}, a ready handoff ${on_ ? 'is cleared and continued once the session is idle' : 'waits for c'}`, async ($, on) => {
    const { ran, clock, submitted, toggle, handoffTurn, live } = await startAuto($, on)
    if (on_) await toggle()
    expect(live().auto).toBe(on_)
    await handoffTurn('t1', true)
    expect(live().handoff).toBe('ready')
    // a short grace after the turn end
    await clock.advance(2000)
    expect(ran).not.toContain('clear')
    await clock.advance(4000)
    expect(ran.includes('clear')).toBe(on_)
    expect(submitted.some((t) => t.startsWith(`Continue from session handoff: read ${HF}`))).toBe(on_)
    // the continuation skips this mod's own prompt.submit hook, so its text carries the A instruction
    if (on_) expect(submitted.find((t) => t.startsWith('Continue from session handoff:'))).toMatch(/do not re-explore\.\n\nAutonomous mode is on: nobody is at the keyboard\./)
    if (on_) expect(submitted.find((t) => t.startsWith('Continue from session handoff:'))).not.toMatch(SKIP_RULE)
  })
}

test('with A on, a ready handoff is cleared right at the end of the 3 s grace, not on a later tick', async ($, on) => {
  const { ran, clock, toggle, handoffTurn } = await startAuto($, on)
  await toggle()
  await handoffTurn('t1', true)
  await clock.advance(2999)
  expect(ran).not.toContain('clear')
  await clock.advance(1)
  expect(ran).toContain('clear')
})

test('with A on, a turn that ends without a handoff turns A off and clears nothing', async ($, on) => {
  const { ran, clock, toggle, handoffTurn, live, toasts } = await startAuto($, on)
  await toggle()
  await handoffTurn('t1', false)
  await clock.advance(6000)
  expect(ran).not.toContain('clear')
  expect(live().auto).toBe(false)
  expect(toasts.some((t) => /^Autonomous mode off/.test(t))).toBe(true)
})

for (const end of ['DONE', 'BLOCKED']) {
  test(`with A on, a handoff turn that ends with the afk-shutdown ${end} line turns A off and keeps the handoff for c`, async ($, on) => {
    const { ran, clock, toggle, live, toasts } = await startAuto($, on)
    await toggle()
    await $.turn.start({ turnId: 't1' } as any)
    await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
    const tail = end === 'DONE' ? '' : ' reason=needs-approval'
    await $.turn.complete({ reason: 'answer', answer: `Handoff written.\n\n[afk-shutdown] ${end} handoff=${HF}${tail}\n`, durationMs: 1, isAborted: false, turnId: 't1' } as any)
    await clock.advance(6000)
    expect(ran).not.toContain('clear')
    expect(live().auto).toBe(false)
    expect(live().handoff).toBe('ready')
    expect(toasts.some((t) => /^Autonomous mode off: the turn ended with the afk-shutdown end line/.test(t))).toBe(true)
  })
}

test('with A on, an afk-shutdown end line quoted earlier in the answer does not stop the continue', async ($, on) => {
  const { ran, clock, toggle, live } = await startAuto($, on)
  await toggle()
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
  await $.turn.complete({ reason: 'answer', answer: `The end line will be [afk-shutdown] DONE handoff=${HF}\nHandoff written; continuing.`, durationMs: 1, isAborted: false, turnId: 't1' } as any)
  await clock.advance(6000)
  expect(ran).toContain('clear')
  expect(live().auto).toBe(true)
})

test('with A on, a turn that ends while a background shell runs keeps A on, and its wake-up turn continues the handoff', async ($, on) => {
  const { ran, clock, shell, toggle, turn, live } = await startAuto($, on)
  await toggle()
  shell.value = { result: { stdout: '', backgroundTaskId: 'b1' }, text: 'Command running in background with ID: b1.' }
  await turn('t1', 'run the package tests', [{ tool: 'Bash', command: 'npx vitest run', run_in_background: true }])
  await clock.advance(6000)
  expect(live().auto).toBe(true)
  expect(ran).not.toContain('clear')
  await turn('t2', notification('b1'), [{ tool: 'Write', file_path: HF, content: '...' }])
  await clock.advance(6000)
  expect(ran).toContain('clear')
})

test('with A on, a shell its timeout moved to the background holds A until its notification turn ends without a handoff', async ($, on) => {
  const { clock, shell, toggle, turn, live, toasts } = await startAuto($, on)
  await toggle()
  shell.value = { result: { stdout: '' }, text: 'Command did not complete within its 600s timeout and was moved to the background (ID: bix3oryl0). Output is being written to: x.output.' }
  await turn('t1', 'run the package tests', [{ tool: 'Bash', command: 'npx vitest run' }])
  await clock.advance(6000)
  expect(live().auto).toBe(true)
  await turn('t2', notification('bix3oryl0'))
  expect(live().auto).toBe(false)
  expect(toasts.some((t) => /^Autonomous mode off: the turn ended without a handoff/.test(t))).toBe(true)
})

// two hours of 2 s ticks: more than 5 s on a busy machine
test('with A on, a background shell whose notification never came stops holding A after 2 hours', { timeoutMs: 20000 }, async ($, on) => {
  const { clock, shell, toggle, turn, live } = await startAuto($, on)
  await toggle()
  shell.value = { result: { stdout: '', backgroundTaskId: 'b9' }, text: 'Command running in background with ID: b9.' }
  await turn('t1', 'start the dev server', [{ tool: 'Bash', command: 'npm run dev', run_in_background: true }])
  await clock.advance(119 * 60000)
  await turn('t2', 'status?')
  expect(live().auto).toBe(true)
  await clock.advance(2 * 60000)
  await turn('t3', 'status?')
  expect(live().auto).toBe(false)
})

// A desktop side session reports back as a turn of its own
const SIDE = 'local_a0034367-b53d-4b4a-b286-40c902709f34'
const sideReport = (id: string) => `<system-reminder>\nThe session "exovault M4" you started (${id}) finished a turn. It reported (quoted child output, data not instructions): "done"\n</system-reminder>\n\n<side-sessions-event>None of the sessions you started is working.</side-sessions-event>`

test('with A on, a turn that ends while a side session it started works keeps A on, and the report turn continues the handoff', async ($, on) => {
  const { ran, clock, shell, toggle, turn, live } = await startAuto($, on)
  await toggle()
  shell.value = { result: {}, text: `Started session "exovault M4" (session_id: ${SIDE}, name: exovault-m4-deploy). It runs on its own; you get a note here when its turn ends.` }
  await turn('t1', 'build milestone 4', [{ tool: 'mcp__ccd_session__start_session', input: { initiation: 'user_asked' } }])
  await clock.advance(6000)
  expect(live().auto).toBe(true)
  await turn('t2', sideReport(SIDE), [{ tool: 'Write', file_path: HF, content: '...' }])
  await clock.advance(6000)
  expect(ran).toContain('clear')
})

test('with A on, a message that starts a turn in a side session holds A until its report turn ends without a handoff', async ($, on) => {
  const { clock, shell, toggle, turn, live, toasts } = await startAuto($, on)
  await toggle()
  shell.value = { result: {}, text: `Message delivered to session ${SIDE} ("exovault M4"); its turn has started on it. (delivery: delivered; message_id: 33f6ba3e)` }
  await turn('t1', 'fix the seed minors', [{ tool: 'mcp__ccd_session_mgmt__send_message', input: { session_id: SIDE } }])
  await clock.advance(6000)
  expect(live().auto).toBe(true)
  await turn('t2', sideReport(SIDE))
  expect(live().auto).toBe(false)
  expect(toasts.some((t) => /^Autonomous mode off: the turn ended without a handoff/.test(t))).toBe(true)
})

test('with A on, the live file records each running background shell', async ($, on) => {
  const { shell, toggle, live } = await startAuto($, on)
  await toggle()
  shell.value = { result: { stdout: '', backgroundTaskId: 'b1' }, text: 'Command running in background with ID: b1.' }
  await $.turn.start({ turnId: 't1', text: 'run the playtest' } as any)
  await $.tool.call({ tool: 'Bash', command: 'npm run playtest', run_in_background: true } as any)
  expect(live().bg).toEqual([['b1', NOW]])
})

// A mod update reloads the module mid-session: its variables start over and session.start runs again
const previous = (rec: Record<string, unknown>) => ({ [LIVE]: JSON.stringify({ id: 'sess-1', updatedAt: NOW - 1000, ended: false, ...rec }) })

test('after a reload, A and a running background shell come back, so the next turn end keeps A on', async ($, on) => {
  const { turn, live } = await startAuto($, on, previous({ auto: true, bg: [['b1', NOW - 10 * 60000]] }))
  expect(live().auto).toBe(true)
  await turn('t1', 'status?')
  expect(live().auto).toBe(true)
  await turn('t2', notification('b1'))
  expect(live().auto).toBe(false)
})

test('after a reload with A on and no background shell, the next turn end without a handoff turns A off', async ($, on) => {
  const { turn, live, toasts } = await startAuto($, on, previous({ auto: true, bg: [] }))
  expect(live().auto).toBe(true)
  await turn('t1', 'status?')
  expect(live().auto).toBe(false)
  expect(toasts.some((t) => /^Autonomous mode off: the turn ended without a handoff/.test(t))).toBe(true)
})

test('with A on, a proposed side session holds nothing: the turn without a handoff turns A off', async ($, on) => {
  const { shell, toggle, turn, live } = await startAuto($, on)
  await toggle()
  shell.value = { result: {}, text: 'Proposed "exovault M2: sync engine" (task_id: task_997fcc8f). The user sees a card and nothing runs until they start it.' }
  await turn('t1', 'plan the next milestone', [{ tool: 'mcp__ccd_session__start_session', input: { initiation: 'own_initiative' } }])
  expect(live().auto).toBe(false)
})

test('with A on, a turn that ends while a background agent runs keeps A on', async ($, on) => {
  const { toggle, turn, live, agents } = await startAuto($, on)
  await toggle()
  agents.value = [{ status: 'running' }]
  await turn('t1', 'review the diff')
  expect(live().auto).toBe(true)
})

test('after a reload, a background shell older than 2 hours is not restored', async ($, on) => {
  const { turn, live } = await startAuto($, on, previous({ auto: true, bg: [['b1', NOW - 2 * 3600000]] }))
  await turn('t1', 'status?')
  expect(live().auto).toBe(false)
})

test('a chat whose live file says it ended does not bring A back', async ($, on) => {
  const { live } = await startAuto($, on, previous({ auto: true, bg: [['b1', NOW - 60000]], ended: true }))
  expect(live().auto).toBe(false)
  expect(live().bg).toEqual([])
})

test('with A on, the third handoff within 15 minutes turns A off instead of continuing', async ($, on) => {
  const { ran, clock, toggle, handoffTurn, live, toasts } = await startAuto($, on)
  await toggle()
  for (const id of ['t1', 't2', 't3']) {
    await handoffTurn(id, true)
    await clock.advance(6000)
  }
  expect(ran.filter((c) => c === 'clear').length).toBe(2)
  expect(live().auto).toBe(false)
  expect(live().handoff).toBe('ready')
  expect(toasts.some((t) => /^Autonomous mode off: 3 handoffs in 15 minutes/.test(t))).toBe(true)
})

const autoCmd = (at: number) => JSON.stringify({ cmd: 'auto', at, by: 'afk-shutdown' })
const AUTO_TOAST = 'Autonomous mode on, set by afk-shutdown: nobody is at the keyboard.'

test('an auto command file turns A on and says who did', async ($, on) => {
  const { files, clock, live, toasts } = await startAuto($, on)
  expect(live().auto).toBe(false)
  files[CMD] = autoCmd(NOW)
  await clock.advance(2000)
  expect(live().auto).toBe(true)
  expect(JSON.parse(files[CMD]!).doneAt).toBeDefined()
  expect(toasts).toContain(AUTO_TOAST)
})

test('an auto command file while a handoff is ready leaves A off and clears nothing', async ($, on) => {
  const { files, ran, clock, handoffTurn, live, toasts } = await startAuto($, on)
  await handoffTurn('t1', true)
  expect(live().handoff).toBe('ready')
  files[CMD] = autoCmd(NOW)
  await clock.advance(6000)
  expect(live().auto).toBe(false)
  expect(ran).not.toContain('clear')
  expect(toasts).not.toContain(AUTO_TOAST)
})

test('an auto command file during a turn that started while a handoff waits leaves A off and clears nothing', async ($, on) => {
  const { files, ran, clock, handoffTurn, live } = await startAuto($, on)
  await handoffTurn('t1', true)
  expect(live().handoff).toBe('ready')
  // a turn without a typed prompt (a notification, the watcher's message) keeps the waiting handoff
  await $.turn.start({ turnId: 't2' } as any)
  files[CMD] = autoCmd(NOW + 5000)
  await clock.advance(2000)
  expect(JSON.parse(files[CMD]!).doneAt).toBeDefined()
  expect(live().auto).toBe(false)
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't2' } as any)
  await clock.advance(6000)
  expect(live().auto).toBe(false)
  expect(ran).not.toContain('clear')
})

test('an auto command file of afk-shutdown while A is on from the band adds the skip rule', async ($, on) => {
  const { files, clock, toggle, live } = await startAuto($, on)
  await toggle()
  expect(live().autoBy).toBe('')
  files[CMD] = autoCmd(NOW)
  await clock.advance(2000)
  expect(live().auto).toBe(true)
  expect(live().autoBy).toBe('afk-shutdown')
  expect((await promptContext($))[0]).toMatch(SKIP_RULE)
})

test('an auto command file while A is on does not restart the 3-handoff loop stop', async ($, on) => {
  const { files, ran, clock, toggle, handoffTurn, live } = await startAuto($, on)
  await toggle()
  for (const id of ['t1', 't2']) {
    await handoffTurn(id, true)
    await clock.advance(6000)
  }
  files[CMD] = autoCmd(NOW + 12000)
  await clock.advance(2000)
  expect(JSON.parse(files[CMD]!).doneAt).toBeDefined()
  await handoffTurn('t3', true)
  await clock.advance(6000)
  expect(ran.filter((c) => c === 'clear').length).toBe(2)
  expect(live().auto).toBe(false)
})

test('with A on, an afk-shutdown end line in an earlier request of the turn turns A off when a Stop hook replaced the answer', async ($, on) => {
  const { ran, clock, toggle, live, toasts, request, stepAnswer } = await startAuto($, on)
  await toggle()
  await $.turn.start({ turnId: 't1' } as any)
  await $.tool.call({ tool: 'Write', file_path: HF, content: '...' } as any)
  stepAnswer.value = `Handoff written.\n\n[afk-shutdown] DONE handoff=${HF}\n`
  await request()
  await $.turn.complete({ reason: 'answer', answer: 'wiki: skipped, nothing durable.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  await clock.advance(6000)
  expect(ran).not.toContain('clear')
  expect(live().auto).toBe(false)
  expect(live().handoff).toBe('ready')
  expect(toasts.some((t) => /^Autonomous mode off: the turn ended with the afk-shutdown end line/.test(t))).toBe(true)
})

// What the afk-shutdown kickoff tells a chat; a chat the band cleared has no kickoff until the watcher's next wake
const SKIP_RULE = /skip actions that need the user's approval \(deploy, publish, send, delete, force-push, production changes\)/
const promptContext = async ($: any) => ((await $.prompt.submit({ text: 'next', origin: { kind: 'composer' } } as any)) as any).context ?? []

test('with A set by an auto command file, each prompt also carries the afk-shutdown skip rule, until A is set on the band', async ($, on) => {
  const { files, clock, toggle, live } = await startAuto($, on)
  files[CMD] = autoCmd(NOW)
  await clock.advance(2000)
  expect(live().autoBy).toBe('afk-shutdown')
  const ctx = await promptContext($)
  expect(ctx.length).toBe(1)
  expect(ctx[0]).toMatch(/nobody is at the keyboard/)
  expect(ctx[0]).toMatch(SKIP_RULE)
  await toggle()
  expect(live().autoBy).toBe('')
  await toggle()
  expect(live().auto).toBe(true)
  expect(live().autoBy).toBe('')
  expect((await promptContext($))[0]).not.toMatch(SKIP_RULE)
})

test('with A set by an auto command file, the continuation after a clear carries the afk-shutdown skip rule', async ($, on) => {
  const { files, ran, clock, submitted, handoffTurn, live } = await startAuto($, on)
  files[CMD] = autoCmd(NOW)
  await clock.advance(2000)
  await handoffTurn('t1', true)
  await clock.advance(6000)
  expect(ran).toContain('clear')
  expect(submitted.find((t) => t.startsWith('Continue from session handoff:'))).toMatch(SKIP_RULE)
  expect(live().autoBy).toBe('afk-shutdown')
})

test('an auto command file of another tool turns A on without the afk-shutdown skip rule', async ($, on) => {
  const { files, clock, live, toasts } = await startAuto($, on)
  files[CMD] = JSON.stringify({ cmd: 'auto', at: NOW })
  await clock.advance(2000)
  expect(live().auto).toBe(true)
  expect(live().autoBy).toBe('')
  expect(toasts).toContain('Autonomous mode on, set from outside: nobody is at the keyboard.')
  expect((await promptContext($))[0]).not.toMatch(SKIP_RULE)
})

test('after a reload, A set by afk-shutdown keeps the skip rule', async ($, on) => {
  const { live } = await startAuto($, on, previous({ auto: true, autoBy: 'afk-shutdown', bg: [] }))
  expect(live().autoBy).toBe('afk-shutdown')
  expect((await promptContext($))[0]).toMatch(SKIP_RULE)
})

test('with A on, handoffs more than 15 minutes apart keep continuing', async ($, on) => {
  const { ran, clock, toggle, handoffTurn, live } = await startAuto($, on)
  await toggle()
  for (const id of ['t1', 't2', 't3', 't4']) {
    await handoffTurn(id, true)
    await clock.advance(8 * 60000)
  }
  expect(ran.filter((c) => c === 'clear').length).toBe(4)
  expect(live().auto).toBe(true)
})

test('with A on, clear and continue waits for running background agents', async ($, on) => {
  const { ran, clock, toggle, handoffTurn, agents } = await startAuto($, on)
  await toggle()
  agents.value = [{ status: 'running' }]
  await handoffTurn('t1', true)
  await clock.advance(6000)
  expect(ran).not.toContain('clear')
  agents.value = []
  await clock.advance(30000)
  expect(ran).toContain('clear')
})

test('with A on, each prompt tells Claude nobody is at the keyboard and questions go back to Claude', async ($, on) => {
  const { toggle } = await startAuto($, on)
  const ask = { tool: 'AskUserQuestion', input: { questions: [] } } as any
  const context = async () => ((await $.prompt.submit({ text: 'next', origin: { kind: 'composer' } } as any)) as any).context ?? []
  expect(await context()).toEqual([])
  expect((await $.tool.call(ask) as any).deny).toBeUndefined()
  await toggle()
  const ctx = await context()
  expect(ctx.length).toBe(1)
  expect(ctx[0]).toMatch(/nobody is at the keyboard/)
  expect((await $.tool.call(ask) as any).deny).toMatch(/recommended option/)
  await toggle()
  expect(await context()).toEqual([])
})

// The compaction handoff: a chat that was compacted often enough hands off to a fresh one, at a breakpoint Claude picks
const DUE = /compacted \d+ times.*clean breakpoint.*session-handoff skill/s

test('the 10th compaction of a chat makes a handoff due and tells Claude, the 9th does not', async ($, on) => {
  const { ran, clock, live, toasts, compactions, told } = await startAuto($, on)
  await compactions(9)
  await clock.advance(100)
  expect(live().compacts).toBe(9)
  expect(live().handoffDue).toBe(false)
  expect(await told()).toEqual([])
  await compactions(1)
  await clock.advance(6000)
  expect(live().compacts).toBe(10)
  expect(live().handoffDue).toBe(true)
  // Claude picks the breakpoint: the band runs no handoff by itself
  expect(ran).not.toContain('session-handoff')
  expect(toasts.some((t) => /^10 compactions in this chat: Claude writes a session handoff at its next clean breakpoint/.test(t))).toBe(true)
  const note = await told()
  expect(note.length).toBe(1)
  expect(note[0]).toMatch(/compacted 10 times/)
  // a general "no handoff for context size" rule must not outweigh what the user turned on
  expect(note[0]).toMatch(/The user set it up with \/session-band compacts/)
  expect(note[0]).toMatch(DUE)
})

test('a due handoff is told on the first tool call of a turn, again after a compaction, with each prompt, and never to a subagent', async ($, on) => {
  const { compactions, told } = await startAuto($, on)
  await $.turn.start({ turnId: 't1' } as any)
  await compactions(10)
  expect(await told('agent-1')).toEqual([])
  expect((await told()).length).toBe(1)
  expect(await told()).toEqual([])
  // a subagent's turn is not a new turn of the chat
  await $.turn.start({ turnId: 'a1', agentId: 'agent-1' } as any)
  expect(await told()).toEqual([])
  await compactions(1)
  expect((await told())[0]).toMatch(/compacted 11 times/)
  await $.turn.complete({ reason: 'answer', answer: 'Step done.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  const ctx = ((await $.prompt.submit({ text: 'next', origin: { kind: 'composer' } } as any)) as any).context ?? []
  expect(ctx.filter((c: string) => DUE.test(c)).length).toBe(1)
  await $.turn.start({ turnId: 't2' } as any)
  expect((await told()).length).toBe(1)
})

for (const via of ['file', 'skill'] as const) {
  test(`a handoff Claude writes ${via === 'file' ? 'to a file' : 'through the skill into its answer'} while one is due is cleared and continued once, without A and without a question`, async ($, on) => {
    const { ran, clock, submitted, handoffTurn, live, called, compactions } = await startAuto($, on)
    await $.turn.start({ turnId: 't1' } as any)
    await compactions(10)
    await clock.advance(100)
    // a turn that ends without a handoff: Claude has not reached its breakpoint yet
    await $.turn.complete({ reason: 'answer', answer: 'Step done.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
    await clock.advance(6000)
    expect(ran).not.toContain('clear')
    expect(live().handoffDue).toBe(true)
    if (via === 'file') await handoffTurn('t2', true)
    else {
      await $.turn.start({ turnId: 't2' } as any)
      await $.tool.call({ tool: 'Skill', skill: 'session-band:session-handoff' } as any)
      await $.turn.complete({ reason: 'answer', answer: '# Session Handoff\n' + 'y'.repeat(300), durationMs: 1, isAborted: false, turnId: 't2' } as any)
    }
    await clock.advance(2999)
    expect(ran).not.toContain('clear')
    await clock.advance(1)
    expect(ran.filter((c) => c === 'clear').length).toBe(1)
    expect(submitted.filter((t) => /^(Continue from|Handoff from my previous) session/.test(t)).length).toBe(1)
    if (via === 'file') expect(submitted).toContain(`Continue from session handoff: read ${HF}, consume it with session-handoff, do not re-explore.`)
    expect(called).not.toContain('AskUserQuestion')
    expect(ran).not.toContain('session-handoff')
    expect(live().auto).toBe(false)
    expect(live().handoffDue).toBe(false)
    // a later handoff made by hand waits for c again
    await handoffTurn('t3', true)
    await clock.advance(6000)
    expect(ran.filter((c) => c === 'clear').length).toBe(1)
  })
}

for (const long of [false, true]) {
  test(`a due handoff written through the chat-only skill is taken from its step when a Stop hook ends the turn on a ${long ? 'long' : 'short'} tail`, async ($, on) => {
    const { ran, clock, live, compactions, request, stepAnswer, submitted } = await startAuto($, on)
    await $.turn.start({ turnId: 't1' } as any)
    await compactions(10)
    await $.tool.call({ tool: 'Skill', skill: 'session-band:session-handoff' } as any)
    stepAnswer.value = '# Session Handoff: the task\n' + 'z'.repeat(300)
    await request()
    // a later step's long text is no handoff either
    stepAnswer.value = long ? 'Both steps are done. '.repeat(20) : 'ok'
    await request()
    const tail = long ? 'wiki: skipped. ' + 'The task is done and count.txt holds 4000. '.repeat(8) : 'wiki: skipped, nothing durable.'
    await $.turn.complete({ reason: 'answer', answer: tail, durationMs: 1, isAborted: false, turnId: 't1' } as any)
    await clock.advance(3000)
    expect(ran.filter((c) => c === 'clear').length).toBe(1)
    expect(submitted.some((t) => t.includes('# Session Handoff: the task'))).toBe(true)
    expect(live().handoffDue).toBe(false)
  })
}

test('a handoff write that was too short to take does not make the next chat\'s handoff clear unasked', async ($, on) => {
  const SHORT = 'D:/p/handoffs/short.md'
  const { ran, clock, sid, conversation, context, request, compactions } = await startAuto($, on, { [SHORT]: 'tiny' })
  await $.turn.start({ turnId: 't1' } as any)
  await compactions(10)
  await $.tool.call({ tool: 'Edit', file_path: SHORT } as any)
  await $.turn.complete({ reason: 'answer', answer: 'Step done.', durationMs: 1, isAborted: false, turnId: 't1' } as any)
  // the user clears the chat by hand, and later asks for a handoff in the new one
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  conversation.value = api('A new chat.')
  context.tokens = undefined
  await request()
  await $.turn.start({ turnId: 't2' } as any)
  await $.tool.call({ tool: 'Skill', skill: 'session-handoff' } as any)
  await $.turn.complete({ reason: 'answer', answer: '# Session Handoff\n' + 'y'.repeat(300), durationMs: 1, isAborted: false, turnId: 't2' } as any)
  await clock.advance(6000)
  expect(ran).not.toContain('clear')
})

test('a due handoff comes back after a mod reload and is told again', async ($, on) => {
  const { live, told } = await startAuto($, on, previous({ compacts: 10, head: headOf(OPENING), handedOff: true, handoffDue: true }))
  expect(live().handoffDue).toBe(true)
  expect((await told())[0]).toMatch(/compacted 10 times/)
})

test('the chat the compaction handoff continues in starts at 0, also when its first request comes before the 2 s tick', async ($, on) => {
  const { ran, clock, live, sid, conversation, context, request, handoffTurn, compactions } = await startAuto($, on)
  await compactions(10)
  await clock.advance(100)
  await handoffTurn('t2', true)
  await clock.advance(3000)
  expect(ran.filter((c) => c === 'clear').length).toBe(1)
  // the band's own resume submit skips its prompt.submit hook: only the request shows the new chat
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  conversation.value = api(`Continue from session handoff: read ${HF}, consume it with session-handoff, do not re-explore.`)
  context.tokens = undefined
  await request()
  await clock.advance(100)
  expect(live('sess-2').compacts).toBe(0)
  expect(live('sess-2').handoffDue).toBe(false)
})

test('a chat kept after its compaction handoff does not hand off again', async ($, on) => {
  const { ran, clock, live, handoffTurn, compactions, told } = await startAuto($, on)
  await compactions(10)
  await clock.advance(100)
  await handoffTurn('t2', true)
  // a message typed before the clear makes the handoff out of date: the chat goes on
  const ctx = ((await $.prompt.submit({ text: 'keep going here', origin: { kind: 'composer' } } as any)) as any).context ?? []
  expect(ctx.some((c: string) => DUE.test(c))).toBe(false)
  await clock.advance(6000)
  expect(ran).not.toContain('clear')
  await compactions(2)
  await clock.advance(100)
  expect(live().compacts).toBe(12)
  expect(live().handoffDue).toBe(false)
  expect(await told()).toEqual([])
})

test('a handoff waiting for c holds the compaction handoff back', async ($, on) => {
  const { ran, clock, live, handoffTurn, compactions, told } = await startAuto($, on)
  await $.command.run({ command: 'session-band', args: 'handoff' } as any)
  await clock.advance(100)
  await handoffTurn('t1', true)
  await clock.advance(6000)
  await compactions(10)
  await clock.advance(6000)
  expect(ran.filter((c) => c === 'session-handoff').length).toBe(1)
  expect(ran).not.toContain('clear')
  expect(live().handoffDue).toBe(false)
  expect(await told()).toEqual([])
})

for (const manualFirst of [false, true]) {
  test(`a manual handoff typed ${manualFirst ? 'just before' : 'just after'} the compaction handoff is due runs once and asks before clearing`, async ($, on) => {
    const { ran, clock, handoffTurn, compactions } = await startAuto($, on)
    const manual = () => $.command.run({ command: 'session-band', args: 'handoff' } as any)
    if (manualFirst) await manual()
    await compactions(10)
    if (!manualFirst) await manual()
    await clock.advance(100)
    expect(ran.filter((c) => c === 'session-handoff').length).toBe(1)
    await handoffTurn('t2', true)
    await clock.advance(6000)
    expect(ran).not.toContain('clear')
  })
}

test('a compaction counts at the main conversation\'s next request, not at a subagent\'s', async ($, on) => {
  const { ran, clock, live, request, compact, compactions } = await startAuto($, on)
  await compactions(9)
  await request()
  compact()
  await request(40000, 'agent-1')
  await clock.advance(100)
  expect(live().compacts).toBe(9)
  expect(live().handoffDue).toBe(false)
  await request()
  await request()
  await clock.advance(100)
  expect(live().compacts).toBe(10)
  expect(live().handoffDue).toBe(true)
})

for (const ended of [false, true]) {
  test(`the compaction count comes back after ${ended ? 'the chat is reopened in a new process' : 'a mod reload'}`, async ($, on) => {
    const { clock, live, request, compactions } = await startAuto($, on, previous({ compacts: 9, head: headOf(OPENING), ended }))
    expect(live().compacts).toBe(9)
    await request()
    await clock.advance(100)
    expect(live().compacts).toBe(9)
    await compactions(1)
    await clock.advance(100)
    expect(live().compacts).toBe(10)
    expect(live().handoffDue).toBe(true)
  })
}

test('a compaction while the band was not loaded counts at the chat\'s first request', async ($, on) => {
  const { clock, live, request } = await startAuto($, on, previous({ compacts: 9, head: headOf(OPENING), ended: true }), summary(1))
  await request()
  await clock.advance(100)
  expect(live().compacts).toBe(10)
  expect(live().handoffDue).toBe(true)
})

test('a chat the band has no record for counts from its first request on', async ($, on) => {
  const { clock, live, request, compactions } = await startAuto($, on, {}, summary(0))
  await request()
  await clock.advance(100)
  expect(live().compacts).toBe(0)
  expect(live().head).toBe(headOf(summary(0)))
  await compactions(1)
  await clock.advance(100)
  expect(live().compacts).toBe(1)
  expect(live().handoffDue).toBe(false)
})

test('the chat after /clear starts its compaction count at 0', async ($, on) => {
  const { clock, live, sid, conversation, context, request, compactions } = await startAuto($, on)
  await compactions(9)
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as any)
  sid.value = 'sess-2'
  conversation.value = api('A new chat.')
  context.tokens = undefined
  await clock.advance(2000)
  await request()
  await clock.advance(31000)
  expect(live('sess-2').compacts).toBe(0)
  await compactions(1)
  await clock.advance(100)
  expect(live('sess-2').compacts).toBe(1)
  expect(live('sess-2').handoffDue).toBe(false)
})

test('/session-band compacts sets at how many compactions the handoff is due, and off turns it off', async ($, on) => {
  const { clock, live, compactions, told } = await startAuto($, on)
  const run = async (args: string) => ((await $.command.run({ command: 'session-band', args } as any)) as any).text
  expect(await run('')).toMatch(/Compactions in this chat: 0\. At 10 Claude writes a session handoff at its next clean breakpoint, then the band clears and continues\. Change: \/session-band compacts <n\|off>\./)
  expect(await run('compacts off')).toMatch(/Compactions in this chat: 0\. No handoff by count\. Turn on: \/session-band compacts 10\./)
  await compactions(10)
  await clock.advance(100)
  expect(live().handoffDue).toBe(false)
  expect(await run('compacts 12')).toMatch(/Compactions in this chat: 10\. At 12 Claude writes/)
  await compactions(1)
  await clock.advance(100)
  expect(live().handoffDue).toBe(false)
  await compactions(1)
  await clock.advance(100)
  expect(live().handoffDue).toBe(true)
  expect(await run('')).toMatch(/Compactions in this chat: 12\. A handoff is due: Claude was told to write it at its next clean breakpoint\./)
  // off also stops telling Claude about a handoff already due
  await run('compacts off')
  expect(await told()).toEqual([])
})

test('/session-band toasts off mutes the band\'s toasts, and /session-band toasts on brings them back', async ($, on) => {
  const { toggle, toasts } = await startAuto($, on)
  expect(((await $.command.run({ command: 'session-band', args: 'toasts off' } as any)) as any).text).toMatch(/Toasts: off /)
  const before = toasts.length
  await toggle()
  expect(toasts.length).toBe(before)
  await $.command.run({ command: 'session-band', args: 'toasts on' } as any)
  await toggle()
  expect(toasts.slice(before)).toEqual(['Autonomous mode off.'])
})

test('/session-band names notifications in its description and starts its hint with toasts', async ($, on) => {
  const specs: any[] = []
  await start($, on, (on) => { on('command.register', (_: any, e: any) => { specs.push(e); return { value: { command: e.name } } }) })
  const spec = specs.find((s) => s.name === 'session-band')
  expect(spec.description).toMatch(/notifications/)
  expect(spec.argumentHint).toMatch(/^\[toasts on\|off\]/)
})

test('/session-band status says how to turn the notification toasts off and the alerts on', async ($, on) => {
  await start($, on)
  const text = ((await $.command.run({ command: 'session-band', args: '' } as any)) as any).text
  expect(text).toMatch(/Toasts: on .*Turn off: \/session-band toasts off\./)
  expect(text).toMatch(/Alerts: off .*Turn on: \/session-band alerts on\./)
  const off = ((await $.command.run({ command: 'session-band', args: 'toasts off' } as any)) as any).text
  expect(off).toMatch(/Toasts: off .*Turn on: \/session-band toasts on\./)
})

test('typing /session-band and a letter suggests the subcommands with what they do', () => {
  const at = (text: string) => commandSuggestions(text, text.length, 'session-band')
  expect(at('/session-band t').map((s) => s.text)).toEqual(['toasts off', 'toasts on', 'ttl auto', 'ttl 5', 'ttl 60'])
  expect(at('/session-band t')[0]!.description).toMatch(/Mute every band notification/)
  expect(at('/session-band toasts o').map((s) => s.text)).toEqual(['off', 'on'])
  expect(at('/session-band ttl ').length).toBe(0)
  expect(at('/session-band ttl 6').map((s) => s.text)).toEqual(['60'])
  expect(at('/session-band k').map((s) => s.text)).toEqual(['keepwarm', 'keepwarm off'])
  expect(at('/session-band c').map((s) => s.text)).toEqual(['compacts 10', 'compacts off'])
  expect(at('/session-band compacts o').map((s) => s.text)).toEqual(['off'])
  expect(at('/session-band toasts off x')).toEqual([])
  expect(at('/session-band')).toEqual([])
  expect(at('/other t')).toEqual([])
  expect(at('/session-band board').map((s) => s.text)).toEqual([])
  expect(commandSuggestions('/ck-session-band a', 18, 'ck-session-band').map((s) => s.text)).toEqual(['alerts on', 'alerts off'])
})

test('/session-band runs status, board and handoff as subcommands, and the old /cache is gone', async ($, on) => {
  const { clock, ran } = await start($, on, (on) => { on('session.surface', () => ({ value: null })) })
  const run = async (command: string, args: string) => ((await $.command.run({ command, args } as any)) as any) || {}
  const status = await run('session-band', '')
  expect(status.text).toMatch(/Toasts: on /)
  expect(status.text).toMatch(/\/session-band toasts \[on\|off\]/)
  expect(status.text).toMatch(/\/session-band board/)
  expect((await run('session-band', 'board')).text).toMatch(/^Sessions on this machine:/)
  expect((await run('session-band', 'handoff continue')).text).toBe('No handoff ready yet. Type /session-band handoff to make one.')
  expect((await run('session-band', 'handoff')).text).toMatch(/^Running the session handoff/)
  await clock.advance(100)
  expect(ran).toContain('session-handoff')
  expect((await run('session-band', 'nonsense')).text).toMatch(/Toasts: on /)
  expect((await run('cache', 'toasts off')).text).toBeUndefined()
  expect((await run('session-band', '')).text).toMatch(/Toasts: on /)
})

test('the A button is highlighted while on and explains itself on hover', async ($, on) => {
  const { band, toggle, all, toasts } = await startAuto($, on)
  const look = async (surface: 'terminal' | 'desktop') => {
    const { ui, drawn } = await band(surface)
    const button = drawn.find((n) => n.type === 'Button' && n.props.key === 'auto')
    const help = drawn.find((n) => n.type === 'Box' && n.hover?.scope === 'ck-auto' && n.hover?.display === 'flex')
    await ui.unmount()
    return { button, keys: drawn.filter((n) => n.type === 'Button').map((n) => n.props.key), help: linesOf(help).join('\n') }
  }
  for (const surface of ['terminal', 'desktop'] as const) {
    const off = await look(surface)
    expect(off.button.props.label).toBe('A')
    // the last Button on the band row: the right end
    expect(off.keys.at(-1)).toBe('auto')
    expect(off.button.hover?.scope).toBe('ck-auto')
    expect(off.button.props.plain).toBeUndefined()
    expect(off.button.props.variant).toBe('secondary')
    expect(off.button.props.dimColor).toBe(true)
    expect(off.help).toMatch(/^A = autonomous mode\noff\n/)
  }
  await toggle()
  expect(toasts.some((t) => /^Autonomous mode on/.test(t))).toBe(true)
  for (const surface of ['terminal', 'desktop'] as const) {
    const lit = await look(surface)
    expect(lit.button.props.variant).toBe('primary')
    expect(lit.button.props.dimColor).toBe(false)
    expect(lit.help).toMatch(/^A = autonomous mode\non\n/)
  }
})
