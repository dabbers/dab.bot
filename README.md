# dab.bot

A modular chat bot that speaks Discord, Telegram, and IRC natively through one adapter contract. Modules describe *what* to say as structured blocks; each adapter renders them in its platform's most native form — embeds and buttons on Discord, HTML and inline keyboards on Telegram, plain lines on IRC.

## Layout

```
packages/core/             kernel: events, blocks, endpoint contract, storage, auth, module host
packages/commands/         opt-in declarative command framework (routing, levels, throttle, native sync)
packages/testkit/          in-memory TestEndpoint for driving the bot in tests
packages/adapter-discord/  discord.js 14
packages/adapter-telegram/ grammY
packages/adapter-irc/      irc-framework 4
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
- **Auth** — levels 1 (everyone), 2 (trusted), 3 (admin). Owners come from config; everything else is a persisted grant (`!grant <user-id> <level>`), so admins can add admins. Granters can assign levels below their own; owners can assign up to 3.
- **Commands** — the core kernel knows nothing about commands. The `@dabbot/commands` service routes prefixed text (`!cmd`), addressed messages (`@bot cmd`, DMs need no prefix), and native invocations (Discord slash, Telegram menu) to one handler, and bulk-syncs definitions to platforms that support native registration. Commands may declare a typed arg schema (`args: [{ name, type, required, choices, rest }]`) that renders as real typed slash-command options on Discord and parses positionally from text elsewhere; parsed values arrive in `ctx.options`, and bad input gets an automatic usage reply.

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

- **manage** — `grant`/`revoke`/`level`/`grants`, chat-defined commands (`addcmd name <js>`, persisted as data; a bare expression such as `addcmd hi "hello"` replies with its value), `modules`, `announce`, `joinchan`, and the `??` eval REPL (level 3 only, deliberately unsandboxed — it's the owner's REPL).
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
