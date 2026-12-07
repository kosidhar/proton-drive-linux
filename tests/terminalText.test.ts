// #544: names from Proton Drive are someone else's text: printed to a terminal, a control character in one shows escaped
import { describe, expect, test } from 'bun:test';

import { escapeControls, forTerminal } from '../src/sdk/node';

describe('names printed to a terminal (#544)', () => {
    test('control characters and the marks that reverse text show escaped; tabs, accents and emoji stay', () => {
        expect(escapeControls('a\nb\rc\x1b[31md\x07e\x7f\x9bf')).toBe('a\\nb\\rc\\x1b[31md\\x07e\\x7f\\x9bf');
        expect(escapeControls('evil‮txt.exe x')).toBe('evil\\u202etxt.exe\\u2028x');
        expect(escapeControls('Café\tnotes 📄.txt')).toBe('Café\tnotes 📄.txt');
    });

    test('only when the output is a terminal: piped output keeps the name as it is', () => {
        expect(forTerminal('a\x1b[2Jb', { isTTY: true })).toBe('a\\x1b[2Jb');
        expect(forTerminal('a\x1b[2Jb', { isTTY: false })).toBe('a\x1b[2Jb');
        expect(forTerminal('a\x1b[2Jb', {})).toBe('a\x1b[2Jb');
    });
});
