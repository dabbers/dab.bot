/**
 * Minimal type shim for irc-framework (no official types).
 * Only the surface this adapter uses is declared.
 */
declare module 'irc-framework' {
    export interface ConnectOptions {
        host: string;
        port?: number;
        tls?: boolean;
        nick: string;
        username?: string;
        gecos?: string;
        password?: string;
        account?: { account: string; password: string };
        auto_reconnect?: boolean;
        auto_reconnect_max_retries?: number;
        rejectUnauthorized?: boolean;
    }

    export interface IrcMessageEventArgs {
        nick: string;
        ident: string;
        hostname: string;
        target: string;
        message: string;
        type: 'privmsg' | 'notice' | 'action';
        account?: string;
        tags: Record<string, string>;
        reply(message: string): void;
    }

    export interface IrcChannelUserEventArgs {
        nick: string;
        ident: string;
        hostname: string;
        channel: string;
        message?: string;
        kicked?: string;
    }

    export interface IrcQuitEventArgs {
        nick: string;
        ident: string;
        hostname: string;
        message?: string;
    }

    export class Client {
        connected: boolean;
        user: { nick: string; username: string; host: string };
        connect(options: ConnectOptions): void;
        quit(message?: string): void;
        join(channel: string, key?: string): void;
        part(channel: string, message?: string): void;
        say(target: string, message: string): void;
        action(target: string, message: string): void;
        notice(target: string, message: string): void;
        raw(line: string): void;
        on(event: string, handler: (...args: never[]) => void): void;
        on(event: 'registered', handler: () => void): void;
        on(event: 'close', handler: () => void): void;
        on(event: 'message', handler: (event: IrcMessageEventArgs) => void): void;
        on(event: 'join', handler: (event: IrcChannelUserEventArgs) => void): void;
        on(event: 'part', handler: (event: IrcChannelUserEventArgs) => void): void;
        on(event: 'kick', handler: (event: IrcChannelUserEventArgs) => void): void;
        on(event: 'quit', handler: (event: IrcQuitEventArgs) => void): void;
    }
}
