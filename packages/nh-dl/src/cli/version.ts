import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readCliVersion(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i += 1) {
        const candidate = path.join(dir, 'package.json');
        if (fsSync.existsSync(candidate)) {
            try {
                const pkg = JSON.parse(fsSync.readFileSync(candidate, 'utf8')) as {
                    name?: string;
                    version?: string;
                };
                if (pkg.name === 'nh-dl' && typeof pkg.version === 'string' && pkg.version) {
                    return pkg.version;
                }
            } catch {
                // Continue searching parent directories
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return '0.0.0';
}

export const CLI_VERSION = readCliVersion();
