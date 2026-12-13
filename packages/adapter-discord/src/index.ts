import {
    Endpoint,
    ReplyTracker,
    createTrackedReply,
    normalizeOutgoing,
    type Attachment,
    type Capabilities,
    type ChatChannel,
    type ChatUser,
    type CommandArgDef,
    type InteractionEvent,
    type MessageEvent,
    type NativeCommandDef,
    type Outgoing,
    type OutgoingMessage,
    type ReplyOptions,
    type ReplyToInfo,
    type SendOptions,
    type SentMessage,
} from '@dabbot/core';
import * as Discord from 'discord.js';

export interface DiscordEndpointConfig {
    id?: string;
    token: string;
    commandPrefix?: string;
    /**
     * Register slash commands to a single guild instead of globally.
     * Guild commands update instantly; global commands can take up to an hour.
     */
    commandGuildId?: string;
    /**
     * Emit join/leave events. Requires the privileged "Server Members Intent"
     * to be enabled in the Discord developer portal. Default false.
     */
    memberEvents?: boolean;
}

interface DiscordPayload {
    content?: string;
    embeds?: Discord.EmbedBuilder[];
    components?: Discord.ActionRowBuilder<Discord.MessageActionRowComponentBuilder>[];
}

const CAPABILITIES: Capabilities = {
    nativeCommands: true,
    buttons: true,
    embeds: true,
    edits: true,
    reactions: true,
    dms: true,
    threads: true,
    joinChannels: false,
};

export class DiscordEndpoint extends Endpoint {
    readonly platform = 'discord';
    readonly capabilities = CAPABILITIES;

    private client: Discord.Client | null = null;
    private readonly config: DiscordEndpointConfig;
    private pendingNative: NativeCommandDef[] | null = null;
    private readonly tracker = new ReplyTracker();

    constructor(config: DiscordEndpointConfig) {
        super(config.id ?? 'discord', config.commandPrefix ?? '!');
        this.config = config;
    }

    get native(): Discord.Client {
        if (!this.client) throw new Error('Discord client not connected yet');
        return this.client;
    }

    get me(): ChatUser | null {
        const user = this.client?.user;
        return user ? this.toUser(user) : null;
    }

    get isConnected(): boolean {
        return this.client?.isReady() ?? false;
    }

    async connect(): Promise<void> {
        const intents = [
            Discord.GatewayIntentBits.Guilds,
            Discord.GatewayIntentBits.GuildMessages,
            Discord.GatewayIntentBits.MessageContent,
            Discord.GatewayIntentBits.DirectMessages,
        ];
        if (this.config.memberEvents) intents.push(Discord.GatewayIntentBits.GuildMembers);

        const client = new Discord.Client({
            intents,
            // DM channels are never cached on startup; without these partials,
            // direct messages simply never fire MessageCreate.
            partials: [Discord.Partials.Channel, Discord.Partials.Message],
        });
        this.client = client;

        client.once(Discord.Events.ClientReady, () => {
            if (this.pendingNative) {
                const defs = this.pendingNative;
                this.pendingNative = null;
                void this.setNativeCommands(defs).catch((err) => this.emit('error', err));
            }
            this.emit('connected');
        });

        client.on(Discord.Events.Error, (err) => this.emit('error', err));
        client.on(Discord.Events.ShardDisconnect, () => this.emit('disconnected'));

        client.on(Discord.Events.MessageCreate, (message) => {
            if (message.author?.bot) return;
            this.emit('message', this.toMessageEvent(message));
        });

        client.on(Discord.Events.MessageUpdate, (oldMessage, message) => {
            if (message.partial || message.author?.bot) return;
            // Discord fires updates for embed unfurls etc.; only real edits count.
            if (!oldMessage.partial && oldMessage.content === message.content) return;
            const event = this.toMessageEvent(message);
            event.edited = true;
            this.emit('message', event);
        });

        client.on(Discord.Events.InteractionCreate, (interaction) => {
            if (interaction.isChatInputCommand()) {
                this.emit('interaction', this.toCommandEvent(interaction));
            } else if (interaction.isButton()) {
                this.emit('interaction', this.toComponentEvent(interaction, 'button'));
            } else if (interaction.isStringSelectMenu()) {
                this.emit('interaction', this.toComponentEvent(interaction, 'select'));
            }
        });

        if (this.config.memberEvents) {
            client.on(Discord.Events.GuildMemberAdd, (member) => {
                this.emit('join', {
                    type: 'join',
                    endpoint: this,
                    platform: this.platform,
                    user: this.toUser(member.user),
                    channel: { id: member.guild.id, name: member.guild.name, kind: 'channel' },
                    raw: member,
                });
            });
            client.on(Discord.Events.GuildMemberRemove, (member) => {
                this.emit('leave', {
                    type: 'leave',
                    endpoint: this,
                    platform: this.platform,
                    user: { id: member.id, name: member.user?.username ?? member.id },
                    channel: { id: member.guild.id, name: member.guild.name, kind: 'channel' },
                    raw: member,
                });
            });
        }

        await client.login(this.config.token);
    }

