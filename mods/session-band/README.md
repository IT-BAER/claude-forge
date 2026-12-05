# session-band

A compact prompt-cache status band for Claude Code, with a cold-send guard, keep-warm, a board of all local chats, and handoffs to a fresh chat.

This is a fork of **Cache Keeper** by Nate Herk ([nateherkai/claude-code-mods](https://github.com/nateherkai/claude-code-mods)), MIT licensed. The cache logic, board, guard and handoff flow are his work. See [Changes from Cache Keeper](#changes-from-cache-keeper) for what this fork adds.

<img src="screenshots/band.png" alt="session-band above the prompt" width="686">

*The band above the prompt: cache warm for 60 minutes, 253k tokens in context, a cold rewrite would cost about $2.03, the session cost $5.10 so far, and the 5-hour, weekly and Fable-only weekly plan limits.*

## Why

Every request re-reads the whole chat. From the prompt cache that costs a tenth of the normal input price. Once the cache expires (5 minutes or 1 hour idle, depending on your plan), the next message writes the whole chat into the cache again at up to 2x the input price. On a large chat that one message can cost a few dollars.

## Requirements

- Claude Code 2.1.287 or later, in the terminal or the Desktop app's Code tab. The VS Code chat does not draw the band; the [claude-status](../../extensions/claude-status) extension shows the same values in the VS Code status bar.
- Mods turned on for your account. `claude plugin test` in any folder answers "no hooks module to load" when mods can load.
- Do not install it next to Cache Keeper. Both register the same commands.
- For [autonomous mode](#autonomous-mode-a): the [session-handoff](../../skills/session-handoff) skill from this repository, installed in `~/.claude/skills/session-handoff`. The marketplace does not install skills, so copy it by hand (see its README).

## Install

```
/plugin marketplace add IT-BAER/claude-forge
/plugin install session-band@claude-forge
```

Start a new session afterwards.

## The band

`● c 60m ● ctx 342k ● rwc $2.73 ● sc $13 ● 5h 84% w 24%`

| Part | Meaning |
| --- | --- |
| `c 60m` | Prompt cache state and minutes until it expires. Yellow 5 minutes before expiry, red once cold. While keep-warm runs: `◆ c kept 7:12pm`, the time it stops. |
| `ctx` | Tokens in context. |
| `rwc` | Rewrite cost: what writing the context into the cache again would cost if it expires. |
| `sc` | Session cost so far, at API list prices. |
| `cr` | Cold restarts: how many sends rewrote an expired cache this session, and what they cost. Shown only after the first one. |
| `5h`, `w`, `fw` | 5-hour, weekly and per-model weekly (`fw` for Fable, the model's initial) plan limits used, each in its own colour. `5h`: yellow at 80 %, red at 95 %. Weekly windows follow a daily budget: day n of 7 (counted from the reset) allows n/7 of the week, so day 1 allows 14.3 %. Red once today's budget is used, yellow at 80 % of it. The per-model windows come from the plan usage endpoint (`/api/oauth/usage`, asked at most every 5 minutes), because the mod API does not pass them. |

Hover `c`, `ctx`, `rwc`, `sc` or `cr` for an explanation above the band: what the label stands for in bold (`rwc = rewrite cost`), then the details on the lines below it, and `c` names the state in full (kept, warm, cooling, cold). Hover the plan limits for one line per window with what it is and when it resets: `5h 5-hour window · resets 1:50pm in 2h15m`, weekly ones ending `· budget today 57.1%` in the window's colour. On a subscription the prices show up as usage against your limits, not as a bill.

<img src="screenshots/hover-help.png" alt="Plan limits hover help above the band" width="686">

*Hovering the plan limits: one line per window with its reset time, the countdown, and today's budget for the weekly windows.*

## Commands

All commands are subcommands of `/session-band`. It runs at once, also while Claude works. Type `/session-band ` and the first letter of a subcommand: the typeahead lists the matching subcommands with what each does, and after `toasts`, `alerts`, `guard`, `ttl`, `keepwarm`, `handoff` or `compacts` their values.

- `/session-band keepwarm [hours|off]` keeps this chat's cache warm, 4 hours by default, with a small ping shortly before it would expire.
- Cold-send guard: a message into a chat over 150k tokens after its cache expired asks first: Send anyway, Compact first, or Cancel.
- `/session-band board` shows every local chat in one pane: waiting on you first, then working, then the ones whose cache cools soonest.
- `/session-band handoff` (or the `handoff` button) runs the bundled `session-handoff` skill, then clears the chat and starts the fresh one from the handoff. Typed while Claude works, the skill is queued until the turn ends; `/session-band handoff continue` then says to wait and does nothing.
- Compaction handoff: every compaction loses detail, so a chat that was compacted 10 times goes on in a fresh one. The band does not break into running work for it. From the 10th compaction on it tells Claude that a handoff is due, in the first tool result of each turn, again after each further compaction, and with each prompt: finish the current step and check it, let running commands, background tasks and subagents finish, then write the handoff with the session-handoff skill, with everything a fresh session needs. Once Claude has written it, the band clears the chat and continues from the handoff, once and without a question. It does so once per chat: a message you type before the clear keeps the chat, and later compactions of it hand off no more. It does not start while another handoff waits for `c`. It counts `/compact` and automatic compactions of the main conversation, not those of subagents. No compaction event reaches an installed mod in a Team or Enterprise organization, so the band watches the requests: after a compaction the context has no size until the next response, and the conversation opens with the compaction's summary. The band then compares that first message with the one it saw before. So a `/compact` typed while the chat is idle counts with the next request. The count belongs to the chat: it survives a mod reload and a restart, and the chat after a clear starts at 0. A chat from before this version starts at 0 with its next request. `/session-band compacts <n>` changes the count, `/session-band compacts off` turns it off. With `compacts 1` every compaction hands off, because each fresh chat starts at 0 again.
- The `A` button at the right end of the band toggles [autonomous mode](#autonomous-mode-a): handoffs are cleared and continued without you.
- `/session-band` shows status and settings, including whether toasts and alerts are on and the exact command to switch each, and how often this chat was compacted: `ttl 5|60|auto`, `guard on|off`, `big 150k`, `alerts [on|off]`, `toasts [on|off]`, `compacts <n|off>`.
- Alerts are off by default. They are the unasked toasts: a big cache about to go cold, and another chat waiting on you. `/session-band alerts` toggles them.
- Toasts are on by default. `/session-band toasts off` mutes every toast of the band, errors included; the band and footer still show the state. `/session-band toasts` toggles them.
- Earlier versions had `/cache`, `/keepwarm`, `/board` and `/handoff`. They are gone; use the subcommands above.

## Autonomous mode (A)

Autonomous mode lets one chat work through a long task in several fresh contexts while you are away. Each time Claude ends a turn with a handoff, the band clears the chat and starts the next one from that handoff, without a click from you.

It needs the [session-handoff](../../skills/session-handoff) skill. That skill writes the handoff to a file under `~/.claude/handoffs/`, so the work state survives the clear and the fresh chat gets a one-line resume prompt. Its consume step marks the file `status: consumed`, so the band never continues the same handoff twice.

### Turn it on

Press `A` at the right end of the band. A toast confirms it. While A is on, the button is drawn as the primary button and the footer shows `autonomous`. Press `A` again to turn it off.

A lasts for the current Claude Code process only. It is not saved, so a restart or a new window starts with A off.

Another tool can turn A on for a chat with a command file, `~/.claude/mods-data/session-band/commands/<session id>.json` with the content `{"cmd":"auto","at":<Unix time in milliseconds>}` (UTF-8 without a BOM). The band reads it within 2 seconds and ignores one older than 30 seconds. It turns A on only. While A is already on it leaves A and its loop count as they are. While a handoff waits for `c` it does nothing, also during a running turn, because A would clear that chat as soon as it is idle. The chat's live file (`live/<session id>.json`, field `auto`) shows the result. The afk-shutdown watcher uses this for the sessions it looks after and adds `"by":"afk-shutdown"`. With that field, also when A was already on, the hidden context block and the continuation prompt get one more sentence, until A goes off: skip actions that need your approval (deploy, publish, send, delete, force-push, production changes) unless you already approved them, and record each skipped one as an open step. A chat the band cleared would otherwise have no such limit until the watcher's next message. The live file shows it as `autoBy`.

### What changes while A is on

- Each prompt carries one more hidden context block: nobody is at the keyboard, do not ask or wait for "proceed" or "go", decide with your own recommendation and continue. The continuation prompt after a clear ends with the same text. It is not a system prompt section, because the built-in `cc-plugin-sec-default` skips `prompt.compose` for installed mods; a turn that starts without a prompt (a task notification) does not get it.
- Every `AskUserQuestion` is refused. The refusal tells Claude to pick its recommended option and continue.
- After a handoff turn, the band does not ask "Clear and continue?". It does that by itself.
- The cold-send guard does not ask. A message into a big chat with a cold cache is sent as typed.

### The loop

1. Claude ends a turn and a handoff is ready. That is a handoff file written in this turn (by the session-handoff skill, or any file the band detects as a handoff), or the answer of a `/session-band handoff` turn.
2. The band waits until the chat is idle: 3 seconds after the turn end, no permission prompt or question waiting on you, no background agents running, no handoff still queued.
3. The band runs `/clear` and sends the resume line as your message: `Continue from session handoff: read <file>, consume it with session-handoff, do not re-explore.`
4. The fresh chat consumes the handoff and works. If it ends with a new handoff, the loop goes to step 1.

The band tells Claude to write a handoff only when the compaction count is reached (`/session-band compacts`). Other handoffs come from you (`/session-band handoff`, the `h` button), from a hook of your own (for example at a context size), or from the handoff itself, when its remaining steps say to hand off again.

### When A turns itself off

| Event | Toast |
| --- | --- |
| A turn ends without a handoff and with no background work left. Claude found nothing left to do, or the turn broke off. | `Autonomous mode off: the turn ended without a handoff.` |
| The turn's answer ends with an afk-shutdown end line (`[afk-shutdown] DONE handoff=...` or `BLOCKED ...`), or an earlier answer of the turn did and a Stop hook added a short one after it. The afk-shutdown watcher counts the session as finished, so continuing would start new work while the PC waits to shut down. The handoff waits for `c`. | `Autonomous mode off: the turn ended with the afk-shutdown end line, so this session is finished. The handoff waits for c.` |
| `/clear` failed. The band stops instead of retrying. | `Autonomous mode off: clear and continue failed.` |
| A third handoff is ready within 15 minutes, for example a chain of "check again later" handoffs. The band does not continue it; it waits for `c`. | `Autonomous mode off: 3 handoffs in 15 minutes, possible loop. The handoff waits for c.` |

Background work keeps A on when a turn ends without a handoff: a running subagent, a background shell (started with `run_in_background`, or moved to the background by the Bash timeout), or a Desktop side session this chat started or sent a message to (a proposal card the user has not started does not count). Claude Code wakes Claude when the task finishes, and that turn decides. The band forgets a shell when a turn starts with its task notification, a side session when a turn starts with its "finished a turn" report, and either one 2 hours after it started, because a notification Claude reads inside a busy turn is not visible to the band. Clear and continue does not wait for shells or side sessions, only for subagents. Classic `Stop` hooks list background tasks too, but they do not reach a plugin you install where an organization manages Claude Code, so the band does not use them.

### Before you leave a chat on A

- Run the chat in auto mode, or with the permission rules it needs. Permission prompts still follow the permission mode, and the loop waits while one is open.
- The A prompt tells Claude not to wait for approval. Where your `CLAUDE.md` asks for a confirmation first (push, delete, deploy), Claude now decides by itself. To block an action for sure, use a deny rule in the permission settings, not an instruction.

## Changes from Cache Keeper

- Short band labels (`c`, `rwc`, `sc`, `w`) so the band fits next to the prompt, session cost before the plan limits.
- Hover help for the short labels: the key in bold, the details on their own lines. The help opens above the band, so the hovered text does not move.
- Handoff files: when Claude writes a `session-handoff.md`, a `restart-packet.md` (also with a suffix, like `session-handoff-pve.md`) or a file under `handoffs/`, the band shows `handoff running` while Claude still works, and offers to clear and continue from that file once the turn ends. A message you send mid-turn does not drop it. Any header format works; only a header marked `status: consumed` (or another non-active status) is skipped. If a handoff turn ends on a short answer (a Stop hook added a tail), the turn's last answer text of handoff length is used instead, else the last handoff file written in the session. The fresh chat gets a short "read this file" prompt instead of the whole text.
- Renamed to `session-band`. Data lives in `~/.claude/mods-data/session-band/`.
- Earlier versions of this fork were called `cache-status`. To switch, run `/plugin uninstall cache-status@claude-forge`, then install `session-band@claude-forge` and restart each chat. Nothing reads `~/.claude/mods-data/cache-status/` any more, so you can delete that folder once no chat runs the old mod.

## Where the data lives

Everything stays on your machine, under `~/.claude/mods-data/`. The mod makes no network calls of its own. Keep-warm pings are small model requests, sent only while `/session-band keepwarm` is on.

## License

MIT. See [LICENSE](LICENSE). Original work copyright Nate Herk.

<br>

## 💜 Support

If you like this Project, consider supporting this and future work, which heavily relies on coffee:

<div align="center">
<a href="https://www.buymeacoffee.com/itbaer" target="_blank"><img src="https://github.com/user-attachments/assets/64107f03-ba5b-473e-b8ad-f3696fe06002" alt="Buy Me A Coffee" style="height: 60px; max-width: 217px;"></a>
<br>
<a href="https://www.paypal.com/donate/?hosted_button_id=5XXRC7THMTRRS" target="_blank">Donate via PayPal</a>
</div>
