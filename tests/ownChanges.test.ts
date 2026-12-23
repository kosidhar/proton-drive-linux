// #567: how long, and for what, an answer from before this computer's own change is taken for a late one
import { describe, expect, test } from 'bun:test';

import { OWN_CHANGE_WINDOW_MS, RecentOwnChanges } from '../src/sync/ownChanges';

describe('RecentOwnChanges (#567)', () => {
    const v = (sha1: string | null, mtimeMs = 1, size = 1) => ({ sha1, mtimeMs, size });

    test('a version its record moved on from is late for the window, then taken at its word', () => {
        let now = 1_000_000;
        const own = new RecentOwnChanges(() => now);
        own.noteRecorded('n', v('aaa'), v('bbb'));
        expect(own.isLateVersion('n', v('aaa'))).toBe(true);
        expect(own.isLateVersion('n', v('bbb'))).toBe(false); // what it holds now
        expect(own.isLateVersion('n', v('ccc'))).toBe(false); // a change made elsewhere
        expect(own.isLateVersion('other', v('aaa'))).toBe(false);
        now += OWN_CHANGE_WINDOW_MS - 1;
        expect(own.isLateVersion('n', v('aaa'))).toBe(true);
        now += 1;
        expect(own.isLateVersion('n', v('aaa'))).toBe(false);
    });

    test('a record written again with the same version notes nothing', () => {
        const own = new RecentOwnChanges(() => 0);
        own.noteRecorded('n', v('aaa', 1, 1), v('aaa', 2, 1)); // checksums decide alone
        expect(own.isLateVersion('n', v('aaa', 1, 1))).toBe(false);
    });

    test('without a checksum, the time and the size must match too', () => {
        const own = new RecentOwnChanges(() => 0);
        own.noteRecorded('n', v(null, 5, 10), v('bbb'));
        expect(own.isLateVersion('n', v(null, 5, 10))).toBe(true);
        expect(own.isLateVersion('n', v(null, 6, 10))).toBe(false);
        expect(own.isLateVersion('n', v('aaa', 5, 10))).toBe(false);
    });

    test('a version restored on purpose is no late answer; the others still are (#733)', () => {
        const own = new RecentOwnChanges(() => 0);
        own.noteRecorded('n', v('aaa'), v('bbb'));
        own.noteRecorded('n', v('bbb'), v(null, 5, 10));
        own.noteRecorded('n', v(null, 5, 10), v('ddd'));
        own.noteRestored('n', v('aaa'));
        expect(['aaa', 'bbb'].map((sha1) => own.isLateVersion('n', v(sha1)))).toEqual([false, true]);
        expect(own.isLateVersion('n', v(null, 5, 10))).toBe(true);
        own.noteRestored('n', v(null, 6, 10)); // Its time may be told otherwise once restored
        expect(own.isLateVersion('n', v(null, 5, 10))).toBe(false);
        expect(own.isLateVersion('n', v('bbb'))).toBe(true);
    });

    test('a restored version is late again once this computer has it, or uploads over it, or the window is over (#733)', () => {
        let now = 0;
        const own = new RecentOwnChanges(() => now);
        own.noteRestored('n', v('aaa'));
        own.noteRecorded('n', v('aaa'), v('bbb')); // A download from before the restore, recorded after it
        expect(own.isLateVersion('n', v('aaa'))).toBe(false);
        own.noteRecorded('n', v('bbb'), v('aaa')); // It came
        expect(own.isLateVersion('n', v('bbb'))).toBe(true);
        own.noteRecorded('n', v('aaa'), v('ccc'));
        expect(own.isLateVersion('n', v('aaa'))).toBe(true);

        own.noteRestored('m', v('aaa'));
        own.noteRecorded('m', v('aaa'), v('bbb'), true);
        expect(own.isLateVersion('m', v('aaa'))).toBe(true);

        own.noteRestored('o', v('aaa'));
        now += OWN_CHANGE_WINDOW_MS;
        own.noteRecorded('o', v('aaa'), v('bbb'));
        expect(own.isLateVersion('o', v('aaa'))).toBe(true);
    });

    test('a node it trashed is late for the window only', () => {
        let now = 0;
        const own = new RecentOwnChanges(() => now);
        own.noteTrashed('n');
        expect(own.trashedRecently('n')).toBe(true);
        expect(own.trashedRecently('m')).toBe(false);
        now += OWN_CHANGE_WINDOW_MS;
        expect(own.trashedRecently('n')).toBe(false);
    });
});
