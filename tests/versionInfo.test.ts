import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { demoStatus } from '../scripts/demo-daemon';
import { createStatusRoute } from '../src/daemon/statusRoute';
import { helperVersion, runHelperVersion, startHelperVersionProbe } from '../src/daemon/versionInfo';
import { APP_PACKAGE_VERSION } from '../src/version';

// The app's About & help card compares the daemon's and the helper's versions with its own (#96, #625)
describe('the versions the daemon reports (#96, #625)', () => {
    test('helperVersion: no helper, a version line, a failed run, an older helper that prints its usage', async () => {
        expect(await helperVersion(null)).toBeNull();
        expect(await helperVersion('/h', async () => 'protondrive-vfs 0.1.5\n')).toBe('0.1.5');
        expect(await helperVersion('/h', async () => null)).toBeNull();
        expect(
            await helperVersion('/h', async () => 'usage: protondrive-vfs --mountpoint <dir> --backing <dir> --socket <path>\n'),
        ).toBeNull();
    });

    function script(body: string): { file: string; done: () => void } {
        const dir = mkdtempSync(path.join(tmpdir(), 'helper-version-'));
        const file = path.join(dir, 'protondrive-vfs');
        writeFileSync(file, `#!/bin/sh\n${body}\n`);
        chmodSync(file, 0o755);
        return { file, done: () => rmSync(dir, { recursive: true, force: true }) };
    }

    test('runHelperVersion runs the helper with --version asynchronously and keeps its output only when it exits 0', async () => {
        const ok = script('[ "$1" = --version ] && echo "protondrive-vfs 9.9.9"');
        const fails = script('echo "protondrive-vfs: unknown argument" >&2; exit 2');
        try {
            expect(await runHelperVersion(ok.file)).toBe('protondrive-vfs 9.9.9\n');
            expect(await runHelperVersion(fails.file)).toBeNull();
            expect(await runHelperVersion('/nonexistent/protondrive-vfs')).toBeNull();
        } finally {
            ok.done();
            fails.done();
        }
    });

    test('a helper that hangs is given up on after the timeout without blocking startup', async () => {
        const hangs = script('exec sleep 5');
        try {
            const started = Date.now();
            const probe = startHelperVersionProbe(hangs.file, (p) => runHelperVersion(p, 250));
            // Starting the probe returns immediately rather than blocking startup (#625)
            expect(Date.now() - started).toBeLessThan(100);
            expect(probe.current()).toBeNull();
            expect(await probe.ready).toBeNull();
            expect(Date.now() - started).toBeLessThan(2000);
        } finally {
            hangs.done();
        }
    });

    test('/api/status reports version, helperVersion and logDir and probes the helper only once (#625)', async () => {
        let probeCalls = 0;
        const route = createStatusRoute({
            helperPath: '/fake/protondrive-vfs',
            runHelperVersion: async () => {
                probeCalls += 1;
                return 'protondrive-vfs 1.2.3\n';
            },
            logDir: '/tmp/proton-logs',
            appVersion: 'linux-drive@1.0.0',
            sdkVersion: '1.0.0',
            disclosure: 'unofficial',
            getEngineStatus: () => ({ state: 'idle' }),
            getBackups: () => [{ path: '/home/me/Documents', state: 'idle' }],
            getVfsStatus: () => ({ mode: 'plain', mounted: false }),
            getVirtualDriveWanted: () => false,
            getAccount: async () => null,
            getSessionFields: () => ({ sessionStorage: null, sessionPath: null }),
            getSystemdStatus: async () => ({ installed: false, active: false, enabled: false }),
        });
        await route.helperVersionReady;

        const server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: (req) => (new URL(req.url).pathname === '/api/status' ? route.handle() : new Response('not found', { status: 404 })),
        });
        try {
            const first = (await (await fetch(`http://127.0.0.1:${server.port}/api/status`)).json()) as Record<string, unknown>;
            const second = (await (await fetch(`http://127.0.0.1:${server.port}/api/status`)).json()) as Record<string, unknown>;
            for (const body of [first, second]) {
                expect(body.version).toBe(APP_PACKAGE_VERSION);
                expect(body.helperVersion).toBe('1.2.3');
                expect(body.logDir).toBe('/tmp/proton-logs');
                expect(body.backups).toEqual([{ path: '/home/me/Documents', state: 'idle' }]);
            }
            expect(probeCalls).toBe(1);
        } finally {
            server.stop(true);
        }
    });

    test("the demo daemon's status has the versions and the log folder, all matching", () => {
        const status = demoStatus(Date.now()) as Record<string, unknown>;
        expect(typeof status.version).toBe('string');
        expect(status.helperVersion).toBe(status.version);
        expect(typeof status.logDir).toBe('string');
        expect(String(status.logDir)).toStartWith('/home/user/');
    });
});