    async disconnect(): Promise<void> {
        await this.client?.destroy();
        this.emit('disconnected');
    }

    async send(channelId: string, content: Outgoing, options?: SendOptions): Promise<SentMessage> {
        const targetId = options?.thread ?? channelId;
        const channel = await this.native.channels.fetch(targetId);
        if (!channel || !channel.isTextBased() || !('send' in channel)) {
            throw new Error(`Discord channel '${targetId}' not found or not sendable`);
        }
        return this.wrapMessage(await channel.send(this.render(content)));
    }

    override messageRef(channelId: string, messageId: string): SentMessage {
        const messages = async (): Promise<Discord.MessageManager> => {
            const channel = await this.native.channels.fetch(channelId);
            if (!channel || !channel.isTextBased()) throw new Error(`Discord channel '${channelId}' not found`);
            return channel.messages as Discord.MessageManager;
        };
        return {
            id: messageId,
            channelId,
            endpoint: this,
            edit: async (content) => {
                await (await messages()).edit(messageId, this.renderEdit(content));
            },
            delete: async () => {
                await (await messages()).delete(messageId);
            },
        };
    }

    override async sendDM(userId: string, content: Outgoing): Promise<SentMessage> {
        const user = await this.native.users.fetch(userId);
        return this.wrapMessage(await user.send(this.render(content)));
    }

    override async setNativeCommands(defs: NativeCommandDef[]): Promise<void> {
        if (!this.isConnected) {
            this.pendingNative = defs;
            return;
        }
        const builders = defs.map((def) => this.buildSlashCommand(def).toJSON());
        const app = this.native.application;
        if (!app) throw new Error('Discord application not available');
        if (this.config.commandGuildId) {
            const guild = await this.native.guilds.fetch(this.config.commandGuildId);
            await guild.commands.set(builders);
        } else {
            await app.commands.set(builders);
        }
    }

    /** Build a slash command, mapping the arg schema to typed options (or one loose 'args' string). */
    private buildSlashCommand(def: NativeCommandDef): Discord.SlashCommandBuilder {
        const builder = new Discord.SlashCommandBuilder()
            .setName(def.name)
            .setDescription(def.description.slice(0, 100) || def.name);

        if (!def.args || def.args.length === 0) {
            builder.addStringOption((option) =>
                option.setName('args').setDescription('Arguments for the command').setRequired(false),
            );
            return builder;
        }

        // Discord requires required options before optional ones.
        const ordered = [...def.args].sort((a, b) => Number(b.required ?? false) - Number(a.required ?? false));
        for (const arg of ordered) {
            const apply = <T extends Discord.ApplicationCommandOptionBase>(option: T): T =>
                option
                    .setName(arg.name.toLowerCase())
                    .setDescription((arg.description ?? arg.name).slice(0, 100))
                    .setRequired(arg.required ?? false);

            switch (arg.type ?? 'string') {
                case 'integer':
                    builder.addIntegerOption((o) => {
                        apply(o);
                        if (arg.choices) o.addChoices(...arg.choices.map((c) => ({ name: c.label, value: Number(c.value) })));
                        return o;
                    });
                    break;
                case 'number':
                    builder.addNumberOption((o) => {
                        apply(o);
                        if (arg.choices) o.addChoices(...arg.choices.map((c) => ({ name: c.label, value: Number(c.value) })));
                        return o;
                    });
                    break;
                case 'boolean':
                    builder.addBooleanOption((o) => apply(o));
                    break;
                case 'user':
                    builder.addUserOption((o) => apply(o));
                    break;
                case 'channel':
                    builder.addChannelOption((o) => apply(o));
                    break;
                default:
                    builder.addStringOption((o) => {
                        apply(o);
                        if (arg.choices) o.addChoices(...arg.choices.map((c) => ({ name: c.label, value: String(c.value) })));
                        return o;
                    });
            }
        }
        return builder;
    }

