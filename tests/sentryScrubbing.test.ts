import { describe, expect, spyOn, test } from 'bun:test';
import type { Breadcrumb, ErrorEvent } from '@sentry/bun';
import * as Sentry from '@sentry/bun';

import { disableSentry, initSentry, scrubBreadcrumb, scrubErrorEventForLocalPii, scrubPathsInString } from '../src/sdk/telemetry/sentry';

// #187: if Sentry is ever enabled, no local file paths (absolute or relative) or [sync]/INFO log lines may ride along
describe('Sentry PII and path scrubbing (#187)', () => {
    test('scrubPathsInString redacts absolute, home-relative, Windows and relative file paths and URLs', () => {
        expect(scrubPathsInString('Failed to open /home/user/ProtonDrive/Docs/secret.pdf: EACCES')).toBe(
            'Failed to open [PATH]: EACCES',
        );
        expect(scrubPathsInString('delete-local Docs/a.txt: moved to trash')).toBe('delete-local [PATH]: moved to trash');
        expect(scrubPathsInString('upload ~/ProtonDrive/Taxes/2026/return.pdf failed')).toBe('upload [PATH] failed');
        expect(scrubPathsInString('at src/sync/syncEngine.ts:123:45')).toBe('at [PATH]');
        expect(scrubPathsInString('file=Docs/a.txt ./local.txt ../up.txt')).toBe('file=[PATH] [PATH] [PATH]');
        expect(scrubPathsInString('GET https://drive-api.proton.me/drive/shares/abc?Email=sam%40example.com')).toBe(
            'GET [URL]',
        );
        expect(scrubPathsInString('file:///home/user/secret.txt')).toBe('[PATH]');
        expect(scrubPathsInString('C:\\Users\\alice\\secret.txt')).toBe('[PATH]');
        expect(scrubPathsInString('C:/Users/alice/secret.txt')).toBe('[PATH]');
        expect(scrubPathsInString('\\\\server\\share\\file.txt')).toBe('[PATH]');
        expect(scrubPathsInString('PATH=/usr/bin:/home/user/bin path:/home/user/secret.txt')).toBe(
            'PATH=[PATH]:[PATH] path:[PATH]',
        );
        expect(scrubPathsInString('No path here, just status 200 on 2026-12-15')).toBe(
            'No path here, just status 200 on 2026-12-15',
        );
    });

    test('scrubBreadcrumb drops [sync] and INFO/DEBUG breadcrumbs', () => {
        expect(scrubBreadcrumb({ category: 'sync', level: 'info', message: 'delete-local Docs/a.txt: done' })).toBeNull();
        expect(scrubBreadcrumb({ category: 'sync', level: 'warning', message: 'Skipped Docs/a.txt' })).toBeNull();
        expect(scrubBreadcrumb({ category: 'sync', level: 'error', message: 'Failed Docs/a.txt' })).toBeNull();
        expect(scrubBreadcrumb({ category: 'cli', level: 'info', message: 'Started daemon' })).toBeNull();
        expect(scrubBreadcrumb({ category: 'sharing', level: 'debug', message: 'Loading node' })).toBeNull();
    });

    test('scrubBreadcrumb keeps WARNING/ERROR breadcrumbs from non-sync loggers with paths and emails scrubbed', () => {
        const originalData = {
            path: 'Docs/a.txt',
            error: Object.assign(new Error('Cannot read /home/user/Docs/a.txt for sam@example.com'), {
                cause: new Error('missing Photos/img.png'),
            }),
        };
        const crumb: Breadcrumb = {
            category: 'cli',
            level: 'warning',
            message: 'Upload failed for Docs/a.txt (for sam@example.com)',
            data: originalData,
        };
        const scrubbed = scrubBreadcrumb(crumb);
        expect(scrubbed).not.toBeNull();
        expect(scrubbed!.message).toBe('Upload failed for [PATH] (for <email>)');
        expect(scrubbed!.data?.path).toBe('[PATH]');
        const err = scrubbed!.data?.error as Error & { cause?: Error };
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe('Cannot read [PATH] for <email>');
        expect(err.cause?.message).toBe('missing [PATH]');
        // Original caller data is not mutated
        expect(originalData.path).toBe('Docs/a.txt');
        expect(originalData.error.message).toContain('/home/user/Docs/a.txt');

        // Shared non-cyclic references scrub cleanly; true cycles terminate with '[Circular]'
        const shared = { path: 'Docs/shared.txt' };
        const loop: Record<string, unknown> = { path: 'Docs/loop.txt' };
        loop.self = loop;
        const cyclicCrumb = scrubBreadcrumb({
            category: 'cli',
            level: 'error',
            message: 'Failure',
            data: { a: shared, b: shared, loop },
        });
        expect(cyclicCrumb?.data).toEqual({
            a: { path: '[PATH]' },
            b: { path: '[PATH]' },
            loop: { path: '[PATH]', self: '[Circular]' },
        });
    });

    test('scrubErrorEventForLocalPii scrubs event.breadcrumbs as well as message, exceptions and frames', () => {
        const event: ErrorEvent = {
            type: undefined,
            message: 'Failed on Docs/report.pdf for sam@example.com',
            exception: {
                values: [
                    {
                        value: 'ENOENT: Docs/report.pdf',
                        stacktrace: {
                            frames: [{ filename: '/home/user/app/src/sync/syncEngine.ts', abs_path: '/home/user/app/src/sync/syncEngine.ts' }],
                        },
                    },
                ],
            },
            breadcrumbs: [
                { category: 'sync', level: 'info', message: 'delete-local Docs/a.txt: ok' },
                { category: 'cli', level: 'info', message: 'Listening on port 49152' },
                {
                    category: 'cli',
                    level: 'error',
                    message: 'Could not read Docs/secret.txt for alex@proton.me',
                    data: { file: 'Private/notes.md', url: 'https://mail-api.proton.me/keys?Email=alex%40proton.me' },
                },
            ],
        };

        const scrubbed = scrubErrorEventForLocalPii(event);
        expect(scrubbed.message).toBe('Failed on [PATH] for <email>');
        expect(scrubbed.exception?.values?.[0]?.value).toBe('ENOENT: [PATH]');
        expect(scrubbed.exception?.values?.[0]?.stacktrace?.frames?.[0]?.filename).toBe('[PATH]');
        expect(scrubbed.breadcrumbs).toHaveLength(1);
        expect(scrubbed.breadcrumbs?.[0]?.message).toBe('Could not read [PATH] for <email>');
        expect(scrubbed.breadcrumbs?.[0]?.data).toEqual({ file: '[PATH]', url: '[URL]' });
    });

    test('initSentry wires both beforeSend and beforeBreadcrumb and scrubbing stays fast on long tokens', () => {
        const initSpy = spyOn(Sentry, 'init').mockImplementation(() => undefined as never);
        const closeSpy = spyOn(Sentry, 'close').mockImplementation(async () => true);
        try {
            initSentry({ dsn: 'https://key@sentry.invalid/1', appVersion: '0.2.0', sdkVersion: '1.0.0' });
            expect(initSpy).toHaveBeenCalledTimes(1);
            const cfg = initSpy.mock.calls[0]?.[0] as {
                beforeSend?: (e: ErrorEvent) => ErrorEvent | null;
                beforeBreadcrumb?: (b: Breadcrumb) => Breadcrumb | null;
            };
            expect(typeof cfg.beforeSend).toBe('function');
            expect(typeof cfg.beforeBreadcrumb).toBe('function');
            expect(cfg.beforeBreadcrumb!({ category: 'sync', level: 'info', message: 'Docs/a.txt' })).toBeNull();
            expect(cfg.beforeBreadcrumb!({ category: 'cli', level: 'warning', message: 'Docs/a.txt' })?.message).toBe('[PATH]');
        } finally {
            disableSentry();
            initSpy.mockRestore();
            closeSpy.mockRestore();
        }

        const started = performance.now();
        const dashes = '-'.repeat(100_000);
        expect(scrubPathsInString(dashes)).toBe(dashes);
        expect(performance.now() - started).toBeLessThan(1000);
    });
});
