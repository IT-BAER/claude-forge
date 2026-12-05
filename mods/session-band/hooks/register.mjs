// Session Band (fork of Cache Keeper by Nate Herk): watches this session's prompt cache, keeps big caches warm on
// request, refuses a cold send without asking first, and shows every local
// session on one board (/session-band board).
//
// Why: each request re-reads the whole context. From the cache that costs about
// a tenth of normal input. Once the cache expires (1 hour idle on a subscription,
// 5 minutes on the default API TTL), the next message writes the whole context
// again at 1.25x to 2x input. A cache read also restarts the timer, so a tiny
// ping before expiry costs a fraction of a rewrite.

import { rewriteCost, requestCost, totalInput, cachedShare, priceFor } from './pricing.mjs'
import { tokens, usd, minutes, clock, clip, basename, pad } from './fmt.mjs'
import { makeMasker } from './privacy.mjs'

const MIN = 60000
const HEARTBEAT_EVERY = 30000
const OUTSIDE_EVERY = 2000 // command files and handoff state for the VS Code extension
const TAIL_READ = 1024 * 1024 // one range of the transcript read back from its end
const PANE = 'cache-board'

// This session
const S = {
  id: '',
  cwd: '',
  label: '',
  model: '',
  lastActivity: 0, // last main-loop request or keep-warm ping that touched the cache
  lastSeen: 0, // lastActivity as this chat's live file held it when the process entered the chat
  ctx: 0,
  window: 0,
  costUsd: 0,
  ttlMin: 60,
  ttlSource: 'default',
  coldRestarts: [],
  working: false,
  turnId: '', // the main loop's running (or last) turn
  waitingSince: 0,
  waitingFor: '',
  tool: '',
  lastTurnEnd: 0,
  keepWarm: false,
  keepWarmUntil: 0,
  pings: 0,
  pingUsd: 0,
  lastPingAt: 0,
  warnedFor: 0,
  agentsRunning: 0,
  rateLimits: [],
  compacts: 0, // compactions of this chat's main conversation
  head: '', // headOf the conversation's first message, which a compaction replaces
  handedOff: false, // the compaction handoff was due for this chat: it is due once per chat
  handoffDue: false, // Claude is told to write the compaction handoff at its next clean breakpoint
}

// compactHandoff: at that many compactions of one chat the band hands off, clears and continues; 0 is never
const settings = { bigTokens: 150000, guard: true, ttlMin: 0, alerts: false, toasts: true, keepWarmHours: 4, compactHandoff: 10 }
const names = { cmd: 'session-band' }

let now = 0
let home = ''
let claudeDir = './.claude' // CLAUDE_CONFIG_DIR, else ~/.claude: one profile's data per account
let lastHeartbeat = 0
let rec = { on: false, strict: false }
let mask = (s) => s
let fleet = [] // heartbeats of every session, this one included
const alerted = new Map() // sessionId -> state or warning key already announced
let paneOpen = false
let rowAbove = false // another mod's row is stacked above the band's
let lastStepTotal = 0 // the previous main-loop request's input; a drop below 60 % is a compaction or /clear
let modelLimits = [] // per-model weekly windows (Fable, ...) from the usage endpoint
let usageAskedAt = -Infinity
let handoffPending = false
let lastLiveHandoff = '' // handoff state in the last live file
let lastCommandAt = 0 // newest command file already taken
let outsideBusy = false
let endedId = '' // the chat session.end closed: never written as live again

// The handoff flow. When /session-handoff runs (the band's button, /session-band handoff, a
// typed command, or Claude calling the skill), the answer of the turn it starts
// is captured and saved to a file. "clear and continue" then runs /clear and
// sends the handoff as the fresh chat's first prompt.
const HANDOFF_SKILL = /(^|:)session-handoff$/
const H = {
  armed: false,
  notTurn: '', // a turn already running when the handoff was queued: not the handoff's
  askAfter: false, // once the handoff is in: true asks "clear and continue?" (/session-band handoff), 'continue' does it unasked (the compaction handoff)
  text: '',
  stepText: '', // the handoff turn's last answer text of handoff length: a Stop hook can end the turn on a short tail
  path: '',
  file: '', // a handoff file Claude wrote with Write/Edit this turn (no button, no command)
  lastFile: '', // the last handoff file written this session: the fallback when a handoff turn ends on a short answer
  fromFile: false, // H.text came from that file: the fresh chat reads it by path
  continuing: false,
  resuming: false, // the last prompt was a resume line: its skill call consumes, not creates
  announce: false, // a handoff file caught mid-turn: its toast waits for the turn end
}
// Clear and continue is offered only once Claude has stopped working
const ready = () => !!H.text && !S.working
const RESUME_LINE = /^\s*Continue from session handoff:/i

// Autonomous mode (the band's A): each ready handoff is cleared and continued
// without you, until a turn ends without one. Lasts for this process; a mod reload takes it back from the live file.
let auto = false
let afkEndTurn = '' // the chat's turn whose own request ended with the afk-shutdown end line
const AUTO_GRACE = 3000 // after the turn end: turn.complete is still taking the handoff file
const AUTO_PROMPT = 'Autonomous mode is on: nobody is at the keyboard. Do not ask the user or wait for approval, "proceed" or "go". Where you would ask or offer a choice, decide with your own recommendation and continue.'
const AUTO_ASK = 'Autonomous mode is on and nobody can answer. Pick your recommended option for each question and continue.'
// A set by the afk-shutdown watcher: a chat the band cleared has no kickoff until the watcher's next wake, so its limit rides here
let autoBy = ''
const AFK_RULE = "Set by afk-shutdown: skip actions that need the user's approval (deploy, publish, send, delete, force-push, production changes) unless the user already approved them, and record each skipped one as an open step."
const autoPrompt = () => (autoBy ? `${AUTO_PROMPT} ${AFK_RULE}` : AUTO_PROMPT)
// Per-prompt context: the built-in cc-plugin-sec-default skips prompt.compose for installed mods
function withNotes(e) {
  const notes = [...(auto ? [autoPrompt()] : []), ...(dueNow() ? [dueNote()] : [])]
  return notes.length ? { ...e, context: [...(e.context ?? []), ...notes] } : e
}
// Every band toast; /session-band toasts off mutes them all, errors included (the band still shows the state)
function toast($, text, opts) {
  if (settings.toasts) $.ui.toast(text, opts)
}
// Loop stop: the third ready handoff within 15 minutes turns A off instead of continuing
const AUTO_LOOP = 3
const AUTO_LOOP_MS = 15 * 60000
let autoRuns = [] // when A cleared and continued, newest last
// The afk-shutdown watcher counts a session finished by this last answer line; continuing would start new work
const AFK_END = /\n?\s*\[afk-shutdown\] (?:DONE|BLOCKED) handoff=\S+[^\n]*\s*$/
// Background shells and desktop side sessions: a turn that waits for one does not end the loop. An id goes
// when a turn starts with its notification or report, or after AUTO_BG_MS (one read inside a busy turn goes unseen).
const AUTO_BG_MS = 2 * 3600000
const BG_STARTED = /(?:running in background with ID: |moved to the background \(ID: )(\w+)|(?:Started session "[^"]*" \(session_id: |delivered to session |queued for session )(local_[\w-]+)/
const SIDE_DONE = /\((local_[\w-]+)\) finished a turn/g
const bgShells = new Map() // task or session id -> started at

async function setAuto($, on, why, by = '') {
  auto = on
  autoBy = on ? by : ''
  autoRuns = []
  if (why) toast($, why, { timeoutMs: 10000 })
  $.ui.invalidate('ui.render')
  await heartbeat($, true)
}

// A already on keeps its loop-stop count and only takes the afk-shutdown rule. A waiting handoff,
// also during a running turn, would be cleared at the next idle moment: A stays off.
async function autoFromOutside($, by) {
  const afk = by === 'afk-shutdown'
  if (auto) {
    if (!afk || autoBy) return
    autoBy = by
    return heartbeat($, true)
  }
  if (H.text && !H.continuing) return
  await setAuto($, true, `Autonomous mode on, set ${afk ? 'by afk-shutdown' : 'from outside'}: nobody is at the keyboard.`, afk ? by : '')
}

// A mod reload starts the module over mid-chat: A and the background shells come back from the
// chat's live file. A file marked ended belongs to a chat this or an earlier process closed.
async function restoreAuto($) {
  try {
    const path = outsidePath('live', S.id)
    if (!(await $.fs.exists(path))) return
    const live = JSON.parse(await $.fs.read(path))
    if (!live || live.ended) return
    auto = !!live.auto
    autoBy = auto && live.autoBy === 'afk-shutdown' ? live.autoBy : ''
    for (const [id, at] of Array.isArray(live.bg) ? live.bg : []) if (now - at < AUTO_BG_MS) bgShells.set(id, at)
  } catch {
    // no readable record: A stays off
  }
}

function waitsForWork() {
  for (const [id, at] of bgShells) if (now - at >= AUTO_BG_MS) bgShells.delete(id)
  return S.agentsRunning > 0 || bgShells.size > 0
}

async function autoStep($) {
  if (!auto || !ready() || H.continuing || handoffPending || S.waitingSince || S.agentsRunning) return
  if (now - S.lastTurnEnd < AUTO_GRACE) return
  autoRuns = autoRuns.filter((t) => now - t < AUTO_LOOP_MS)
  if (autoRuns.length >= AUTO_LOOP - 1) return setAuto($, false, `Autonomous mode off: ${AUTO_LOOP} handoffs in ${AUTO_LOOP_MS / 60000} minutes, possible loop. The handoff waits for c.`)
  autoRuns.push(now)
  await clearAndContinue($)
  // /clear refused: stop instead of retrying every few seconds
  if (H.text) await setAuto($, false, 'Autonomous mode off: clear and continue failed.')
}

// session-handoff.md, restart-packet.md, suffixed names (session-handoff-pve.md), or any .md under /handoffs/
const HANDOFF_FILE = /[^"'\s]*(?:(?:session-handoff|restart-packet)[^"'\s/]*\.md|\/handoffs\/[^"'\s]*\.md)/

