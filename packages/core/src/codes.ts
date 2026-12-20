import fsSync from 'node:fs';
import fs from 'node:fs/promises';

export function parseCodeToken(token: string): number | null {
    const trimmed = token.trim();
    if (!trimmed) return null;
    const match = trimmed.match(/(\d+)/);
    if (!match) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseCodesText(text: string): number[] {
    const codes: number[] = [];
    const seen = new Set<number>();

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.split('#', 1)[0].trim();
        if (!line) continue;
        for (const token of line.split(',')) {
            const code = parseCodeToken(token);
            if (code !== null && !seen.has(code)) {
                seen.add(code);
                codes.push(code);
            }
        }
    }
    return codes;
}

export async function parseCodes(rawInput: string): Promise<number[]> {
    const cleaned = rawInput.trim().replace(/^['"]|['"]$/g, '');
    if (!cleaned) return [];

    try {
        const stat = fsSync.statSync(cleaned);
        if (stat.isFile()) {
            const text = await fs.readFile(cleaned, 'utf8');
            return parseCodesText(text);
        }
    } catch {
        // Not an existing file on disk
    }

    const isInlineList = cleaned.includes(',') || cleaned.includes('\n');
    const isUrl = /^https?:\/\//i.test(cleaned);
    if (
        !isInlineList &&
        !isUrl &&
        (cleaned.toLowerCase().endsWith('.txt') || cleaned.includes('/') || cleaned.includes('\\'))
    ) {
        throw new Error(`File not found: ${cleaned}`);
    }

    return parseCodesText(cleaned);
}

export async function parseCodesSources(sources: string[]): Promise<number[]> {
    const seen = new Set<number>();
    const combined: number[] = [];
    for (const src of sources) {
        const codes = await parseCodes(src);
        for (const code of codes) {
            if (!seen.has(code)) {
                seen.add(code);
                combined.push(code);
            }
        }
    }
    return combined;
}
