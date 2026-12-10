import { EventEmitter } from 'node:events';

/** A minimal type-safe wrapper over Node's EventEmitter. */
export class TypedEmitter<TMap extends Record<string, unknown[]>> {
    private readonly emitter = new EventEmitter();

    constructor() {
        // Module handlers can stack up; the default 10-listener warning is noise here.
        this.emitter.setMaxListeners(200);
    }

    on<K extends keyof TMap & string>(event: K, listener: (...args: TMap[K]) => void): this {
        this.emitter.on(event, listener as (...args: unknown[]) => void);
        return this;
    }

    once<K extends keyof TMap & string>(event: K, listener: (...args: TMap[K]) => void): this {
        this.emitter.once(event, listener as (...args: unknown[]) => void);
        return this;
    }

    off<K extends keyof TMap & string>(event: K, listener: (...args: TMap[K]) => void): this {
        this.emitter.off(event, listener as (...args: unknown[]) => void);
        return this;
    }

    emit<K extends keyof TMap & string>(event: K, ...args: TMap[K]): boolean {
        return this.emitter.emit(event, ...args);
    }

    listenerCount(event: keyof TMap & string): number {
        return this.emitter.listenerCount(event);
    }

    removeAllListeners(): this {
        this.emitter.removeAllListeners();
        return this;
    }
}