// A shell path as an absolute one: Git Bash /d/x is D:/x, ~ is home, relative is under dir
function shellPath(p, dir) {
  p = p.replace(/\\/g, '/').replace(/^\/([a-z])\//i, (_, d) => d.toUpperCase() + ':/')
  if (p.startsWith('~/')) return home.replace(/\\/g, '/') + p.slice(1)
  if (/^[a-z]:\//i.test(p) || p.startsWith('/')) return p
  return `${dir.replace(/\\/g, '/').replace(/\/$/, '')}/${p.replace(/^\.\//, '')}`
}

const SHELL_WRITE = />>?|\btee\b|\bsed\s+-i|\b(?:Set|Add)-Content\b|\bOut-File\b/i
const SHELL_CD = /^\s*(?:cd|Set-Location)\s+['"]?([^'"\s]+)['"]?\s*$/i

// The handoff file a Bash or PowerShell command writes: a path after >, tee, sed -i,
// Set-Content, Add-Content or Out-File in one command step. shortcut: no quote-aware splitting.
function shellHandoffWrite(command) {
  let dir = S.cwd
  for (const step of command.split(/&&|\|\|?|;|\n/)) {
    const cd = SHELL_CD.exec(step)
    if (cd) {
      dir = shellPath(cd[1], dir)
      continue
    }
    const w = SHELL_WRITE.exec(step)
    const m = w && HANDOFF_FILE.exec(step.slice(w.index + w[0].length).replace(/\\/g, '/'))
    if (m) return shellPath(m[0], dir)
  }
  return ''
}

// Notes a write to a handoff file; true when the write was one
function noteHandoffFile(e) {
  if (e.tool === 'Bash' || e.tool === 'PowerShell') {
    const path = shellHandoffWrite(String((e.input && e.input.command) || e.command || ''))
    if (path) H.file = H.lastFile = path
    return !!path
  }
  if (e.tool !== 'Write' && e.tool !== 'Edit') return false
  let raw = ''
  try {
    raw = JSON.stringify(e.input || e.args || e.params || e)
  } catch {
    return false
  }
  const m = HANDOFF_FILE.exec(raw.replace(/\\\\/g, '/'))
  if (m) H.file = H.lastFile = m[0]
  return !!m
}

// The handoff file an answer offers again after a later message made it out of date:
// "Continue from session handoff: read <path>"
const OFFERED = /Continue from session handoff:\s*read\s+`?([^`"'\s,]+\.md)/i
function offeredHandoff(answer) {
  const m = OFFERED.exec(String(answer || ''))
  return m && HANDOFF_FILE.test(m[1].replace(/\\/g, '/')) ? shellPath(m[1], S.cwd) : ''
}

// A header status other than active (consumed) retires a handoff file.
// Free-hand handoffs often lack the skill's <!-- handoff: --> header.
function retired(text) {
  const status = /status:\s*(\w+)/i.exec(text.split('\n', 3).join('\n'))
  return !!status && status[1].toLowerCase() !== 'active'
}

async function fileRetired($, path) {
  try {
    return !(await $.fs.exists(path)) || retired(await $.fs.read(path))
  } catch {
    return false
  }
}

// A handoff file becomes the ready handoff unless its header retires it.
// early: right after the write, mid-turn; the turn end checks the file again.
async function captureHandoffFile($, path = H.file, early = false) {
  if (!early) H.file = ''
  try {
    if (!path || !(await $.fs.exists(path))) return false
    const text = (await $.fs.read(path)).replace(/^﻿/, '').trim()
    if (text.length < 200 || retired(text)) return false
    const known = H.fromFile && H.path === path && H.text === text
    H.text = text
    H.path = path
    H.fromFile = true
    if (!known) H.announce = true
    if (early) {
      $.ui.invalidate('ui.render')
      return true
    }
    if (H.announce) toast($, `Handoff file written: ${path}. Press c on the band or type /${names.cmd} handoff continue to clear and continue.`, { timeoutMs: 15000 })
    H.announce = false
    const askAfter = H.askAfter
    H.armed = false
    H.notTurn = ''
    H.askAfter = false
    afterHandoff($, askAfter)
    return true
  } catch {
    return false
  }
}

function armHandoff(insideTurn) {
  H.armed = true
  H.notTurn = insideTurn ? '' : S.working ? S.turnId : ''
  H.stepText = ''
}

// The handoff without any preamble Claude put before its heading
function handoffBody(answer) {
  const text = String(answer || '').trim()
  const i = text.indexOf('# Session Handoff')
  return i > 0 ? text.slice(i) : text
}
// The handoff among a turn's texts: one with the skill's heading first, else the first long enough
const pickHandoff = (...texts) => texts.find((t) => t.length >= 200 && t.startsWith('# Session Handoff')) || texts.find((t) => t.length >= 200) || ''

function fileStamp(ms) {
  const d = new Date(ms)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`
}

async function saveHandoff($, text) {
  const project = basename(S.cwd).replace(/[^A-Za-z0-9-]+/g, '-') || 'session'
  const path = `${claudeDir}/mods-data/session-band/handoffs/${fileStamp(now)}-${project}-${S.id.slice(0, 8)}.md`.replace(/\\/g, '/')
  await $.fs.write(path, text + '\n')
  return path
}

async function captureHandoff($, e) {
  H.armed = false
  H.notTurn = ''
  const askAfter = H.askAfter
  H.askAfter = false
  const body = e.reason !== 'answer' ? '' : pickHandoff(handoffBody(e.answer), H.stepText)
  H.stepText = ''
  if (body.length < 200) {
    // A Stop hook can end the turn on a short tail; the skill's file still holds the handoff
    H.askAfter = askAfter
    if (await captureHandoffFile($, H.lastFile)) return
    H.askAfter = false
    toast($, 'The handoff turn ended without a handoff, so nothing was saved.', { timeoutMs: 8000 })
    return
  }
  H.text = body
  try {
    H.path = await saveHandoff($, body)
  } catch {
    H.path = ''
  }
  const saved = H.path ? `Handoff saved to ${H.path}.` : 'Handoff captured (the backup file could not be written).'
  toast($, `${saved} Press c on the band or type /${names.cmd} handoff continue to clear and continue.`, { timeoutMs: 15000 })
  afterHandoff($, askAfter)
}

// Every compaction loses detail: a chat compacted compactHandoff times goes on in a fresh one.
// No compaction event reaches an installed mod here (session.compact, classic.PreCompact, classic.PostCompact,
// session.append's compact_boundary row), and $.fs.read reads whole files of at most 4 MiB. So the band compares
// the first message of the conversation as requests carry it: a compaction replaces it with its summary.
export function headOf(messages) {
  const first = (messages && messages[0] && messages[0].content) || []
  const text = first.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  let h = 0x811c9dc5 // FNV-1a
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return text ? `${text.length}:${(h >>> 0).toString(36)}` : ''
}

// The live context's tokens: absent before the first response of a fresh chat or of one just compacted
async function liveTokens($) {
  try {
    return (await $.session.usage()).context.tokens
  } catch {
    return 0
  }
}

// Runs after a main-loop request that started with no live context tokens. A chat the band has no first
// message for starts counting from the one it has now.
async function noteCompaction($) {
  // the band's own resume submit skips its prompt.submit hook: this request may be the new chat's first sign
  await followSessionId($)
  if (!S.id) return
  const id = S.id
  let messages = []
  try {
    messages = await $.session.messages({ as: 'api' })
  } catch {
    return
  }
  const head = headOf(messages)
  if (!head || head === S.head || S.id !== id) return
  const known = Boolean(S.head)
  S.head = head
  if (known) S.compacts += 1
  // once per chat, and not over a handoff that is queued or waits for c
  const handOff = known && settings.compactHandoff > 0 && S.compacts >= settings.compactHandoff && !S.handedOff && !H.text && !H.armed && !handoffPending
  if (handOff) S.handedOff = S.handoffDue = true
  try {
    await heartbeat($, true)
  } catch {
    // the request is done: a failed status write must not fail its hook
  }
  if (handOff) toast($, `${S.compacts} compactions in this chat: Claude writes a session handoff at its next clean breakpoint, then the band clears and continues in a fresh chat.`, { timeoutMs: 15000 })
}

// The compaction handoff is not forced mid-work: Claude reads that it is due with its prompts and tool
// results, and writes it once nothing is half done. Not while another handoff is queued, written or ready.
const dueNow = () => S.handoffDue && settings.compactHandoff > 0 && !H.text && !H.armed && !handoffPending && !H.continuing
let dueTold = '' // the turn and compaction count a tool result last told it for: once each
function dueNote() {
  return `session-band: this chat was compacted ${S.compacts} times, and each compaction drops detail. The user set it up with /${names.cmd} compacts that such a chat goes on in a fresh chat from a session handoff that you write at the next clean breakpoint. Do not break off work for it: first finish the current step and check it, leave no edit half done, and let every command, background task and subagent you started finish. Then use the session-handoff skill and put everything a fresh session needs into the handoff: the goal and the user's exact requests, decisions and their reasons, what changed and how it was verified (files, commits, results), the open steps in order, and the paths, commands and IDs they need. Then end your turn: the band clears this chat and continues from the handoff.`
}

// What follows a captured handoff. Off the hook: the turn is ending, and a dialog would hold it open.
// One asked for (by you, or by the due compaction handoff) settles the due one.
function afterHandoff($, askAfter) {
  if (askAfter) S.handoffDue = false
  if (askAfter === 'continue') $.clock.after(AUTO_GRACE, () => continueOnce($).catch(() => {}))
  else if (askAfter) $.clock.after(300, () => offerContinue($).catch(() => {}))
}

// The compaction handoff clears and continues once, without A. It waits out a turn, a question and
// background agents, and stops when the handoff is gone (a new message made it out of date).
async function continueOnce($) {
  now = await $.clock.now()
  if (!H.text || H.continuing) return
  if (S.working || S.waitingSince || S.agentsRunning) return void $.clock.after(AUTO_GRACE, () => continueOnce($).catch(() => {}))
  await clearAndContinue($)
}

async function offerContinue($) {
  if (!H.text || auto) return
  let answer = ''
  try {
    answer = await $.ui.ask('Handoff saved. Clear this chat and continue with it in a fresh context?', ['Clear and continue', 'Keep this chat'])
  } catch {
    return // dismissed: the band button and /session-band handoff continue still work
  }
  if (answer === 'Clear and continue') await clearAndContinue($)
}

function continuationPrompt() {
  if (H.fromFile) return `Continue from session handoff: read ${H.path}, consume it with session-handoff, do not re-explore.`
  const where = H.path ? ` (saved at ${H.path})` : ''
  return `Handoff from my previous session${where}:\n\n${H.text}`
}

async function clearAndContinue($) {
  if (H.continuing) return
  if (!H.text) {
    toast($, `No handoff ready. Press h on the band or type /${names.cmd} handoff first.`, { timeoutMs: 8000 })
    return
  }
  if (S.working) {
    toast($, 'Claude is still working. Clear and continue once this turn ends.', { timeoutMs: 8000 })
    return
  }
  // our own submit skips our prompt.submit hook, so the A text rides in the prompt
  const text = auto ? `${continuationPrompt()}\n\n${autoPrompt()}` : continuationPrompt()
  const path = H.path
  H.continuing = true
  $.ui.invalidate('ui.render')
  try {
    await $.command.run({ command: 'clear', args: '' })
  } catch (err) {
    H.continuing = false
    $.ui.invalidate('ui.render')
    toast($, 'Could not run /clear: ' + clip(String((err && err.message) || err), 100) + (path ? ` The handoff is saved at ${path}.` : ''), { timeoutMs: 10000 })
    return
  }
  H.text = ''
  H.path = ''
  H.fromFile = false
  // our own prompt.submit hook never sees this submission
  H.resuming = true
  try {
    await $.prompt.submit({ text, asUser: true })
  } catch {
    // Not sent: leave it in the prompt box for one Enter
    let filled = false
    try {
      filled = !!(await $.prompt.fill({ text })).isFilled
    } catch {
      filled = false
    }
    toast($, filled ? 'Cleared. The handoff is in the prompt box: press Enter to send it.' : `Cleared, but the handoff could not be sent.${path ? ` It's saved at ${path}.` : ''}`, { timeoutMs: 10000 })
  } finally {
    H.continuing = false
    $.ui.invalidate('ui.render')
  }
}

// Runs the /session-handoff skill as if you typed it. The engine queues it
// until Claude finishes the current turn. askAfter: H.askAfter for the handoff it makes.
async function runHandoff($, askAfter = false) {
  if (handoffPending || H.armed) {
    // one handoff for both: a question asked for wins over the compaction handoff's clear without one
    if (askAfter === true) H.askAfter = true
    toast($, 'Session handoff is already queued.')
    return
  }
  H.askAfter = askAfter
  try {
    const commands = await $.command.list()
    const cmd = commands.find((c) => c.name === 'session-handoff') || commands.find((c) => HANDOFF_SKILL.test(c.name))
    if (!cmd) {
      H.askAfter = false
      toast($, 'No /session-handoff skill in this session.', { timeoutMs: 8000 })
      return
    }
    handoffPending = true
    armHandoff(false)
    $.ui.invalidate('ui.render')
    toast($, S.working ? 'Session handoff queued: it runs when Claude finishes this turn.' : 'Running /session-handoff.')
    await $.command.run({ command: cmd.name, args: '' })
  } catch (err) {
    H.armed = false
    H.askAfter = false
    toast($, 'Could not start /session-handoff: ' + clip(String((err && err.message) || err), 100), { timeoutMs: 8000 })
  } finally {
    handoffPending = false
    $.ui.invalidate('ui.render')
  }
}

function ttlMin() {
  return settings.ttlMin || S.ttlMin
}

// Plan limit windows as the API reports them: five_hour, seven_day, spend_limit;
// a per-model weekly window takes its model's initial ("fw" for Fable)
const LIMIT_LABEL = { five_hour: '5h', seven_day: 'w', spend_limit: 'spend' }
const limitLabel = (l) => LIMIT_LABEL[l.kind] || (l.model ? `${l.model[0].toLowerCase()}w` : l.kind)
const LIMIT_NAME = { five_hour: '5-hour window', seven_day: 'weekly, all models', spend_limit: 'spend limit' }
const limitName = (l) => LIMIT_NAME[l.kind] || (l.model ? `weekly, ${l.model} only` : '')

function limitsText(limits, sep = ' · ') {
  return limits.map((l) => `${limitLabel(l)} ${Math.round(l.percentUsed)}%`).join(sep)
}

// A weekly window's budget up to the end of today: day n of 7, counted from its reset, allows n/7 of it.
// null for the 5-hour and spend windows, and for a weekly window without a reset time.
const DAY = 24 * 60 * MIN
function weekBudget(l, at) {
  if ((l.kind !== 'seven_day' && !l.model) || !l.resetsAt) return null
  const daysLeft = Math.min(6, Math.max(0, Math.floor((Date.parse(l.resetsAt) - at) / DAY)))
  return ((7 - daysLeft) / 7) * 100
}

// Red at today's budget, yellow at 80 % of it; without a budget red at 95 %, yellow at 80 %
function limitColor(l, at) {
  const used = l.percentUsed || 0
  const budget = weekBudget(l, at)
  const [red, yellow] = budget === null ? [95, 80] : [budget, 0.8 * budget]
  return used >= red ? 'red' : used >= yellow ? 'yellow' : null
}

// One hover help line per window, as strings and Text props: "5h 5-hour window · resets 1:50pm in 2h15m",
// a weekly one ending "· budget today 57.1%", the figure in the window's colour
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function resetsLines(limits, at) {
  return limits.map((l) => {
    const line = [{ bold: true, children: [limitLabel(l)] }]
    const name = limitName(l)
    if (!l.resetsAt) return name ? [...line, { dimColor: true, children: [` ${name}`] }] : line
    const t = Date.parse(l.resetsAt)
    const left = t - at
    const day = left >= DAY ? DAYS[new Date(t).getDay()] + ' ' : ''
    const span = left <= 0 ? 'due' : left >= DAY ? `in ${Math.floor(left / DAY)}d${Math.floor((left % DAY) / (60 * MIN))}h` : `in ${minutes(left)}`
    line.push({ dimColor: true, children: [` ${name ? name + ' · ' : ''}resets `] }, { bold: true, children: [day + clock(t)] }, ' ', { color: 'claude', children: [span] })
    const budget = weekBudget(l, at)
    if (budget === null) return line
    const color = limitColor(l, at)
    const figure = `${+budget.toFixed(1)}%`
    return [...line, { dimColor: true, children: [' · budget today '] }, color ? { color, children: [figure] } : figure]
  })
}

function allLimits() {
  return [...S.rateLimits, ...modelLimits]
}

// The engine hands mods only five_hour, seven_day and spend_limit; per-model
// weekly windows are rows of kind weekly_scoped in the usage endpoint's limits[].
// Undocumented: a changed shape or failed request leaves the last rows.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const USAGE_EVERY = 5 * MIN

async function refreshModelLimits($) {
  if (now - usageAskedAt < USAGE_EVERY) return
  usageAskedAt = now
  try {
    const auth = await $.session.authorize()
    if (!auth || auth.kind !== 'bearer') return
    const r = await $.http.fetch(USAGE_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
    if (!r.ok) return
    const rows = JSON.parse(r.text).limits
    if (!Array.isArray(rows)) return
    modelLimits = rows
      .filter((l) => l && l.kind === 'weekly_scoped' && typeof l.percent === 'number' && typeof l.scope?.model?.display_name === 'string')
      .map((l) => {
        const model = l.scope.model.display_name
        const t = Date.parse(l.resets_at)
        return { kind: 'weekly_' + model.toLowerCase(), model, percentUsed: l.percent, ...(t ? { resetsAt: new Date(Math.round(t / MIN) * MIN).toISOString() } : {}) }
      })
    $.ui.invalidate('ui.render')
    await heartbeat($, true)
  } catch {
    // endpoint unavailable: keep the last rows
  }
}

function limitTone(color, extra) {
  if (color === 'red') return { ...extra, color: 'red', bold: true }
  if (color === 'yellow') return { ...extra, color: 'yellow' }
  return { ...extra, dimColor: true }
}

function money(v) {
  return rec.strict ? '$•••' : usd(v)
}

function msLeft(lastActivity, ttl) {
  if (!lastActivity) return null
  return ttl * MIN - (now - lastActivity)
}

function cacheState(hb) {
  const left = msLeft(hb.lastActivity, hb.ttlMin)
  if (left === null) return { kind: 'unknown', left: 0 }
  if (hb.keepWarm) return { kind: 'kept', left }
  if (left <= 0) return { kind: 'cold', left }
  if (left <= 5 * MIN) return { kind: 'cooling', left }
  return { kind: 'warm', left }
}

function myHeartbeat() {
  const coldUsd = S.coldRestarts.reduce((a, c) => a + c.usd, 0)
  let state = 'idle'
  if (S.waitingSince && now - S.waitingSince > 5000) state = 'waiting'
  else if (S.working) state = 'working'
  return {
    id: S.id,
    label: S.label,
    cwd: S.cwd,
    model: S.model,
    state,
    waitingFor: S.waitingFor,
    tool: S.tool,
    ctx: S.ctx,
    window: S.window,
    ttlMin: ttlMin(),
    lastActivity: S.lastActivity,
    keepWarm: S.keepWarm,
    keepWarmUntil: S.keepWarmUntil,
    pings: S.pings,
    pingUsd: S.pingUsd,
    costUsd: S.costUsd,
    coldCount: S.coldRestarts.length,
    coldUsd,
    agentsRunning: S.agentsRunning,
    lastTurnEnd: S.lastTurnEnd,
    compacts: S.compacts,
    head: S.head,
    handedOff: S.handedOff,
    handoffDue: S.handoffDue,
    updatedAt: now,
  }
}

async function registerCommand($, name, description, argumentHint, immediate) {
  const spec = immediate ? { name, description, argumentHint, immediate: true } : { name, description, argumentHint }
  try {
    await $.command.register(spec)
    return name
  } catch {
    try {
      await $.command.register({ ...spec, name: 'ck-' + name })
      return 'ck-' + name
    } catch {
      return null
    }
  }
}

async function readRecording($) {
  try {
    const path = claudeDir + '/mods-data/recording.json'
    if (!(await $.fs.exists(path))) {
      rec = { on: false, strict: false }
    } else {
      const flag = JSON.parse(await $.fs.read(path))
      rec = { on: !!flag.on, strict: !!flag.on && !!flag.strict }
    }
  } catch {
    rec = { on: false, strict: false }
  }
  mask = rec.on ? makeMasker({ strict: rec.strict }) : (s) => s
}

async function heartbeat($, force) {
  if (!S.id) return
  if (!force && now - lastHeartbeat < 5000) return
  lastHeartbeat = now
  try {
    const agents = await $.agent.list()
    S.agentsRunning = agents.filter((a) => a.status === 'running').length
  } catch {
    // agent list unavailable: keep the last count
  }
  const hb = myHeartbeat()
  await $.store.set('hb:' + S.id, hb)
  await writeLive($, hb, false)
}

// One file per session for tools outside Claude Code (the VS Code status bar
// extension): the heartbeat plus plan limits, rewrite price and surfaces.
async function writeLive($, hb, ended) {
  if (!home || !hb.id) return
  try {
    let surfaces = []
    try {
      surfaces = await $.session.surfaces()
    } catch {
      // surfaces unavailable: the reader falls back to matching the cwd
    }
    lastLiveHandoff = handoffState()
    // an ended chat has no handoff in progress: clear and continue ends it while it still shows clearing
    const live = { ...hb, surfaces, rateLimits: allLimits(), rewriteUsd: rewriteCost(S.ctx, S.model, ttlMin()), bigTokens: settings.bigTokens, masked: rec.strict, handoff: ended ? 'idle' : lastLiveHandoff, auto, autoBy, bg: [...bgShells], ended }
    await $.fs.write(outsidePath('live', hb.id), JSON.stringify(live))
  } catch {
    // a failed write only leaves the outside readers stale
  }
}

// A chat this process enters (launch, --resume, /clear, /resume) starts with
// nothing in memory: context, cost and limits come from the engine (local
// estimate, no request); a reopened chat also brings its cache time and an
// active handoff file it wrote earlier.
async function restoreSession($) {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const c = u.context || {}
    S.ctx = c.tokens || (c.breakdown && c.breakdown.totalTokens) || S.ctx
    if (c.window) S.window = c.window
    if (u.cost) S.costUsd = u.cost.usd
    if (Array.isArray(u.rateLimits) && u.rateLimits.length) S.rateLimits = u.rateLimits
  } catch {
    // usage unavailable: the first request fills it in
  }
  let messages = []
  try {
    messages = await $.session.messages()
  } catch {
    // no messages: nothing more to restore
  }
  if (messages.length) {
    // 0 where the last response is out of reach (an engine without range reads refuses a transcript over 4 MiB):
    // the band's last heartbeat for this chat stands in
    S.lastActivity = (await lastResponseAt($)) || S.lastSeen
    for (const m of messages) for (const t of m.toolUses || []) noteHandoffFile(t)
    H.file = ''
    if (H.lastFile) await captureHandoffFile($, H.lastFile)
  }
  await heartbeat($, true)
}

// When the transcript's last model response was written. Not the file's mtime:
// a resume appends rows. Claude Code names the folder after the launch cwd.
// Read back from the end in 1 MiB ranges, at most 8 MiB: one read over 4 MiB is refused.
async function lastResponseAt($) {
  const path = `${claudeDir}/projects/${S.cwd.replace(/[^A-Za-z0-9]/g, '-')}/${S.id}.jsonl`.replace(/\\/g, '/')
  let end = 0
  try {
    end = (await $.fs.stat(path)).size
  } catch {
    return 0 // no transcript there: the cache state stays unknown
  }
  let cut = '' // the row a later range starts inside, completed by the range before it
  for (let i = 0; i < 8 && end > 0; i++) {
    const offset = Math.max(0, end - TAIL_READ)
    let lines = []
    try {
      lines = ((await $.fs.read(path, { offset, length: end - offset })) + cut).split('\n')
    } catch {
      return 0
    }
    cut = offset ? lines.shift() : ''
    for (let j = lines.length - 1; j >= 0; j--) {
      if (!lines[j].includes('"assistant"')) continue
      try {
        const row = JSON.parse(lines[j])
        if (row.type === 'assistant' && row.timestamp) return Date.parse(row.timestamp) || 0
      } catch {
        // a half-written last line
      }
    }
    end = offset
  }
  return 0
}

// /clear, /resume and /branch go on under a new id without a session.start, and
// classic.SessionStart never reaches a mod: follow $.session.id() instead.
async function followSessionId($) {
  let id = ''
  try {
    id = await $.session.id()
  } catch {
    return
  }
  if (!id || id === S.id || id === endedId) return
  // read before S.id changes: until then no heartbeat writes this id's live file
  const stored = await storedCompacts($, id)
  if (id === S.id) return // another call took this id meanwhile
  S.id = id
  Object.assign(S, stored)
  S.label = basename(S.cwd)
  S.lastActivity = 0
  S.keepWarm = false
  H.armed = false
  H.askAfter = false // set by the previous chat's due handoff: never clears this chat unasked
  H.file = H.lastFile = '' // the previous chat's handoff file is not this chat's
  H.announce = false
  await restoreSession($)
}

// A chat's compaction count and first message, from its live file: the module starts over
// on a mod reload and in the new process of a reopened chat.
async function storedCompacts($, id) {
  try {
    const path = outsidePath('live', id)
    const live = (await $.fs.exists(path)) ? JSON.parse(await $.fs.read(path)) : {}
    return { compacts: Number(live.compacts) || 0, head: String(live.head || ''), handedOff: live.handedOff === true, handoffDue: live.handoffDue === true, lastSeen: Number(live.lastActivity) || 0 }
  } catch {
    return { compacts: 0, head: '', handedOff: false, handoffDue: false, lastSeen: 0 }
  }
}

function outsidePath(dir, id) {
  return `${claudeDir}/mods-data/session-band/${dir}/${id}.json`.replace(/\\/g, '/')
}

// What the band's handoff button shows, in the order the band picks it
function handoffState() {
  if (H.continuing) return 'clearing'
  if (ready()) return 'ready'
  if (handoffPending) return 'queued'
  // a handoff file written mid-turn waits for the turn end
  if (H.armed || (H.file && H.text && H.path === H.file)) return 'running'
  return 'idle'
}

// The VS Code extension's handoff buttons: one command file per session, marked
// done instead of deleted. Old commands are dropped so a reload never replays one.
async function applyFileCommand($) {
  const path = outsidePath('commands', S.id)
  let c
  try {
    if (!(await $.fs.exists(path))) return
    c = JSON.parse(await $.fs.read(path))
  } catch {
    return
  }
  if (!c || c.doneAt || !c.at || c.at <= lastCommandAt) return
  lastCommandAt = c.at
  await $.fs.write(path, JSON.stringify({ ...c, doneAt: now }))
  if (now - c.at > 30000) return
  // not awaited: a queued handoff waits for the turn to end
  if (c.cmd === 'handoff') runHandoff($).catch(() => {})
  else if (c.cmd === 'continue') clearAndContinue($).catch(() => {})
  else if (c.cmd === 'auto') await autoFromOutside($, c.by)
}

async function outsideStep($) {
  if (!home || outsideBusy) return
  outsideBusy = true
  try {
    now = await $.clock.now()
    await followSessionId($)
    if (!S.id) return
    await applyFileCommand($)
    // another chat consumed (or removed) the ready handoff's file
    if (H.text && H.fromFile && !H.continuing && (await fileRetired($, H.path))) {
      H.text = ''
      H.path = ''
      H.fromFile = false
      $.ui.invalidate('ui.render')
    }
    await autoStep($)
    if (handoffState() !== lastLiveHandoff) await heartbeat($, true)
  } finally {
    outsideBusy = false
  }
}

async function readFleet($) {
  const keys = (await $.store.keys()).filter((k) => k.startsWith('hb:'))
  const list = []
  for (const k of keys) {
    const hb = await $.store.get(k)
    if (!hb || typeof hb !== 'object') continue
    if (hb.id === S.id) continue
    // a session that stopped heartbeating an hour ago has ended or crashed
    if (now - (hb.updatedAt || 0) > 60 * MIN) {
      await $.store.delete(k)
      continue
    }
    list.push({ ...hb, stale: now - (hb.updatedAt || 0) > 3 * MIN })
  }
  list.push({ ...myHeartbeat(), self: true })
  fleet = list
}

// Commands another session's board sent this one, through the shared store
async function applyRemoteCommands($) {
  const c = await $.store.get('cmd:' + S.id)
  if (!c) return
  await $.store.delete('cmd:' + S.id)
  if (c.keepWarm === true) startKeepWarm($, settings.keepWarmHours)
  if (c.keepWarm === false) stopKeepWarm($, 'stopped from the board')
}

function startKeepWarm($, hours) {
  S.keepWarm = true
  S.keepWarmUntil = now + hours * 60 * MIN
  toast($, `Keeping this cache warm until ${clock(S.keepWarmUntil)}. A ping reads the cache before it expires.`)
}

function stopKeepWarm($, why) {
  if (!S.keepWarm) return
  S.keepWarm = false
  toast($, `Keep warm off (${why}). ${S.pings} ping(s), ${money(S.pingUsd)}.`, { timeoutMs: 8000 })
}

async function keepWarmStep($) {
  if (!S.keepWarm) return
  if (now >= S.keepWarmUntil) return stopKeepWarm($, 'time limit reached')
  if (S.working || !S.lastActivity) return
  const ttl = ttlMin()
  const margin = ttl >= 60 ? 8 * MIN : 90000
  if (now - S.lastActivity < ttl * MIN - margin) return
  let reply = null
  try {
    reply = await $.model.fork({ prompt: 'session-band keep-alive ping. Reply with only: ok' })
  } catch {
    reply = null
  }
  if (!reply || !reply.usage) {
    return stopKeepWarm($, 'the ping got no answer, so the cache may already be cold')
  }
  const u = reply.usage
  S.pings += 1
  S.lastPingAt = now
  S.pingUsd += requestCost(u, S.model, ttl)
  // A ping that writes instead of reading did not hit the cache: stop paying for it
  if ((u.cache_creation_input_tokens || 0) > 0.1 * Math.max(1, u.cache_read_input_tokens || 0)) {
    return stopKeepWarm($, `the ping wrote ${tokens(u.cache_creation_input_tokens)} tokens instead of reading the cache`)
  }
  S.lastActivity = now
}

function warnStep($) {
  if (!settings.alerts) return
  for (const hb of fleet) {
    if (hb.stale || hb.keepWarm || (hb.ctx || 0) < settings.bigTokens) continue
    const st = cacheState(hb)
    if (st.kind !== 'cooling') continue
    const key = 'cool:' + hb.lastActivity
    if (alerted.get(hb.id) === key) continue
    alerted.set(hb.id, key)
    const cost = money(rewriteCost(hb.ctx, hb.model, hb.ttlMin))
    const who = hb.self ? 'This session' : `"${mask(hb.label)}"`
    const how = hb.self ? `type /${names.cmd} keepwarm or press 1` : `open /${names.cmd} board to keep it warm`
    toast($, `${who}: ${tokens(hb.ctx)}-token cache goes cold in ${minutes(st.left)}. Rewriting it costs about ${cost}. ${how}.`, { timeoutMs: 15000 })
  }
  // Another session started waiting on a permission or a question
  for (const hb of fleet) {
    if (hb.self || hb.stale) continue
    const prev = alerted.get('state:' + hb.id)
    alerted.set('state:' + hb.id, hb.state)
    if (hb.state === 'waiting' && prev && prev !== 'waiting') {
      toast($, `"${mask(hb.label)}" is waiting on you${hb.waitingFor ? ': ' + hb.waitingFor : ''}`, { timeoutMs: 10000 })
    }
  }
}

async function tick($) {
  now = await $.clock.now()
  await readRecording($)
  await applyRemoteCommands($)
  await keepWarmStep($)
  await heartbeat($, true)
  await readFleet($)
  warnStep($)
  $.ui.invalidate('ui.render')
}

async function loadSettings($) {
  const saved = await $.store.get('settings')
  if (saved && typeof saved === 'object') Object.assign(settings, saved)
}

function statusText() {
  const st = cacheState(myHeartbeat())
  const ttl = ttlMin()
  const lines = []
  lines.push(`Session Band: ${tokens(S.ctx)} tokens in context on ${priceFor(S.model).id}, cache window ${ttl} min (${settings.ttlMin ? 'set by you' : S.ttlSource}).`)
  if (st.kind === 'unknown') lines.push('No request yet this session, so the cache state is unknown.')
  if (st.kind === 'warm' || st.kind === 'cooling') lines.push(`Cache is warm for about ${minutes(st.left)} more.`)
  if (st.kind === 'cold') lines.push(`Cache went cold ${minutes(-st.left)} ago. The next message rewrites it for about ${money(rewriteCost(S.ctx, S.model, ttl))}.`)
  if (S.keepWarm) lines.push(`Keep warm is on until ${clock(S.keepWarmUntil)}: ${S.pings} ping(s), ${money(S.pingUsd)} so far.`)
  if (allLimits().length) lines.push(`Plan limits used: ${limitsText(allLimits())}.`)
  lines.push(`Session cost so far: ${money(S.costUsd)}. Cold restarts this session: ${S.coldRestarts.length} (${money(S.coldRestarts.reduce((a, c) => a + c.usd, 0))}).`)
  const n = names.cmd
  lines.push(`Toasts: ${settings.toasts ? 'on' : 'off'} (every band notification, errors included). Turn ${settings.toasts ? 'off' : 'on'}: /${n} toasts ${settings.toasts ? 'off' : 'on'}.`)
  lines.push(`Alerts: ${settings.alerts ? 'on' : 'off'} (a big cache about to go cold, another chat waiting on you). Turn ${settings.alerts ? 'off' : 'on'}: /${n} alerts ${settings.alerts ? 'off' : 'on'}.`)
  lines.push(`Cold-send guard: ${settings.guard ? 'on' : 'off'} for contexts over ${tokens(settings.bigTokens)} tokens.`)
  const at = settings.compactHandoff
  const due = S.handoffDue ? 'A handoff is due: Claude was told to write it at its next clean breakpoint.' : `At ${at} Claude writes a session handoff at its next clean breakpoint, then the band clears and continues.`
  lines.push(`Compactions in this chat: ${S.compacts}. ${at > 0 ? `${due} Change: /${n} compacts <n|off>.` : `No handoff by count. Turn on: /${n} compacts 10.`}`)
  lines.push(`Settings: /${n} ttl 5|60|auto, /${n} guard on|off, /${n} big 150k, /${n} alerts [on|off], /${n} toasts [on|off] (no value toggles). Also /${n} keepwarm [hours|off], /${n} board, /${n} handoff [continue].`)
  return lines.join('\n')
}

function parseTokens(text) {
  const m = String(text || '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/)
  if (!m) return null
  return Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1))
}

// handoff runs the handoff and then asks to clear and continue (the band's
// buttons draw only in the terminal); handoff continue does the second half.
// Both run off the hook: a command started inside a hook the session is
// waiting on is refused.
async function handoffCommand($, arg) {
  if (arg === 'continue' || arg === 'go') {
    if (!H.text) return { text: `No handoff ready yet. Type /${names.cmd} handoff to make one.` }
    $.clock.after(50, () => clearAndContinue($).catch(() => {}))
    return { text: 'Clearing this chat and continuing with the handoff.' }
  }
  $.clock.after(50, () => runHandoff($, true).catch(() => {}))
  return { text: 'Running the session handoff. When it finishes, you can clear this chat and continue with it.' }
}

async function settingsCommand($, args) {
  const [key, value] = args.split(/\s+/)
  if (key === 'ttl') {
    settings.ttlMin = value === '5' ? 5 : value === '60' ? 60 : 0
  } else if (key === 'guard' || key === 'alerts' || key === 'toasts') {
    // no value toggles
    settings[key] = value === undefined ? !settings[key] : value !== 'off'
  } else if (key === 'compacts') {
    const n = value === 'off' ? 0 : Number.parseInt(value, 10)
    if (n >= 0) settings.compactHandoff = n
  } else if (key === 'big') {
    const n = parseTokens(value)
    if (n) settings.bigTokens = n
  }
  if (key) {
    await $.store.set('settings', settings)
    $.ui.invalidate('ui.render')
  }
  return { text: statusText() }
}

// Typeahead rows for /session-band: a first word writes the whole subcommand, a second one its value
const SUBCOMMANDS = [
  ['toasts off', 'Mute every band notification (toast), errors included'],
  ['toasts on', 'Show band notifications again'],
  ['alerts on', 'Toast before a big cache goes cold and when another chat waits on you'],
  ['alerts off', 'Stop the cold-cache and waiting-chat toasts'],
  ['keepwarm', "Keep this chat's cache warm, 4 hours unless you add hours"],
  ['keepwarm off', 'Stop keeping the cache warm'],
  ['board', 'Every local chat in one pane'],
  ['handoff', 'Write a session handoff, then clear and continue'],
  ['handoff continue', 'Clear this chat and continue with the ready handoff'],
  ['compacts 10', 'Once a chat was compacted this often, Claude hands off at a clean breakpoint'],
  ['compacts off', 'Never hand off because of compactions'],
  ['guard on', 'Ask before a message rewrites a big cold cache'],
  ['guard off', 'Send to a big cold cache without asking'],
  ['big 150k', 'Context size from which the guard and alerts apply'],
  ['ttl auto', 'Cache window as the session reports it'],
  ['ttl 5', 'Treat the cache window as 5 minutes'],
  ['ttl 60', 'Treat the cache window as 60 minutes'],
]
const VALUES = { toasts: ['off', 'on'], alerts: ['on', 'off'], guard: ['on', 'off'], ttl: ['auto', '5', '60'], keepwarm: ['off', '1', '4', '8'], handoff: ['continue'], compacts: ['off', '10'] }

export function commandSuggestions(text, cursor, cmd) {
  const m = String(text).slice(0, cursor).match(new RegExp(`^/${cmd}\\s+(.*)$`, 'i'))
  if (!m) return []
  const words = m[1].split(/\s+/)
  const token = words[words.length - 1].toLowerCase()
  if (!token) return []
  const rows = words.length === 1 ? SUBCOMMANDS : words.length === 2 ? (VALUES[words[0].toLowerCase()] || []).map((v) => [v]) : []
  return rows.filter(([t]) => t.startsWith(token) && t !== token).map(([t, d]) => (d ? { text: t, description: d } : { text: t }))
}

async function keepwarmCommand($, arg) {
  if (arg === 'off' || (arg === '' && S.keepWarm)) {
    stopKeepWarm($, 'turned off')
  } else {
    const hours = Number(arg) > 0 ? Math.min(24, Number(arg)) : settings.keepWarmHours
    startKeepWarm($, hours)
  }
  await heartbeat($, true)
  $.ui.invalidate('ui.render')
  return {}
}

async function boardCommand($) {
  await heartbeat($, true)
  await readFleet($)
  const surface = await $.session.surface()
  if (!surface) return { text: boardText() }
  paneOpen = true
  await $.ui.open({ id: PANE, title: 'Sessions', focus: true, closeOnEscape: true })
  return {}
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    now = await $.clock.now()
    home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
    claudeDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${home || '.'}/.claude`
    S.id = await $.session.id()
    S.cwd = await $.session.cwd()
    S.label = basename(S.cwd)
    S.model = await $.session.model()
    // before any heartbeat rewrites the live file
    Object.assign(S, await storedCompacts($, S.id))
    await restoreAuto($)
    await loadSettings($)
    await readRecording($)
    // immediate: one flag covers every subcommand; each one is safe mid-turn
    names.cmd = (await registerCommand($, 'session-band', 'Session Band: status, notifications (toasts, alerts), keepwarm, board, handoff', '[toasts on|off] [alerts on|off] [keepwarm|board|handoff|compacts|guard|ttl|big ...]', true)) || names.cmd
    $.clock.every(HEARTBEAT_EVERY, () => tick($).catch(() => {}))
    $.clock.every(OUTSIDE_EVERY, () => outsideStep($).catch(() => {}))
    // Run the mods below first: the startup command list misses commands they register late.
    const result = await next(e)
    await restoreSession($)
    refreshModelLimits($).catch(() => {})
    return result
  })

  // A /clear or /resume ends the chat but not the process: no heartbeat may
  // write this id again, and followSessionId picks up the next one.
  on('session.end', async ($, e, next) => {
    if (S.id) {
      await $.store.delete('hb:' + S.id)
      await writeLive($, myHeartbeat(), true)
      endedId = S.id
      S.id = ''
      // the ended chat's: the next chat loads its own in followSessionId
      Object.assign(S, { compacts: 0, head: '', handedOff: false, handoffDue: false })
    }
    return next(e)
  })

  // The first prompt names the session on the board
  on('prompt.submit', async ($, e, next) => {
    now = await $.clock.now()
    await followSessionId($) // a prompt right after /clear: the new chat before its first request
    H.resuming = RESUME_LINE.test(String(e.text || ''))
    if (S.label === basename(S.cwd) && e.origin && e.origin.kind === 'composer' && e.text) {
      S.label = basename(S.cwd) + ' · ' + clip(e.text, 40)
    }
    // A new message in this chat makes a waiting handoff out of date (its file stays);
    // a message sent mid-turn does not, because the turn end takes the file again
    if (H.text && !H.continuing && !S.working && e.origin && e.origin.kind === 'composer' && !String(e.text || '').trim().startsWith('/')) {
      H.text = ''
      H.path = ''
      H.fromFile = false
      $.ui.invalidate('ui.render')
    }
    const ttl = ttlMin()
    const left = msLeft(S.lastActivity, ttl)
    const isCold = left !== null && left <= 0
    const fromUser = e.origin && (e.origin.kind === 'composer' || e.origin.kind === 'bridge')
    if (!settings.guard || !fromUser || !isCold || S.ctx < settings.bigTokens || e.turnId || auto) return next(withNotes(e))
    const cost = money(rewriteCost(S.ctx, S.model, ttl))
    let answer = 'Send anyway'
    try {
      answer = await $.ui.ask(
        `Cache went cold ${minutes(-left)} ago. Sending now rewrites ${tokens(S.ctx)} tokens of context (about ${cost}). What should happen?`,
        ['Send anyway', 'Compact first, then send', 'Cancel'],
      )
    } catch {
      // nobody to ask (a -p run, or the dialog was dismissed): send as typed
      return next(withNotes(e))
    }
    if (answer === 'Compact first, then send') {
      try {
        await $.session.compact()
      } catch {
        // compaction refused or failed: send anyway
      }
      return next(withNotes(e))
    }
    if (answer === 'Send anyway') return next(withNotes(e))
    toast($, 'Not sent. A fresh session with a short handoff avoids the rewrite entirely.', { timeoutMs: 8000 })
    return { drop: 'Cancelled by session-band before a cold cache rewrite' }
  })

  on('turn.start', async ($, e, next) => {
    now = await $.clock.now()
    // a background agent's turn can start after the chat's own turn ended, and no turn.complete of the chat follows it
    if (!e.agentId) S.working = true
    if (e.turnId && !e.agentId) S.turnId = e.turnId
    if (!e.agentId) for (const m of String(e.text || '').matchAll(/<task-id>(\w+)<\/task-id>/g)) bgShells.delete(m[1])
    if (!e.agentId) for (const m of String(e.text || '').matchAll(SIDE_DONE)) bgShells.delete(m[1])
    await heartbeat($, true)
    return next(e)
  })

  // Each main-loop request: did it read the cache, or rewrite it?
  on('turn.step', async function* ($, e, next) {
    const startedAt = await $.clock.now()
    const fresh = !e.agentId && (await liveTokens($)) === undefined
    const result = yield* next(e)
    if (fresh) await noteCompaction($)
    if (!e.agentId && H.armed && e.turnId !== H.notTurn && result) H.stepText = pickHandoff(handoffBody(result.answer), H.stepText)
    if (!e.agentId && result && AFK_END.test(String(result.answer || ''))) afkEndTurn = e.turnId
    if (e.agentId || !result || !result.usage) return result
    now = await $.clock.now()
    const u = result.usage
    const total = totalInput(u)
    const written = u.cache_creation_input_tokens || 0
    const gap = S.lastActivity ? startedAt - S.lastActivity : 0
    S.model = u.model || S.model
    const afterCompact = total < 0.6 * lastStepTotal
    lastStepTotal = total
    if (afterCompact) {
      // the first request after a compaction or /clear writes the new, shorter context: expected
    } else if (S.lastActivity && total > 30000 && written / total > 0.5) {
      // A rewrite after 5-60 idle minutes means this session runs on the 5-minute TTL
      if (!settings.ttlMin && gap > 5.5 * MIN && gap < S.ttlMin * MIN) {
        S.ttlMin = 5
        S.ttlSource = 'measured'
      }
      S.coldRestarts.push({ at: now, tokens: written, usd: rewriteCost(written, S.model, ttlMin()), gapMin: Math.round(gap / MIN) })
    } else if (S.lastActivity && total > 30000 && gap > 5.5 * MIN && cachedShare(u) > 0.8) {
      // A hit after more than 5 idle minutes proves the 1-hour TTL
      if (!settings.ttlMin) {
        S.ttlMin = 60
        S.ttlSource = 'measured'
      }
    }
    S.ctx = total
    S.lastActivity = now
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    now = await $.clock.now()
    S.working = false
    S.waitingSince = 0
    S.tool = ''
    S.lastTurnEnd = now
    try {
      const usage = await $.session.usage()
      if (usage.context && usage.context.tokens) S.ctx = usage.context.tokens
      if (usage.context && usage.context.window) S.window = usage.context.window
      if (usage.cost) S.costUsd = usage.cost.usd
      if (Array.isArray(usage.rateLimits) && usage.rateLimits.length) S.rateLimits = usage.rateLimits
    } catch {
      // usage unavailable: keep the per-request figures
    }
    const wrote = H.file
    if (wrote && (await captureHandoffFile($))) {
      // the file is the handoff; the turn's answer is only its summary
    } else if (wrote && (await fileRetired($, wrote))) {
      // the turn consumed a handoff: its answer is not a new one
      H.armed = false
      H.notTurn = ''
      H.askAfter = false
    } else if (H.armed && e.turnId !== H.notTurn) await captureHandoff($, e)
    else if (!H.text && !H.resuming && e.reason === 'answer' && offeredHandoff(e.answer)) await captureHandoffFile($, offeredHandoff(e.answer))
    await heartbeat($, true)
    // No handoff from this turn and no background work to wait for: nothing left to do (or the turn broke off)
    if (auto && !H.text && !H.armed && !handoffPending && !waitsForWork()) await setAuto($, false, 'Autonomous mode off: the turn ended without a handoff.')
    if (auto && e.reason === 'answer' && (AFK_END.test(String(e.answer || '')) || (e.turnId && afkEndTurn === e.turnId))) await setAuto($, false, 'Autonomous mode off: the turn ended with the afk-shutdown end line, so this session is finished. The handoff waits for c.')
    // clear right after the grace instead of on the next 2 s tick
    if (auto && H.text) $.clock.after(AUTO_GRACE, () => outsideStep($).catch(() => {}))
    refreshModelLimits($).catch(() => {})
    $.ui.invalidate('ui.render')
    return r
  })

  on('session.measure', async ($, e, next) => {
    if (e.context && e.context.tokens) S.ctx = e.context.tokens
    if (e.context && e.context.window) S.window = e.context.window
    if (e.cost) S.costUsd = e.cost.usd
    if (Array.isArray(e.rateLimits) && e.rateLimits.length) S.rateLimits = e.rateLimits
    return next(e)
  })

  // Waiting on the person: a permission prompt or a question
  on('tool.check', async ($, e, next) => {
    const d = await next(e)
    if (d && d.decision === 'ask' && !S.waitingSince) {
      now = await $.clock.now()
      S.waitingSince = now
      S.waitingFor = 'permission for ' + e.tool
    }
    return d
  })

  on('tool.call', async ($, e, next) => {
    if (auto && e.tool === 'AskUserQuestion') return { deny: AUTO_ASK }
    if (!e.agentId) S.tool = e.tool
    // Claude calling the handoff skill itself: this turn's answer is the handoff, the due one cleared and continued
    if (!e.agentId && e.tool === 'Skill' && HANDOFF_SKILL.test(String(e.skill || '')) && !H.resuming) {
      armHandoff(true)
      if (S.handoffDue) H.askAfter = H.askAfter || 'continue'
    }
    if (e.tool === 'AskUserQuestion') {
      now = await $.clock.now()
      S.waitingSince = now
      S.waitingFor = 'a question'
    }
    try {
      const r = await next(e)
      const started = BG_STARTED.exec(String(r && r.text || '')) || []
      const bg = !e.agentId && r && ((r.result && r.result.backgroundTaskId) || started[1] || started[2])
      if (bg) {
        bgShells.set(bg, await $.clock.now())
        await heartbeat($, true) // into the live file before a reload can lose it
      }
      // a denied or failed write left the file as it was
      if (!e.agentId && r && !r.deny && !r.isError && noteHandoffFile(e)) {
        if (S.handoffDue) H.askAfter = H.askAfter || 'continue'
        await captureHandoffFile($, H.file, true)
      }
      // a due handoff: the first tool result of a turn tells Claude, and again after each compaction
      const key = `${S.turnId}:${S.compacts}`
      if (!e.agentId && r && !r.deny && dueNow() && dueTold !== key) {
        dueTold = key
        return { ...r, context: [...(r.context ?? []), dueNote()] }
      }
      return r
    } finally {
      if (S.waitingSince) {
        S.waitingSince = 0
        S.waitingFor = ''
      }
    }
  })

  // /session-handoff from anywhere (typed, the band, /session-band handoff): watch for its answer
  on('command.run', async ($, e, next) => {
    if (HANDOFF_SKILL.test(String(e.command || ''))) armHandoff(false)
    return next(e)
  })

  // /session-band <subcommand> [args]; no or an unknown subcommand goes to the settings
  on('command.run', { command: ['session-band', 'ck-session-band'] }, async ($, e) => {
    now = await $.clock.now()
    const args = String(e.args || '').trim().toLowerCase()
    const [sub] = args.split(/\s+/)
    const rest = args.slice(sub.length).trim()
    if (sub === 'handoff') return handoffCommand($, rest)
    if (sub === 'keepwarm') return keepwarmCommand($, rest)
    if (sub === 'board') return boardCommand($)
    return settingsCommand($, args)
  })

  on('prompt.autocomplete', async ($, e, next) => {
    const mine = commandSuggestions(e.text, e.cursor, names.cmd)
    if (!mine.length) return next(e)
    return { suggestions: [...(await next(e)).suggestions, ...mine] }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) paneOpen = false
    return next(e)
  })

  // The band above the prompt: this session's cache at a glance
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props && e.props.hasSurvey) return below
    if (!S.lastActivity && !S.keepWarm) return below
    const { Box, Text, Button } = $.ui.resolve(e)
    const hb = myHeartbeat()
    const st = cacheState(hb)
    const ttl = ttlMin()
    const big = S.ctx >= settings.bigTokens
    const parts = []
    const tip = (scope) => ({ scope, underline: true })
    if (st.kind === 'kept') parts.push(Text({ color: 'cyan', hover: tip('ck-c'), children: [`◆ c kept ${clock(S.keepWarmUntil)}`] }))
    else if (st.kind === 'warm') parts.push(Text({ color: 'green', hover: tip('ck-c'), children: [`● c ${minutes(st.left)}`] }))
    else if (st.kind === 'cooling') parts.push(Text({ color: 'yellow', bold: true, hover: tip('ck-c'), children: [`◐ c ${minutes(st.left)}`] }))
    else if (st.kind === 'cold') parts.push(Text(big ? { color: 'red', bold: true, hover: tip('ck-c'), children: [`○ c cold ${minutes(-st.left)}`] } : { dimColor: true, hover: tip('ck-c'), children: [`○ c cold ${minutes(-st.left)}`] }))
    parts.push(Text({ dimColor: true, hover: tip('ck-ctx'), children: [` ● ctx ${tokens(S.ctx)}`] }))
    if (st.kind === 'cold' && big) parts.push(Text({ color: 'red', hover: tip('ck-rewrite'), children: [` ● next send rewrites it ≈ ${money(rewriteCost(S.ctx, S.model, ttl))}`] }))
    else parts.push(Text({ dimColor: true, hover: tip('ck-rewrite'), children: [` ● rwc ${money(rewriteCost(S.ctx, S.model, ttl))}`] }))
    parts.push(Text({ dimColor: true, hover: tip('ck-sc'), children: [` ● sc ${money(S.costUsd)}`] }))
    const cold = S.coldRestarts.length
    const coldUsd = money(S.coldRestarts.reduce((a, c) => a + c.usd, 0))
    if (cold) parts.push(Text({ dimColor: true, hover: tip('ck-cr'), children: [` ● cr ${cold} ${coldUsd}`] }))
    const limits = allLimits()
    limits.forEach((l, i) => parts.push(Text(limitTone(limitColor(l, now), { hover: tip('ck-limits'), children: [`${i ? ' ' : ' ● '}${limitLabel(l)} ${Math.round(l.percentUsed)}%`] }))))
    // Whole segments wrap to a second row; a squeezed segment would split its label from its value
    const row = [Box({ flexDirection: 'row', flexWrap: 'wrap', children: parts })]
    if (st.kind === 'cooling' && big) {
      row.push(Button({ key: 'keepwarm', label: 'keep warm', hotkey: '1', plain: true, onPress: async () => { now = await $.clock.now(); startKeepWarm($, settings.keepWarmHours); await heartbeat($, true); $.ui.invalidate('ui.render') } }))
    } else if (st.kind === 'kept') {
      row.push(Button({ key: 'keepwarm', label: 'stop warm', hotkey: '1', plain: true, onPress: async () => { now = await $.clock.now(); stopKeepWarm($, 'turned off'); await heartbeat($, true); $.ui.invalidate('ui.render') } }))
    }
    const left = Box({ flexDirection: 'row', columnGap: 2, children: row })
    // Right edge: one click runs /session-handoff (h while the band has the focus;
    // a letter never fires from the prompt box, unlike a digit). Once a handoff
    // is in, c clears this chat and sends it as the fresh chat's first prompt.
    const hs = handoffState()
    const busy = hs === 'queued' || hs === 'running'
    const handoff = Button({ key: 'handoff', label: busy ? 'handoff ' + hs : 'handoff', hotkey: 'h', plain: true, dimColor: busy, onPress: () => runHandoff($) })
    // A: a framed button, primary while on; not plain, because a plain Button draws the same with any variant
    const autoButton = Button({ key: 'auto', label: 'A', variant: auto ? 'primary' : 'secondary', dimColor: !auto, hover: { scope: 'ck-auto', underline: true }, onPress: async () => { now = await $.clock.now(); await setAuto($, !auto, auto ? 'Autonomous mode off.' : 'Autonomous mode on: each ready handoff is cleared and continued without you.') } })
    const rightParts = [handoff, autoButton]
    if (ready() || H.continuing) {
      rightParts.unshift(Button({ key: 'continue', label: H.continuing ? 'clearing' : 'clear and continue', hotkey: 'c', plain: true, onPress: () => clearAndContinue($) }))
    }
    const right = Box({ flexDirection: 'row', columnGap: 2, children: rightParts })
    const mine = Box({ flexDirection: 'row', justifyContent: 'space-between', width: '100%', columnGap: 2, children: [left, right] })
    // Hover help rows sit above the band row, so revealing one leaves the hovered text in place.
    // The key bold in the accent, then one indented row per line; a line is a string or a list of strings and Text props
    const help = (scope, key, lines) => Box({ display: 'none', flexDirection: 'column', hover: { scope, display: 'flex' }, children: [
      Text({ bold: true, color: 'claude', children: [key] }),
      ...lines.map((line) => Box({ paddingLeft: 2, children: [Text({ children: (Array.isArray(line) ? line : [line]).map((p) => (typeof p === 'string' ? p : Text(p))) })] })),
    ] })
    const dim = (text) => ({ dimColor: true, children: [text] })
    const cacheHelp = { kept: `kept warm until ${clock(S.keepWarmUntil)}, ${S.pings} ping${S.pings === 1 ? '' : 's'} so far (${money(S.pingUsd)})`, warm: `warm, expires in ${minutes(st.left)}`, cooling: `cooling, expires in ${minutes(st.left)}`, cold: `cold for ${minutes(-st.left)}` }
    const tips = [
      help('ck-c', 'c = prompt cache', [`${cacheHelp[st.kind] || 'state unknown'}${ttl ? ` (${ttl}m TTL)` : ''}`, [dim('once cold, the next send writes the whole context again')]]),
      help('ck-ctx', 'ctx = context', [`${tokens(S.ctx)} tokens in this session's context window${S.window ? ` of ${tokens(S.window)}` : ''}`]),
      help('ck-rewrite', 'rwc = rewrite cost', [[`estimated cost to write ${tokens(S.ctx)} of context into the cache again if it expires `, dim(`(cache write price${ttl ? `, ${ttl}m TTL` : ''})`)]]),
      help('ck-sc', 'sc = session cost', ['what this session has cost so far, at API list prices']),
      help('ck-auto', 'A = autonomous mode', [auto ? 'on' : 'off', 'While on, each ready handoff is cleared and continued by itself, and Claude answers its own questions.', [dim('A turn that ends without a handoff, or with the afk-shutdown end line, turns it off.')]]),
    ]
    if (cold) tips.push(help('ck-cr', 'cr = cold restarts', [`${cold} send${cold === 1 ? '' : 's'} rewrote the expired cache this session, ${coldUsd} in total`]))
    if (limits.length) tips.push(help('ck-limits', 'plan limits', resetsLines(limits, now)))
    // Desktop draws the framed A button taller than the text, so a row beside it would touch it.
    // Step names ('sm') are refused by the engine; in the terminal the gap would cost a whole row.
    const rowGap = e.surface === 'desktop' ? 1 : 0
    const band = Box({ flexDirection: 'column', rowGap, children: [...tips, mine] })
    // What is beneath draws above the band, so the band row stays next to the prompt. Core's own drawing
    // ({ type: 'engine' }) is often empty: a gap beside it would show as blank space above the band row.
    return Box({ flexDirection: 'column', marginTop: rowAbove ? rowGap : 0, rowGap: below && below.type !== 'engine' ? rowGap : 0, children: below ? [below, band] : [band] })
  })

  // Core stacks the mods' rows without space, and only this hook sees them: a row above gets one gap in the band's own row
  on('ui.render', { component: 'AbovePromptList' }, async ($, e, next) => {
    const above = e.props.rows.findIndex((r) => r.plugin === 'session-band') > 0
    if (above !== rowAbove) {
      rowAbove = above
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    return drawBoard($, e)
  })

  // The footer draws in the terminal and the Desktop app; it carries a short
  // label, only when there's something to act on.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = footerLabel()
    if (!label) return next(e)
    const modes = Array.isArray(e.props && e.props.modes) ? e.props.modes : []
    return next({ ...e, props: { ...e.props, modes: [...modes, label] } })
  })
}

