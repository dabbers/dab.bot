# dab.bot

A modular chat bot that speaks Discord, Telegram, IRC, and Slack natively through one adapter contract. Modules describe *what* to say as structured blocks; each adapter renders them in its platform's most native form — embeds and buttons on Discord, HTML and inline keyboards on Telegram, plain lines on IRC.

## Layout

```
packages/core/             kernel: events, blocks, endpoint contract, storage, auth, module host
packages/commands/         opt-in declarative command framework (routing, levels, throttle, native sync)
packages/testkit/          in-memory TestEndpoint for driving the bot in tests
packages/adapter-discord/  discord.js 14
packages/adapter-telegram/ grammY
packages/adapter-irc/      irc-framework 4
packages/adapter-slack/    Slack Socket Mode + Block Kit
modules/                   first-party modules (manage, sed, calc, onconnect, webapi, streamnotify)
apps/bot/                  the runnable: config -> endpoints + modules -> connect
```

## Running

Requires Node 24+ (pinned in `.node-version`; `fnm use` picks it up). Run `npm run check` for typecheck + tests.

```
npm install
copy config.sample.v2.json config.v2.json   # then fill in tokens and owners
npm start                                   # or: npm run dev (watch mode)
```

Useful scripts: `npm run typecheck`, `npm test`.

## Docker / Dokploy

The `Dockerfile` builds a self-contained image (no build step; runs through tsx). It ships `config.docker.json` as `/config/config.json`, in which every secret is a `${VAR}` reference, so the container is configured purely with environment variables:

| Variable | Purpose |
|---|---|
| `DISCORD_TOKEN`, `DISCORD_OWNER_ID` | Discord bot token and your user id |
| `TELEGRAM_TOKEN`, `TELEGRAM_OWNER_ID` | Telegram bot token and your numeric id |
| `IRC_NICKSERV_PASSWORD` | NickServ identify password |
| `OPENEXCHANGERATES_APP_ID` | optional; enables currency in `calc` |
| `LOG_LEVEL` | optional; default `info` |

In Dokploy: create an Application from this repo with build type *Dockerfile*, set the variables under **Environment**, and add a **Volume Mount** at `/data` (grants, custom commands and cached rates live there — without it they are lost on every redeploy). No domain or port is needed unless you enable `webapi`. To change endpoints or modules, edit `config.docker.json`, or add a **File Mount** at `/config/config.json` with your own config.

`${NAME}` and `${NAME:-default}` work in any string of any config file, not just in Docker; a missing variable without a default stops startup with a message naming it. `DABBOT_CONFIG` and `DABBOT_STORAGE_DIR` override the config path and storage directory.

## Concepts

- **Endpoint** — one connection to a platform. Adapters normalize incoming events into a shared envelope (`message`, `interaction`, `join`, `leave`) with *stable string ids* for users and channels, declare a `capabilities` object, and expose the raw client via `endpoint.native` as the escape hatch.
- **Blocks** — outgoing rich content: `heading`, `text`, `fields`, `code`, `image`, `actions(button|link|selectMenu)`. Buttons and selects route back as `interaction` events with your payload; on IRC buttons degrade to a "type !cmd" hint via the button's `fallback`, selects to an option list.
- **Reply** — `event.reply()` is safe to call any number of times on every platform and returns a `SentMessage` handle with `edit()`/`delete()` for live-updating messages. Discord interaction lifecycles (defer / editReply / followUp) are handled inside the adapter.
- **Edits propagate** — when a user edits a message that invoked a command (or a `??` eval line), the handler re-runs and its replies transparently *edit the bot's original responses* instead of double-posting. Incoming messages also carry `attachments` and `replyTo` context where the platform provides them.
- **Command controls** — `ctx.ui.button(label, "roll 20")` and `ctx.ui.select("roll", [...])` make controls that run a command as whoever uses them, through the normal level, throttle and argument checks; text-only platforms show the command to type instead. Pass `{ update: true }` and the command's reply replaces the message the control sits on (a counter, a pager, a poll) instead of posting a new one.
- **Live messages** — `ctx.live(key, content, { every? })` posts a named message, or updates it in place if it already exists; locations persist across restarts. Anything can refresh it later: `bot.live.update(key, content)` pushes new content, `bot.live.refresh(key)` re-runs the command that created it, `every` does that on a timer (minimum 15 s), and the webapi module exposes both over HTTP (`POST /live/<key>/refresh`, and `POST /live/<key>` with text or `{ text, blocks }` when webapi auth is configured). One key can be shown in many places: run `mirror <key>` in any channel on any endpoint (or call `bot.live.mirror(key, endpointId, channelId)`) and that copy stays in sync with the rest — an update, a refresh, or an `{ update: true }` button pressed on any copy changes all of them together, and a copy whose endpoint was offline catches up when it reconnects. `lives`, `unmirror <key>` and `dellive <key>` manage them from chat. On IRC an update is a new line.
- **Auth** — levels 1 (everyone), 2 (trusted), 3 (admin). Owners come from config; everything else is a persisted grant (`!grant <user-id> <level>`), so admins can add admins. Granters can assign levels below their own; owners can assign up to 3.
- **Commands** — the core kernel knows nothing about commands. The `@dabbot/commands` service routes prefixed text (`!cmd`), addressed messages (`@bot cmd`, DMs need no prefix), and native invocations (Discord slash, Telegram menu) to one handler, and bulk-syncs definitions to platforms that support native registration. Commands may declare a typed arg schema (`args: [{ name, type, required, choices, rest }]`) that renders as real typed slash-command options on Discord and parses positionally from text elsewhere; parsed values arrive in `ctx.options`, and bad input gets an automatic usage reply.