    private wrapMessage(message: Discord.Message): SentMessage {
        return {
            id: message.id,
            channelId: message.channelId,
            endpoint: this,
            edit: async (content) => {
                await message.edit(this.renderEdit(content));
            },
            delete: async () => {
                await message.delete();
            },
        };
    }

    private toUser(user: Discord.User): ChatUser {
        return { id: user.id, name: user.globalName ?? user.username, account: user.username };
    }

    private toChannel(channel: Discord.Message['channel']): ChatChannel {
        if (channel.isDMBased()) {
            const recipient = 'recipient' in channel ? channel.recipient : null;
            return { id: channel.id, name: recipient?.username ?? 'dm', kind: 'dm' };
        }
        return {
            id: channel.id,
            name: 'name' in channel && channel.name ? channel.name : channel.id,
            kind: channel.isThread() ? 'thread' : 'channel',
        };
    }

    private toMessageEvent(message: Discord.Message): MessageEvent {
        const text = message.content ?? '';
        const isDM = message.channel.isDMBased();

        // Strip a leading mention of the bot so "@Bot cmd" works prefix-free.
        let addressedText: string | undefined;
        const meId = this.client?.user?.id;
        if (meId) {
            const mention = text.match(/^<@!?(\d+)>\s*/);
            if (mention && mention[1] === meId) addressedText = text.slice(mention[0].length);
        }
        if (isDM && addressedText === undefined) addressedText = text;

        let attachments: Attachment[] | undefined;
        if (message.attachments.size > 0) {
            attachments = [...message.attachments.values()].map((a) => ({
                url: a.url,
                kind: kindFromContentType(a.contentType),
                name: a.name ?? undefined,
                size: a.size,
            }));
        }

        let replyTo: ReplyToInfo | undefined;
        if (message.reference?.messageId) {
            const referenced = message.channel.messages?.cache.get(message.reference.messageId);
            replyTo = {
                id: message.reference.messageId,
                userId: referenced?.author?.id ?? message.mentions.repliedUser?.id,
                userName: referenced?.author?.username ?? message.mentions.repliedUser?.username,
                text: referenced?.content,
            };
        }

        const event: MessageEvent = {
            type: 'message',
            id: message.id,
            endpoint: this,
            platform: this.platform,
            text,
            addressedText,
            user: this.toUser(message.author),
            channel: this.toChannel(message.channel),
            isDM,
            attachments,
            replyTo,
            raw: message,
            reply: undefined as unknown as MessageEvent['reply'],
        };
        // Tracked: replies to an EDITED message update the originals in place.
        event.reply = createTrackedReply(this.tracker, event, async (content) =>
            this.wrapMessage(await message.reply(this.render(content))),
        );
        return event;
    }

    private interactionChannel(
        interaction: Discord.ChatInputCommandInteraction | Discord.ButtonInteraction | Discord.StringSelectMenuInteraction,
    ): ChatChannel {
        const channel = interaction.channel;
        if (!interaction.inGuild() || !channel) {
            return { id: interaction.channelId ?? `dm:${interaction.user.id}`, name: interaction.user.username, kind: 'dm' };
        }
        return {
            id: channel.id,
            name: 'name' in channel && channel.name ? channel.name : channel.id,
            kind: channel.isThread() ? 'thread' : 'channel',
        };
    }