function footerLabel() {
  const parts = []
  const st = cacheState(myHeartbeat())
  const big = S.ctx >= settings.bigTokens
  if (st.kind === 'kept') parts.push('cache kept warm')
  else if (st.kind === 'cooling' && big) parts.push(`cache cools in ${minutes(st.left)} · /${names.cmd} keepwarm`)
  else if (st.kind === 'cold' && big) parts.push(`cache cold · rewrite ≈ ${money(rewriteCost(S.ctx, S.model, ttlMin()))}`)
  const high = allLimits().filter((l) => limitColor(l, now))
  if (high.length) parts.push(limitsText(high))
  if (auto) parts.push('autonomous')
  if (ready()) parts.push(`handoff ready · /${names.cmd} handoff continue`)
  return parts.join(' · ')
}

function sortFleet(list) {
  const rank = { waiting: 0, working: 1, idle: 2 }
  return [...list].sort((a, b) => {
    const r = (rank[a.state] ?? 3) - (rank[b.state] ?? 3)
    if (r !== 0) return r
    const la = msLeft(a.lastActivity, a.ttlMin) ?? Infinity
    const lb = msLeft(b.lastActivity, b.ttlMin) ?? Infinity
    return la - lb
  })
}

function cacheCell(hb) {
  const st = cacheState(hb)
  if (st.kind === 'kept') return ['kept warm', 'cyan']
  if (st.kind === 'warm') return ['warm ' + minutes(st.left), 'green']
  if (st.kind === 'cooling') return ['cools in ' + minutes(st.left), 'yellow']
  if (st.kind === 'cold') return ['cold ' + minutes(-st.left), (hb.ctx || 0) >= settings.bigTokens ? 'red' : 'gray']
  return ['–', 'gray']
}

