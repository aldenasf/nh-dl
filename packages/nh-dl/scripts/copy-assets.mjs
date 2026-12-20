import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outBaseArg = process.argv[2];
const outBase = outBaseArg ? path.resolve(process.cwd(), outBaseArg) : path.join(pkgRoot, 'dist');
const srcStatic = path.join(pkgRoot, 'src', 'web', 'static');
const destStatic = path.join(outBase, 'src', 'web', 'static');

await mkdir(path.dirname(destStatic), { recursive: true });
await cp(srcStatic, destStatic, { recursive: true });