    /**
     * The reply state machine that fixes "can only reply once": first response
     * uses reply() (or editReply() after a defer), every later call follows up.
     */
    private interactionReply(
        interaction: Discord.ChatInputCommandInteraction | Discord.ButtonInteraction | Discord.StringSelectMenuInteraction,
    ): (content: Outgoing, options?: ReplyOptions) => Promise<SentMessage> {
        let respondedAfterDefer = false;
        return async (content, options) => {
            const payload = this.render(content);
            const flags = options?.ephemeral ? Discord.MessageFlags.Ephemeral : undefined;
            if (interaction.replied) {
                return this.wrapMessage(await interaction.followUp({ ...payload, flags }));
            }
            if (interaction.deferred) {
                if (respondedAfterDefer) {
                    return this.wrapMessage(await interaction.followUp({ ...payload, flags }));
                }
                respondedAfterDefer = true;
                return this.wrapMessage(await interaction.editReply(payload));
            }
            const response = await interaction.reply({ ...payload, flags });
            return {
                id: interaction.id,
                channelId: interaction.channelId ?? '',
                endpoint: this,
                edit: async (newContent) => {
                    await response.edit(this.renderEdit(newContent));
                },
                delete: async () => {
                    await response.delete();
                },
            };
        };
    }

    private toCommandEvent(interaction: Discord.ChatInputCommandInteraction): InteractionEvent {
        // Structured values for typed commands; the loose 'args' string otherwise.
        const options: Record<string, string | number | boolean> = {};
        for (const entry of interaction.options.data) {
            if (entry.value !== undefined) options[entry.name] = entry.value;
        }
        const argText =
            interaction.options.getString('args') ??
            interaction.options.data
                .map((entry) => entry.value)
                .filter((value) => value !== undefined)
                .join(' ');

        return {
            type: 'interaction',
            kind: 'command',
            name: interaction.commandName,
            argText,
            options,
            endpoint: this,
            platform: this.platform,
            user: this.toUser(interaction.user),
            channel: this.interactionChannel(interaction),
            isDM: !interaction.inGuild(),
            raw: interaction,
            reply: this.interactionReply(interaction),
            defer: async () => {
                if (!interaction.deferred && !interaction.replied) await interaction.deferReply();
            },
        };
    }

    private toComponentEvent(
        interaction: Discord.ButtonInteraction | Discord.StringSelectMenuInteraction,
        kind: 'button' | 'select',
    ): InteractionEvent {
        return {
            type: 'interaction',
            kind,
            name: interaction.customId,
            argText: '',
            values: interaction.isStringSelectMenu() ? [...interaction.values] : undefined,
            endpoint: this,
            platform: this.platform,
            user: this.toUser(interaction.user),
            channel: this.interactionChannel(interaction),
            isDM: !interaction.inGuild(),
            raw: interaction,
            message: this.hostMessage(interaction),
            reply: this.interactionReply(interaction),
            defer: async () => {
                if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();
            },
        };
    }

    /** The message a pressed control sits on. Its first edit doubles as the interaction's acknowledgement. */
    private hostMessage(interaction: Discord.ButtonInteraction | Discord.StringSelectMenuInteraction): SentMessage {
        let viaInteraction = false;
        return {
            id: interaction.message.id,
            channelId: interaction.message.channelId,
            endpoint: this,
            edit: async (content) => {
                const payload = this.renderEdit(content);
                if (!interaction.replied && !interaction.deferred) {
                    viaInteraction = true;
                    await interaction.update(payload);
                } else if (viaInteraction || (interaction.deferred && !interaction.replied)) {
                    // update()/deferUpdate() bind the interaction's "reply" to the host message.
                    viaInteraction = true;
                    await interaction.editReply(payload);
                } else {
                    await interaction.message.edit(payload);
                }
            },
            delete: async () => {
                await interaction.message.delete();
            },
        };
    }

    /** Edits replace the whole message, so parts the new content lacks must be cleared explicitly. */
    private renderEdit(content: Outgoing): Required<DiscordPayload> {
        return { content: '', embeds: [], components: [], ...this.render(content) };
    }

