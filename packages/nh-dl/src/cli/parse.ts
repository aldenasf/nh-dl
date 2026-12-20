export const MAX_CONCURRENCY = 32;

const DIGITS_ONLY = /^\d+$/;

/**
 * Parses a whole number from user input. Accepts only plain digits, so inputs
 * like "1e3", "10abc", "0x10", "-1", and "1.5" return undefined instead of
 * being silently truncated.
 */
export function parseStrictInt(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!DIGITS_ONLY.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : undefined;
}