## Slack

Create a Slack app with Socket Mode enabled (no public URL needed), then add an endpoint:

```json
{ "platform": "slack", "id": "slack", "botToken": "${SLACK_BOT_TOKEN}", "appToken": "${SLACK_APP_TOKEN}", "commandPrefix": "!" }
```

- **Tokens:** `botToken` is the bot token (`xoxb-`); `appToken` is an app-level token (`xapp-`) with `connections:write`.
- **Bot scopes:** `chat:write`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `users:read`, `channels:read`, plus `commands` for slash commands, `im:write` for DMs and `channels:join` for `joinchan`.
- **Event subscriptions:** `message.channels`, `message.groups`, `message.im`, `message.mpim`; turn on Interactivity for buttons and menus.
- **Slash commands:** Slack only lets you declare these in the app settings, so they are not synced. Any you declare there are routed to the command of the same name; `!cmd` and `@bot cmd` work without declaring anything.
- **File attachments** arrive as `url_private` links, which need the bot token to download, so `importcmds` does not work from Slack yet.

## Writing a module

Modules are plain typed packages — import the SDK, no runtime injection tricks:

```ts
import { defineModule, heading, actions, button } from '@dabbot/core';
import { CommandsKey } from '@dabbot/commands';

export default defineModule<{ greeting?: string }>({
    name: 'hello',
    setup(ctx) {
        // events: auto-detached on unload, errors boxed
        ctx.onMessage(async (ev) => {
            if (ev.text.includes('hello')) await ev.reply(ctx.options.greeting ?? 'hi!');
        });

        // commands (optional service)
        ctx.getService(CommandsKey).add({
            name: 'poke',
            description: 'Poke the bot',
            handler: (cctx) => cctx.reply({
                blocks: [heading('hey'), actions(button('Poke back', 'hello:poke', '!poke'))],
            }),
        });

        // button presses come back as interactions
        ctx.onInteraction(async (ev) => {
            if (ev.kind === 'button' && ev.name === 'hello:poke') await ev.reply('ouch');
        });

        ctx.storage.set('loads', ctx.storage.get('loads', 0) + 1); // persisted per-module store
        return () => { /* optional cleanup on unload */ };
    },
});
```

Register it in `apps/bot/src/index.ts` and reference it from `config.v2.json`:

```json
{ "name": "hello", "options": { "greeting": "yo" }, "endpoints": ["discord"] }
```

## First-party modules

- **manage** — `grant`/`revoke`/`level`/`grants`, chat-defined commands (`addcmd name <js>`, persisted as data; a bare expression such as `addcmd hi "hello"` replies with its value; `addcmd greet(name, times:int=1, mood:happy|sad?, ...note?) <js>` declares named parameters that are local variables in the code and real typed options on Discord; `showcmd name` prints a definition back; `ui` builds interactive replies where every control is a command, e.g. `addcmd roll(sides:int=6) => [ui.heading("d" + sides), ui.button("d20", "roll 20"), ui.select("roll", ["4", "8"], "Sides")]` — real buttons and menus on Discord/Telegram, `d20: type !roll 20` on IRC (module code gets the same builders as `ctx.ui`); `importcmds` loads a whole JSON file of them from a message attachment), `modules`, `announce`, `joinchan`, and the `??` eval REPL (level 3 only, deliberately unsandboxed — it's the owner's REPL).
- **sed** — `s/typo/fix/` corrections against recent channel history.
- **calc** — `calc <expression>`: arithmetic, functions, unit conversion, number bases, and currency (`calc 45 gb / 4 hours`, `calc 60 f to c`, `calc 15 usd to eur`). Backed by [dabbers/MathParser](https://github.com/dabbers/MathParser) compiled to WebAssembly and vendored in `modules/calc/vendor/mathparser` (see the README there to rebuild). Currency needs `options.openExchangeRatesAppId`; rates are cached in module storage and refreshed every `ratesRefreshHours` (default 12).
- **onconnect** — run actions on connect (join channels, NickServ identify via `raw`, announce).
- **webapi** — shared HTTP(S) server; other modules mount routes via the `WebApiKey` service. Basic auth is actually verified now.
- **streamnotify** — Twitch stream announcements via EventSub webhooks (the old PubSubHubbub API was shut down by Twitch in 2021). Mounts `/twitch` on webapi; create `stream.online`/`stream.offline` subscriptions externally (Twitch CLI) pointing at it, with `options.secret` matching the subscription secret.

## Migrating from v1

The v1 bot was removed from the tree; its last version is commit `ddfcf63` (`git show ddfcf63:config.sample.json`, `git checkout ddfcf63 -- src` to bring it back). Differences that matter when porting a v1 `config.json`:

- Endpoints declare `platform` + unique `id`; connection details are flat fields (no `connectionString` arrays).
- `managers` regex auth is replaced by `owners` (config) + persisted grants (`!grant`).
- Per-endpoint modules become `endpoints: [...]` on the module entry.
- Serialized command functions in `storage/botcmd.json` are replaced by `addcmd` data in `storage/module-manage.json`; re-add custom commands once via chat.
