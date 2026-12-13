import { Bot, loadConfig, type BotModule, type Endpoint, type EndpointEntry } from '@dabbot/core';
import { CommandService } from '@dabbot/commands';
import { DiscordEndpoint, type DiscordEndpointConfig } from '@dabbot/adapter-discord';
import { TelegramEndpoint, type TelegramEndpointConfig } from '@dabbot/adapter-telegram';
import { IrcEndpoint, type IrcEndpointConfig } from '@dabbot/adapter-irc';
import { SlackEndpoint, type SlackEndpointConfig } from '@dabbot/adapter-slack';
import calc from '@dabbot/module-calc';
import manage from '@dabbot/module-manage';
import onconnect from '@dabbot/module-onconnect';
import sed from '@dabbot/module-sed';
import streamnotify from '@dabbot/module-streamnotify';
import webapi from '@dabbot/module-webapi';

const adapters: Record<string, (entry: EndpointEntry) => Endpoint> = {
    discord: (entry) => new DiscordEndpoint(entry as unknown as DiscordEndpointConfig),
    telegram: (entry) => new TelegramEndpoint(entry as unknown as TelegramEndpointConfig),
    irc: (entry) => new IrcEndpoint(entry as unknown as IrcEndpointConfig),
    slack: (entry) => new SlackEndpoint(entry as unknown as SlackEndpointConfig),
};

// Local modules ship in the registry; npm-installed modules can be added here too.
const modules: Record<string, BotModule<never>> = {
    manage: manage as BotModule<never>,
    sed: sed as BotModule<never>,
    calc: calc as BotModule<never>,
    onconnect: onconnect as BotModule<never>,
    webapi: webapi as BotModule<never>,
    streamnotify: streamnotify as BotModule<never>,
};

async function main(): Promise<void> {
    const configPath = process.env.DABBOT_CONFIG ?? 'config.v2.json';
    const config = loadConfig(configPath);

    const bot = new Bot({
        storageDir: process.env.DABBOT_STORAGE_DIR ?? config.storageDir ?? './storage',
        logLevel: config.logLevel ?? 'info',
        owners: config.owners ?? [],
    });

    CommandService.install(bot);

    for (const entry of config.endpoints) {
        const factory = adapters[entry.platform.toLowerCase()];
        if (!factory) {
            throw new Error(`Unknown platform '${entry.platform}'. Available: ${Object.keys(adapters).join(', ')}`);
        }
        bot.addEndpoint(factory(entry));
    }

    await bot.init();

    for (const entry of config.modules ?? []) {
        const mod = modules[entry.name];
        if (!mod) {
            bot.log.error(`Unknown module '${entry.name}'. Available: ${Object.keys(modules).join(', ')}`);
            continue;
        }
        try {
            await bot.loadModule(mod, { options: entry.options, endpoints: entry.endpoints });
        } catch (err) {
            bot.log.error(`Module '${entry.name}' failed to load (continuing without it):`, err);
        }
    }

    await bot.connect();

    let shuttingDown = false;
    const shutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        bot.log.info(`received ${signal}`);
        void bot.shutdown().finally(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

    process.on('unhandledRejection', (reason) => {
        bot.log.error('unhandled rejection:', reason);
    });
}

main().catch((err) => {
    console.error('Fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
});