    /** Render blocks natively: embeds for structure, real buttons for actions. */
    private render(content: Outgoing): DiscordPayload {
        const message: OutgoingMessage = normalizeOutgoing(content);
        if (!message.blocks || message.blocks.length === 0) {
            return { content: message.text ?? '' };
        }

        const contentParts: string[] = [];
        const components: Discord.ActionRowBuilder<Discord.MessageActionRowComponentBuilder>[] = [];
        let embed: Discord.EmbedBuilder | null = null;
        const description: string[] = [];

        for (const block of message.blocks) {
            switch (block.type) {
                case 'heading':
                    embed ??= new Discord.EmbedBuilder();
                    if (!embed.data.title) embed.setTitle(block.text);
                    else description.push(`**${block.text}**`);
                    break;
                case 'text':
                    if (embed) description.push(block.text);
                    else contentParts.push(block.text);
                    break;
                case 'fields':
                    embed ??= new Discord.EmbedBuilder();
                    embed.addFields(
                        block.fields.slice(0, 25).map((f) => ({
                            name: f.label.slice(0, 256),
                            value: f.value.slice(0, 1024) || '​',
                            inline: true,
                        })),
                    );
                    break;
                case 'code': {
                    const fenced = `\`\`\`${block.language ?? ''}\n${block.text}\n\`\`\``;
                    if (embed) description.push(fenced);
                    else contentParts.push(fenced);
                    break;
                }
                case 'image':
                    embed ??= new Discord.EmbedBuilder();
                    if (!embed.data.image) embed.setImage(block.url);
                    else description.push(block.url);
                    break;
                case 'actions': {
                    let buttonRow = new Discord.ActionRowBuilder<Discord.MessageActionRowComponentBuilder>();
                    const flushButtons = (): void => {
                        if (buttonRow.components.length > 0) {
                            components.push(buttonRow);
                            buttonRow = new Discord.ActionRowBuilder<Discord.MessageActionRowComponentBuilder>();
                        }
                    };
                    for (const element of block.elements) {
                        if (element.type === 'select') {
                            // Selects occupy a full action row of their own.
                            flushButtons();
                            const menu = new Discord.StringSelectMenuBuilder()
                                .setCustomId(element.payload.slice(0, 100))
                                .addOptions(
                                    element.options.slice(0, 25).map((o) => ({
                                        label: o.label.slice(0, 100),
                                        value: o.value.slice(0, 100),
                                    })),
                                );
                            if (element.placeholder) menu.setPlaceholder(element.placeholder.slice(0, 150));
                            components.push(
                                new Discord.ActionRowBuilder<Discord.MessageActionRowComponentBuilder>().addComponents(menu),
                            );
                        } else if (element.type === 'link') {
                            buttonRow.addComponents(
                                new Discord.ButtonBuilder()
                                    .setStyle(Discord.ButtonStyle.Link)
                                    .setLabel(element.label.slice(0, 80))
                                    .setURL(element.url),
                            );
                            if (buttonRow.components.length === 5) flushButtons();
                        } else {
                            buttonRow.addComponents(
                                new Discord.ButtonBuilder()
                                    .setStyle(Discord.ButtonStyle.Primary)
                                    .setLabel(element.label.slice(0, 80))
                                    .setCustomId(element.payload.slice(0, 100)),
                            );
                            if (buttonRow.components.length === 5) flushButtons();
                        }
                    }
                    flushButtons();
                    break;
                }
            }
        }

        if (embed && description.length > 0) embed.setDescription(description.join('\n').slice(0, 4096));

        const payload: DiscordPayload = {};
        if (contentParts.length > 0) payload.content = contentParts.join('\n').slice(0, 2000);
        if (embed) payload.embeds = [embed];
        if (components.length > 0) payload.components = components.slice(0, 5);
        if (!payload.content && !payload.embeds && !payload.components) payload.content = message.text ?? '​';
        return payload;
    }
}

function kindFromContentType(contentType: string | null): Attachment['kind'] {
    if (!contentType) return 'file';
    if (contentType.startsWith('image/')) return 'image';
    if (contentType.startsWith('video/')) return 'video';
    if (contentType.startsWith('audio/')) return 'audio';
    return 'file';
}