function stateCell(hb) {
  if (hb.stale) return ['? silent', 'gray']
  if (hb.state === 'waiting') return ['⏳ waiting', 'magenta']
  if (hb.state === 'working') return ['● working', 'cyan']
  return ['○ idle', 'gray']
}

// Text props for a colour name; 'gray' draws dim, which every theme has
function tone(color, extra = {}) {
  return color === 'gray' ? { ...extra, dimColor: true } : { ...extra, color }
}

function boardText() {
  const rows = sortFleet(fleet).map((hb) => {
    const [state] = stateCell(hb)
    const [cache] = cacheCell(hb)
    return `${pad(state, 11)} ${pad(clip(mask(hb.label), 40), 41)} ${pad(tokens(hb.ctx), 6)} ${pad(cache, 13)} ${money(hb.costUsd)}${hb.agentsRunning ? '  ' + hb.agentsRunning + ' agents' : ''}${hb.self ? '  (this one)' : ''}`
  })
  return ['Sessions on this machine:', ...rows].join('\n')
}

function drawBoard($, e) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const width = Math.max(60, (e.props && e.props.bodyColumns) || 100)
  const labelWidth = Math.max(16, Math.min(44, width - 62))
  const list = sortFleet(fleet)
  const header = Text({ dimColor: true, children: [`${pad('STATE', 11)} ${pad('SESSION', labelWidth + 1)} ${pad('CONTEXT', 8)} ${pad('CACHE', 14)} ${pad('COST', 7)} AGENTS`] })
  const rows = list.map((hb, i) => {
    const [state, stateColor] = stateCell(hb)
    const [cache, cacheColor] = cacheCell(hb)
    const label = clip(mask(hb.label || hb.id), labelWidth) + (hb.self ? ' ◂' : '')
    const ctx = tokens(hb.ctx) + (hb.window ? ' ' + Math.round((100 * (hb.ctx || 0)) / hb.window) + '%' : '')
    const cells = [
      Text(tone(stateColor, { children: [pad(state, 11) + ' '] })),
      Text({ bold: !!hb.self, children: [pad(label, labelWidth + 1) + ' '] }),
      Text({ children: [pad(ctx, 8) + ' '] }),
      Text(tone(cacheColor, { children: [pad(cache, 14) + ' '] })),
      Text({ children: [pad(money(hb.costUsd), 7) + ' '] }),
      Text({ dimColor: !hb.agentsRunning, children: [String(hb.agentsRunning || 0) + '  '] }),
    ]
    const big = (hb.ctx || 0) >= settings.bigTokens
    if (big && !hb.stale && i < 9) {
      cells.push(
        Button({
          key: 'kw-' + hb.id,
          label: hb.keepWarm ? 'stop warm' : 'keep warm',
          hotkey: String(i + 1),
          plain: true,
          dimColor: !hb.keepWarm && cacheState(hb).kind !== 'cooling',
          onPress: async () => {
            now = await $.clock.now()
            if (hb.self) {
              if (S.keepWarm) stopKeepWarm($, 'turned off')
              else startKeepWarm($, settings.keepWarmHours)
              await heartbeat($, true)
            } else {
              await $.store.set('cmd:' + hb.id, { keepWarm: !hb.keepWarm, at: now })
              toast($, `Sent to "${mask(hb.label)}". It applies within 30 seconds.`)
            }
            await readFleet($)
            $.ui.invalidate('ui.render')
          },
        }),
      )
    }
    const line = Box({ flexDirection: 'row', children: cells })
    const detail = []
    if (hb.state === 'waiting' && hb.waitingFor) detail.push(`needs you: ${hb.waitingFor}`)
    else if (hb.state === 'working' && hb.tool) detail.push(`running ${hb.tool}`)
    if (hb.coldCount) detail.push(`${hb.coldCount} cold restart${hb.coldCount === 1 ? '' : 's'} ${money(hb.coldUsd)}`)
    if (hb.keepWarm) detail.push(`warm until ${clock(hb.keepWarmUntil)}, ${hb.pings} ping(s) ${money(hb.pingUsd)}`)
    if (detail.length === 0) return line
    return Box({ flexDirection: 'column', children: [line, Text({ dimColor: true, children: ['            └ ' + detail.join(' · ')] })] })
  })
  const totalCost = list.reduce((a, hb) => a + (hb.costUsd || 0), 0)
  const totalCold = list.reduce((a, hb) => a + (hb.coldUsd || 0), 0)
  const waiting = list.filter((hb) => hb.state === 'waiting').length
  const footer = Text({
    dimColor: true,
    children: [`${list.length} session${list.length === 1 ? '' : 's'} · ${money(totalCost)} total · ${waiting} waiting on you · cold restarts ${money(totalCold)} · keep warm reads the cache before it expires · Esc closes`],
  })
  return Box({ flexDirection: 'column', children: [header, ...rows, Text({ children: [' '] }), footer] })
}
