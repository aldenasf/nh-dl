import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseCodesText } from '@nh-dl/core';
import { mergeFailedCodes, mergeNotAttemptedCodes } from '../packages/nh-dl/src/cli/runner.js';

describe('mergeFailedCodes', () => {
    it('persists failed and not-attempted codes together', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-failed-'));
        const written = await mergeFailedCodes(dir, [101, 202, 303]);
        assert.ok(written);
        const raw = await fs.readFile(path.join(dir, 'failed_codes.txt'), 'utf8');
        assert.deepEqual(parseCodesText(raw), [101, 202, 303]);
    });

    it('reports the file when only earlier-run leftovers remain', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-failed-'));
        await mergeFailedCodes(dir, [7]);
        const reported = await mergeFailedCodes(dir, []);
        assert.ok(reported, 'expected the leftover file to be reported');
    });
});

describe('mergeNotAttemptedCodes', () => {
    it('writes aborted codes to not_attempted.txt', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-notattempted-'));
        const written = await mergeNotAttemptedCodes(dir, [404, 505]);
        assert.ok(written);
        const raw = await fs.readFile(path.join(dir, 'not_attempted.txt'), 'utf8');
        assert.deepEqual(parseCodesText(raw), [404, 505]);
    });

    it('removes codes once they are resolved in a later run', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nh-dl-notattempted-'));
        await mergeNotAttemptedCodes(dir, [404, 505]);
        await mergeNotAttemptedCodes(dir, [], [404]);
        const raw = await fs.readFile(path.join(dir, 'not_attempted.txt'), 'utf8');
        assert.deepEqual(parseCodesText(raw), [505]);
    });
});
