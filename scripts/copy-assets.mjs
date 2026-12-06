import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outBase = process.argv[2] || 'dist';
const srcStatic = path.join(root, 'src', 'web', 'static');
const destStatic = path.join(root, outBase, 'src', 'web', 'static');

await mkdir(path.dirname(destStatic), { recursive: true });
await cp(srcStatic, destStatic, { recursive: true });
