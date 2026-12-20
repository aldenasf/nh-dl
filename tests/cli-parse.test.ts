import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseStrictInt } from '../packages/nh-dl/src/cli/parse.js';

describe('parseStrictInt', () => {
    it('accepts plain digits and trims whitespace', () => {
        assert.equal(parseStrictInt('8080'), 8080);
        assert.equal(parseStrictInt(' 5 '), 5);
    });

    it('rejects exponents, trailing text, hex, signs, decimals, and empty input', () => {
        for (const bad of ['1e3', '1e1', '10abc', '0x10', '-1', '1.5', '', '   ']) {
            assert.equal(parseStrictInt(bad), undefined, `expected "${bad}" to be rejected`);
        }
    });

    it('returns undefined for missing input', () => {
        assert.equal(parseStrictInt(undefined), undefined);
    });
});
