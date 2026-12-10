export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export class Logger {
    constructor(
        private readonly scope: string,
        public level: LogLevel = 'info',
    ) {}

    child(scope: string): Logger {
        const child = new Logger(`${this.scope}:${scope}`, this.level);
        return child;
    }

    debug(message: string, ...args: unknown[]): void {
        this.write('debug', message, args);
    }

    info(message: string, ...args: unknown[]): void {
        this.write('info', message, args);
    }

    warn(message: string, ...args: unknown[]): void {
        this.write('warn', message, args);
    }

    error(message: string, ...args: unknown[]): void {
        this.write('error', message, args);
    }

    private write(level: LogLevel, message: string, args: unknown[]): void {
        if (ORDER[level] < ORDER[this.level]) return;
        const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${this.scope}] ${message}`;
        const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
        sink(line, ...args);
    }
}
