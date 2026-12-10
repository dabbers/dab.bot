/**
 * Cross-module dependency injection without import cycles: a package exports a
 * ServiceKey, registers the implementation on the bot, and consumers look it up.
 */
export class ServiceKey<T> {
    declare private _type: T;
    constructor(readonly description: string) {}
}
