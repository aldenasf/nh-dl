import { getArgs } from './cli/args.js';
import { BackToMenuError, ExitRequestedError, runInteractiveSession } from './cli/interactive.js';
import { handleExportFavorites, runApp, startDownloadJob } from './cli/runner.js';
import type { CliConfig } from './cli/types.js';
import { printError } from './cli/ui.js';

export { downloadCodesList, mergeFailedCodes, runApp, startDownloadJob } from './cli/runner.js';
export type { CliConfig, DownloadJob, DownloadRuntimeOptions } from './cli/types.js';

export async function main(): Promise<void> {
    try {
        let initialConfig: CliConfig | undefined;
        try {
            initialConfig = await getArgs();
        } catch (err) {
            if (err instanceof ExitRequestedError) {
                return;
            }
            if (err instanceof BackToMenuError) {
                await runInteractiveSession({
                    startDownloadJob,
                    runExportFavorites: handleExportFavorites,
                });
                return;
            }
            throw err;
        }

        if (initialConfig.interactive) {
            await runInteractiveSession(
                {
                    startDownloadJob,
                    runExportFavorites: handleExportFavorites,
                },
                initialConfig,
            );
            return;
        }

        await runApp(initialConfig);
    } catch (err) {
        printError((err as Error).message || String(err));
        process.exit(1);
    }
}
