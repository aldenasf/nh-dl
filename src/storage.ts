import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FolderNamingScheme, GalleryInfoJson, OutputFormat } from './types.js';

export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const WINDOWS_FORBIDDEN = /[\\/:*?"<>|]/g;

function stripControlChars(input: string): string {
  let out = '';
  for (const ch of input) {
    out += ch.charCodeAt(0) < 32 ? '_' : ch;
  }
  return out;
}

export function sanitizeFilename(name: string, maxLength = 150): string {
  let cleaned = stripControlChars(name)
    .replace(WINDOWS_FORBIDDEN, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!cleaned) {
    cleaned = 'untitled';
  }
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[. ]+$/g, '');
  }
  return cleaned || 'untitled';
}

export function getFolderName(
  galleryId: number,
  title: string,
  scheme: FolderNamingScheme = 'both',
): string {
  const cleanTitle = sanitizeFilename(title);
  if (scheme === 'code') {
    return String(galleryId);
  }
  if (scheme === 'title') {
    return cleanTitle;
  }
  return `[${galleryId}] ${cleanTitle}`;
}

export async function createGalleryDir(outputBase: string, folderName: string): Promise<string> {
  const targetDir = path.join(outputBase, folderName);
  await fs.mkdir(targetDir, { recursive: true });
  return targetDir;
}

export async function saveInfoJson(galleryDir: string, data: GalleryInfoJson): Promise<void> {
  const targetPath = path.join(galleryDir, 'info.json');
  const tmpPath = path.join(galleryDir, 'info.json.tmp');
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, targetPath);
}

export function getPageImagesSync(galleryDir: string): string[] {
  if (!fsSync.existsSync(galleryDir)) {
    return [];
  }
  const entries = fsSync.readdirSync(galleryDir, { withFileTypes: true });
  return entries
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const ext = path.extname(entry.name).toLowerCase();
      const stem = path.basename(entry.name, ext).toLowerCase();
      return IMAGE_EXTS.has(ext) && stem !== 'cover';
    })
    .map((entry) => path.join(galleryDir, entry.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

export async function getPageImages(galleryDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(galleryDir, { withFileTypes: true });
    return entries
      .filter((entry) => {
        if (!entry.isFile()) return false;
        const ext = path.extname(entry.name).toLowerCase();
        const stem = path.basename(entry.name, ext).toLowerCase();
        return IMAGE_EXTS.has(ext) && stem !== 'cover';
      })
      .map((entry) => path.join(galleryDir, entry.name))
      .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  } catch {
    return [];
  }
}

export function getPdfPath(galleryDir: string, folderName?: string): string {
  const name = folderName || path.basename(galleryDir);
  return path.join(galleryDir, `${name}.pdf`);
}

export async function removePageImages(galleryDir: string): Promise<void> {
  const pages = await getPageImages(galleryDir);
  await Promise.all(pages.map((p) => fs.rm(p, { force: true })));
}

export function extractIdFromName(name: string): number | null {
  const match = name.trim().match(/^\[(\d+)\]|^(\d+)$/);
  if (!match) return null;
  const raw = match[1] || match[2];
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function isNonEmptyFileSync(filePath: string): boolean {
  try {
    const stat = fsSync.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function scanCompletedIds(
  outputDir: string,
  outputFormat: OutputFormat = 'image',
  flat = false,
): Set<number> {
  const completed = new Set<number>();
  if (!fsSync.existsSync(outputDir)) {
    return completed;
  }

  let dirEntries: fsSync.Dirent[];
  try {
    dirEntries = fsSync.readdirSync(outputDir, { withFileTypes: true });
  } catch {
    return completed;
  }

  if (flat && outputFormat === 'pdf') {
    for (const entry of dirEntries) {
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.pdf') continue;
      const fullPath = path.join(outputDir, entry.name);
      if (isNonEmptyFileSync(fullPath)) {
        const stem = path.basename(entry.name, path.extname(entry.name));
        const gid = extractIdFromName(stem);
        if (gid !== null) {
          completed.add(gid);
        }
      }
    }
    return completed;
  }

  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue;
    const entryDir = path.join(outputDir, entry.name);
    let gid: number | null = null;
    let totalPages: number | null = null;
    const infoPath = path.join(entryDir, 'info.json');

    if (fsSync.existsSync(infoPath)) {
      try {
        const info = JSON.parse(fsSync.readFileSync(infoPath, 'utf8')) as Record<string, unknown>;
        if (typeof info.id === 'number' && Number.isInteger(info.id)) {
          gid = info.id;
        }
        if (typeof info.pages === 'number' && Number.isInteger(info.pages)) {
          totalPages = info.pages;
        }
      } catch {
        // Fall back to directory name when info.json is unreadable
      }
    }

    if (gid === null) {
      gid = extractIdFromName(entry.name);
    }
    if (gid === null) continue;

    const pdfPath = flat
      ? path.join(outputDir, `${entry.name}.pdf`)
      : getPdfPath(entryDir, entry.name);
    const hasPdf = isNonEmptyFileSync(pdfPath);

    if (outputFormat === 'pdf') {
      if (hasPdf) completed.add(gid);
      continue;
    }

    if (totalPages === null) continue;
    const hasImages = getPageImagesSync(entryDir).length >= totalPages;

    if (outputFormat === 'image' && hasImages) {
      completed.add(gid);
    } else if (outputFormat === 'both' && hasImages && hasPdf) {
      completed.add(gid);
    }
  }

  return completed;
}

export async function isGalleryComplete(
  galleryDir: string,
  totalPages: number,
  outputFormat: OutputFormat = 'image',
  folderName?: string,
): Promise<boolean> {
  if (!fsSync.existsSync(galleryDir)) {
    return false;
  }
  const hasImages = (await getPageImages(galleryDir)).length >= totalPages;
  const pdfPath = getPdfPath(galleryDir, folderName);
  const hasPdf = isNonEmptyFileSync(pdfPath);

  if (outputFormat === 'pdf') return hasPdf;
  if (outputFormat === 'both') return hasImages && hasPdf;
  return hasImages;
}
