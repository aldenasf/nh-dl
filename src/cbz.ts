import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import type { GalleryInfoJson } from './types.js';

function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function buildComicInfoXml(info: GalleryInfoJson): string {
    const title = info.title.pretty || info.title.english || info.title.japanese || String(info.id);
    const lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<ComicInfo>',
        `  <Title>${escapeXml(title)}</Title>`,
        `  <PageCount>${info.pages}</PageCount>`,
        `  <Web>https://nhentai.net/g/${info.id}/</Web>`,
    ];
    if (info.artists.length > 0) {
        lines.push(`  <Writer>${escapeXml(info.artists.join(', '))}</Writer>`);
    }
    if (info.parodies.length > 0) {
        lines.push(`  <Series>${escapeXml(info.parodies.join(', '))}</Series>`);
    }
    if (info.tags.length > 0) {
        lines.push(`  <Tags>${escapeXml(info.tags.join(', '))}</Tags>`);
    }
    if (info.languages.length > 0) {
        lines.push(`  <LanguageISO>${escapeXml(info.languages[0])}</LanguageISO>`);
    }
    lines.push('  <Manga>Yes</Manga>');
    lines.push('</ComicInfo>');
    return `${lines.join('\n')}\n`;
}

export async function buildCbzFromImages(
    imagePaths: string[],
    cbzPath: string,
    info?: GalleryInfoJson,
): Promise<void> {
    if (imagePaths.length === 0) {
        throw new Error('No images provided for CBZ generation.');
    }

    const sortedPaths = [...imagePaths].sort((a, b) =>
        path.basename(a).localeCompare(path.basename(b)),
    );
    const tmpPath = `${cbzPath}.tmp`;

    try {
        await fs.mkdir(path.dirname(path.resolve(cbzPath)), { recursive: true });
        const entries: Record<string, Uint8Array> = {};

        for (const imgPath of sortedPaths) {
            const buf = await fs.readFile(imgPath);
            entries[path.basename(imgPath)] = new Uint8Array(buf);
        }

        if (info) {
            entries['ComicInfo.xml'] = new TextEncoder().encode(buildComicInfoXml(info));
        }

        // Store mode (level 0): images are already compressed, making CBZ creation near-instant
        const zipped = zipSync(entries, { level: 0 });
        await fs.writeFile(tmpPath, zipped);
        await fs.rename(tmpPath, cbzPath);
    } catch (err) {
        if (fsSync.existsSync(tmpPath)) {
            await fs.rm(tmpPath, { force: true });
        }
        throw err;
    }
}
