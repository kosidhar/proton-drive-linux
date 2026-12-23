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

    describe('a version the user restored (#733)', () => {
        const late = (own: RecentOwnChanges, version: ReturnType<typeof v>) => own.isLateVersion('n', version);

        test('is no late answer; the others still are', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRecorded('n', v('aaa'), v('bbb'));
            own.noteRecorded('n', v('bbb'), v('ccc'));
            own.noteRestored('n', v('aaa'), []);
            expect([late(own, v('aaa')), late(own, v('bbb'))]).toEqual([false, true]);
        });

        test('is late again once this computer has had it and moved on', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRestored('n', v('aaa'), [v('bbb')]);
            own.noteRecorded('n', v('aaa'), v('bbb')); // A download from before the restore, recorded after it
            expect(late(own, v('aaa'))).toBe(false);
            own.noteRecorded('n', v('bbb'), v('aaa')); // It came
            expect(late(own, v('bbb'))).toBe(true);
            own.noteRecorded('n', v('aaa'), v('ccc'));
            expect(late(own, v('aaa'))).toBe(true);
        });

        test('is late once an upload went over it, whether or not it ever came down', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRestored('n', v('aaa'), []);
            own.noteUploaded('n', v('ccc'));
            own.noteRecorded('n', v('bbb'), v('ccc'));
            expect([late(own, v('aaa')), late(own, v('bbb')), late(own, v('ccc'))]).toEqual([true, true, false]);
            // Unless it is that very content that was uploaded
            const same = new RecentOwnChanges(() => 0);
            same.noteRestored('n', v('aaa'), []);
            same.noteUploaded('n', v('aaa'));
            expect(late(same, v('aaa'))).toBe(false);
        });

        test('is late once the user restored another, whether or not it ever came down', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRestored('n', v('aaa'), []);
            own.noteRestored('n', v('bbb'), []);
            expect([late(own, v('aaa')), late(own, v('bbb'))]).toEqual([true, false]);
            own.noteRestored('n', v('aaa'), []);
            expect([late(own, v('aaa')), late(own, v('bbb'))]).toEqual([false, true]);
        });

        test('is late once a version made since is here', () => {
            // Whether or not the version restored came down before it
            const skipped = new RecentOwnChanges(() => 0);
            skipped.noteRestored('n', v('aaa'), [v('bbb')]);
            skipped.noteRecorded('n', v('bbb'), v('ccc'));
            expect([late(skipped, v('aaa')), late(skipped, v('bbb')), late(skipped, v('ccc'))]).toEqual([true, true, false]);
            // Or was the one here all along: restored, and back before it came
            const same = new RecentOwnChanges(() => 0);
            same.noteRestored('n', v('aaa'), [v('bbb')]);
            same.noteRestored('n', v('bbb'), [v('aaa')]);
            same.noteRecorded('n', v('bbb'), v('ccc'));
            expect([late(same, v('aaa')), late(same, v('bbb')), late(same, v('ccc'))]).toEqual([true, true, false]);
        });

        test('replaces every other version there was, those never here too', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRestored('n', v('aaa'), [v('bbb'), v('ccc')]);
            own.noteRecorded('n', v('zzz'), v('aaa'));
            expect([late(own, v('aaa')), late(own, v('bbb')), late(own, v('ccc'))]).toEqual([false, true, true]);
            own.noteRestored('n', v('bbb'), [v('aaa'), v('ccc')]);
            expect([late(own, v('aaa')), late(own, v('bbb')), late(own, v('ccc'))]).toEqual([true, false, true]);
        });

        test('is let through for the window only', () => {
            let now = 0;
            const own = new RecentOwnChanges(() => now);
            own.noteRestored('n', v('aaa'), [v('bbb')]);
            now += OWN_CHANGE_WINDOW_MS;
            own.noteRecorded('n', v('aaa'), v('bbb'));
            expect(late(own, v('aaa'))).toBe(true);
        });

        test('with no checksum, is told from the others with none by its time and size', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRecorded('n', v(null, 1, 10), v('ccc'));
            own.noteRecorded('n', v(null, 2, 20), v('ccc'));
            own.noteRestored('n', v(null, 1, 10), [v(null, 2, 20), v(null, 3, 30), v('ccc')]);
            expect([late(own, v(null, 1, 10)), late(own, v(null, 2, 20))]).toEqual([false, true]);
            // Another one of them, recorded from before the restore, is not taken for it
            own.noteRecorded('n', v(null, 1, 10), v(null, 3, 30));
            expect(late(own, v(null, 1, 10))).toBe(false);
        });

        test('with no time of its own either, by its size', () => {
            const own = new RecentOwnChanges(() => 0);
            own.noteRecorded('n', v(null, 1, 10), v('ccc'));
            own.noteRecorded('n', v(null, 2, 20), v('ccc'));
            own.noteRestored('n', { sha1: null, mtimeMs: null, size: 10 }, []); // Proton Drive gives it a new time
            expect([late(own, v(null, 1, 10)), late(own, v(null, 2, 20))]).toEqual([false, true]);
        });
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
