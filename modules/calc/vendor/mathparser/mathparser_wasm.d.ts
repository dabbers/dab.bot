/* tslint:disable */
/* eslint-disable */

export type CalcValue =
| { type: "number"; value: number; unit: string | null }
| { type: "text"; text: string };

export type CalcErrorKind =
| "Syntax"
| "UnknownIdentifier"
| "InvalidArguments"
| "UnitMismatch"
| "Math"
| "MissingRate";

export interface CalcSuccess {
    ok: true;
    /** Raw input, unchanged. */
    input: string;
    /** Canonical rendering of what was parsed, e.g. `(15 United States Dollars) as EUR`. */
    interpretation: string;
    /** Formatted result, e.g. `13.8 Euros`. */
    output: string;
    /** `${interpretation} = ${output}` */
    formatted: string;
    value: CalcValue;
}

export interface CalcFailure {
    ok: false;
    input: string;
    error: { kind: CalcErrorKind; message: string; position: number | null };
}

export type CalcResult = CalcSuccess | CalcFailure;

/** Exchange rates relative to a base currency: `1 base == rates[code] * code`. */
export type Rates = Record<string, number>;



/**
 * A calculator that remembers currency exchange rates between calls.
 */
export class Calculator {
    free(): void;
    [Symbol.dispose](): void;
    clearRates(): void;
    /**
     * Evaluate an expression. Never throws; check `ok` on the result.
     */
    evaluate(input: string): CalcResult;
    constructor();
    /**
     * Replace all exchange rates. `rates` maps currency code to units per one
     * `base` (the shape of openexchangerates.org's `rates` field). Entries whose
     * value is not a finite number are ignored.
     */
    setRates(base: string, rates: Rates): void;
}

/**
 * Evaluate an expression with no currency rates loaded. Never throws.
 */
export function evaluate(input: string): CalcResult;
