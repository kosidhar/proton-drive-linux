import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LogLevel } from '@protontech/drive-sdk/telemetry';

import { createStandaloneSyncEngine } from '../src/cli/main';
import { activityLogLine, wireSyncLogging } from '../src/daemon/daemonServer';
import { getConfig } from '../src/sdk/config';
import { isValidEmail, maskedLogRecord, maskEmails } from '../src/sdk/telemetry/logMasking';
import * as sentry from '../src/sdk/telemetry/sentry';
import { initTelemetry } from '../src/sdk/telemetry/telemetry';
import { SyncStateDatabase } from '../src/sync/syncStateDb';

// #180: the daemon's log file holds what the sync engine decides, and isn't flooded by the SDK's lines
const dirs: string[] = [];
const envBefore = process.env.PROTON_DRIVE_LOG_LEVEL;
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    if (envBefore === undefined) delete process.env.PROTON_DRIVE_LOG_LEVEL;
    else process.env.PROTON_DRIVE_LOG_LEVEL = envBefore;
});
const tempDir = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pd-log-'));
    dirs.push(dir);
    return dir;
};

describe('the daemon log file', () => {
    test("the app logs at INFO and the SDK at WARNING by default; PROTON_DRIVE_LOG_LEVEL sets both, and -v asks for DEBUG", () => {
        delete process.env.PROTON_DRIVE_LOG_LEVEL;
        expect(getConfig({ appVersion: 'x' } as never)).toMatchObject({ logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.WARNING });
        expect(getConfig({ appVersion: 'x', enableConsoleLog: true } as never)).toMatchObject({
            logLevel: LogLevel.DEBUG,
            sdkLogLevel: LogLevel.DEBUG,
        });
        process.env.PROTON_DRIVE_LOG_LEVEL = 'debug';
        expect(getConfig({ appVersion: 'x' } as never)).toMatchObject({ logLevel: LogLevel.DEBUG, sdkLogLevel: LogLevel.DEBUG });
        process.env.PROTON_DRIVE_LOG_LEVEL = 'error';
        expect(getConfig({ appVersion: 'x', enableConsoleLog: true } as never)).toMatchObject({ logLevel: LogLevel.ERROR });
    });

    test("the engine's decisions reach it under [sync]; the SDK's INFO lines (a line per block) don't, its warnings do", async () => {
        const dir = tempDir();
        const t = initTelemetry({ logDir: dir, logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.WARNING, enableConsoleLog: false, enableMetrics: false } as never);
        const stateDb = new SyncStateDatabase(path.join(dir, 'state.sqlite'));
        wireSyncLogging({ getLogger: (name) => t.telemetry.getLogger(name) as never }, stateDb);
        stateDb.logActivity({ action: 'delete-local', localRelPath: 'Docs/a.txt', details: 'Deleted on this computer' });
        t.telemetry.getLogger('download').info('block 3: Downloaded');
        t.telemetry.getLogger('api').debug('GET /drive/shares');
        t.telemetry.getLogger('upload').warn('Upload failed: quota');
        await t.flush();
        stateDb.close();
        const text = readFileSync(path.join(dir, 'proton-drive.log'), 'utf8');
        expect(text).toContain('INFO [sync] delete-local Docs/a.txt: Deleted on this computer');
        expect(text).toContain('WARNING [upload] Upload failed: quota');
        expect(text).not.toContain('block 3');
        expect(text).not.toContain('GET /drive/shares');
    });

    // A film read in parts takes a block every 4 MB, each with this line of the SDK's (#755)
    test("a file read in parts leaves one line that its blocks aren't checked, however many it reads", async () => {
        const dir = tempDir();
        const t = initTelemetry({ logDir: dir, logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.WARNING, enableConsoleLog: false, enableMetrics: false } as never);
        const log = t.telemetry.getLogger('download');
        for (let block = 1; block <= 20; block++) {
            log.warn(`revision A block ${block}: Skipping hash check`);
            log.warn(`revision B block ${block}: Skipping hash check`);
        }
        log.warn('revision A block 7: Token expired, fetching new token and retrying');
        log.warn('revision A block 8: Token expired, fetching new token and retrying');
        await t.flush();
        const lines = readFileSync(path.join(dir, 'proton-drive.log'), 'utf8').trim().split('\n').map((line) => line.replace(/^\S+ /, ''));
        expect(lines).toEqual([
            'WARNING [download] revision A block 1: Skipping hash check',
            'WARNING [download] revision B block 1: Skipping hash check',
            'WARNING [download] revision A block 7: Token expired, fetching new token and retrying',
            'WARNING [download] revision A block 8: Token expired, fetching new token and retrying',
        ]);
    });

    test('a log handler failing never fails the activity entry, nor what logged it', async () => {
        const dir = tempDir();
        const stateDb = new SyncStateDatabase(path.join(dir, 'state.sqlite'));
        const logger = wireSyncLogging({ getLogger: () => ({ info: () => { throw new Error('disk full'); } }) as never }, stateDb);
        expect(logger).toBeDefined();
        expect(() => stateDb.logActivity({ action: 'sync', localRelPath: 'a', details: 'x' })).not.toThrow();
        expect(stateDb.listActivity().map((a) => a.details)).toEqual(['x']);
        stateDb.close();
    });

    test('activityLogLine', () => {
        expect(activityLogLine({ action: 'download', localRelPath: 'a b/c', details: 'Downloaded' })).toBe('download a b/c: Downloaded');
    });

    // #188: standalone CLI sync and conflicts resolve log engine decisions under [sync] just like the daemon
    test('standalone CLI sync engine wires [sync] logging and activity decisions to the log file (#188)', async () => {
        const dir = tempDir();
        const t = initTelemetry({ logDir: dir, logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.WARNING, enableConsoleLog: false, enableMetrics: false } as never);
        const stateDb = new SyncStateDatabase(path.join(dir, 'state.sqlite'));
        const engine = createStandaloneSyncEngine(
            {
                sdk: {} as never,
                eventsManager: {} as never,
                auth: { isLoggedIn: () => true } as never,
                config: { appDir: dir } as never,
                getLogger: (name: string) => t.telemetry.getLogger(name) as never,
            },
            stateDb,
        );
        expect(engine).toBeDefined();
        (engine as unknown as { logger: { info(msg: string): void } }).logger.info('Standalone engine decision');
        stateDb.logActivity({ action: 'upload', localRelPath: 'Docs/cli.txt', details: 'Uploaded from standalone CLI' });
        await t.flush();
        stateDb.close();
        const text = readFileSync(path.join(dir, 'proton-drive.log'), 'utf8');
        expect(text).toContain('INFO [sync] Standalone engine decision');
        expect(text).toContain('INFO [sync] upload Docs/cli.txt: Uploaded from standalone CLI');

        // Every engine constructed in src/cli/main.ts goes through createStandaloneSyncEngine
        const cliSrc = readFileSync(path.resolve(import.meta.dir, '../src/cli/main.ts'), 'utf8');
        expect(cliSrc.match(/new ProtonDriveSyncEngine\(/g)?.length).toBe(1);
    });
});

// #216: the SDKs log addresses (the drive SDK's sharing logger at INFO: "Inviting user …"; the account SDK at ERROR when an
// address's keys can't be loaded, with an error whose URL carries the address), and none may reach the log or Sentry
describe('addresses in the log', () => {
    test('maskEmails hides anything shaped like an address, and leaves the rest as it was', () => {
        expect(maskEmails('Inviting user sam@example.com with role viewer to node v~n')).toBe('Inviting user <email> with role viewer to node v~n');
        expect(maskEmails('Error loading public keys for email Alex.Doe+drive@mail.proton.me')).toBe('Error loading public keys for email <email>');
        expect(maskEmails('to <josé@exemple.fr>, "a@b.co" and (x_y@sub.example.co.uk).')).toBe('to <<email>>, "<email>" and (<email>).');
        const url = maskEmails('Request failed with status code 422: GET https://mail-api.proton.me/core/v4/keys/all?Email=sam%40example.com&InternalOnly=1');
        expect(url).toBe('Request failed with status code 422: GET https://mail-api.proton.me/core/v4/keys/all?Email=<email>&InternalOnly=1');
        expect(maskEmails('Docs/me@home.pdf uploaded')).toBe('Docs/<email> uploaded');
        // #219: multiple addresses in one token with query/list separators keep the separators and prefixes
        expect(maskEmails('to=a@x.com&cc=b@y.com')).toBe('to=<email>&cc=<email>');
        expect(maskEmails('owner=me@proton.me')).toBe('owner=<email>');
        expect(maskEmails('a@x.com|b@y.com')).toBe('<email>|<email>');
        expect(maskEmails('a@x.com%2Cb@y.com')).toBe('<email>%2C<email>');
        expect(maskEmails('a@x.com+b@y.com')).toBe('<email>+<email>');
        expect(maskEmails('a@x.com#b@y.com?c@z.com!d@w.com')).toBe('<email>#<email>?<email>!<email>');
        // Interior apostrophe is masked while surrounding single quotes stay
        expect(maskEmails("for o'neil@example.com and 'sam@example.com'")).toBe("for <email> and '<email>'");
        // URL-encoded UTF-8 local parts (e.g. account-SDK query strings) are masked in full (#219)
        expect(maskEmails('GET https://x/keys/all?Email=jos%C3%A9%40exemple.fr&InternalOnly=1')).toBe(
            'GET https://x/keys/all?Email=<email>&InternalOnly=1',
        );
        expect(maskEmails('Email=fran%C3%A7ois%40example.fr')).toBe('Email=<email>');
        // Surrogate pairs (emoji delimiter and astral-plane letter)
        expect(maskEmails('😀user@example.com😀 and 𝐚@example.com')).toBe('😀<email>😀 and <email>');
        // Real domain starting with 2x is still masked
        expect(maskEmails('user@2x.com')).toBe('<email>');
        // isValidEmail matches what maskEmails recognises (#219)
        for (const valid of ['user@2x.com', 'Alex.Doe+drive@mail.proton.me', 'josé@exemple.fr', 'u@xn--d1acpjx3f.xn--p1ai']) {
            expect(isValidEmail(valid)).toBe(true);
            expect(maskEmails(valid)).toBe('<email>');
        }
        for (const invalid of ['icon@2x.png', 'sam@gmail.c', 'a(b)@example.com', "o'neil@example.com", 'first/last@example.com']) {
            expect(isValidEmail(invalid)).toBe(false);
        }
        for (const kept of [
            'Version: CLI=external-drive-ubuntu_sync@0.1.0-alpha, SDK=js@0.0.1',
            'no address: user@localhost, @home, user@, node_modules/@protontech/drive-sdk/x.ts',
            'GET https://drive-api.proton.me/drive/shares/abc: 200 (12ms)',
            'Pictures/icon@2x.png',
            'assets/hero@3x.webp',
            'icons/sprite@1.5x.svg',
            'name@2x.ext',
        ]) {
            expect(maskEmails(kept)).toBe(kept);
        }
    });

    test('a long line costs little to mask', () => {
        const blob = 'x'.repeat(200_000);
        const started = performance.now();
        expect(maskEmails(`token ${blob} end`)).toBe(`token ${blob} end`);
        expect(maskEmails(`token ${blob}@host end, then sam@example.com`)).toBe(`token ${blob}@host end, then <email>`);
        const encoded = 'a%40'.repeat(50_000);
        expect(maskEmails(encoded)).toBe(encoded);
        const manyDots = 'a@b.'.repeat(50_000);
        expect(maskEmails(manyDots)).toBe(manyDots);
        const manyValid = 'a@x.com&'.repeat(10_000);
        expect(maskEmails(manyValid)).toBe('<email>&'.repeat(10_000));
        expect(performance.now() - started).toBeLessThan(1000);
    });

    test('a record keeps its level and logger, its message and error are masked, and the error itself is left alone', () => {
        const error = new Error('Request failed: GET https://mail-api.proton.me/core/v4/keys/all?Email=sam%40example.com');
        const record = { time: new Date(0), level: LogLevel.ERROR, loggerName: 'cli', message: 'Error loading public keys for email sam@example.com', error };
        const masked = maskedLogRecord(record);
        expect(masked).toMatchObject({ time: new Date(0), level: LogLevel.ERROR, loggerName: 'cli', message: 'Error loading public keys for email <email>' });
        expect(masked.error).toBeInstanceOf(Error);
        expect((masked.error as Error).message).not.toContain('sam');
        expect((masked.error as Error).stack ?? '').not.toContain('sam');
        expect(error.message).toContain('sam%40example.com');
        expect(record.message).toContain('sam@example.com');
        expect(maskedLogRecord({ ...record, error: 'for sam@example.com' }).error).toBe('for <email>');
        expect(String(maskedLogRecord({ ...record, error: [new Error('a@b.co'), new Error('c@d.co')] }).error)).toBe('Error: <email>,Error: <email>');
        expect(maskedLogRecord({ ...record, error: undefined }).error).toBeUndefined();

        // #219: keep non-address Error fields (code, statusCode, cause, debug) and structured non-Error objects
        const rich = Object.assign(new Error('Failed for sam@example.com'), {
            code: 2501,
            statusCode: 422,
            cause: new Error('inner alex@proton.me'),
            debug: { endpoint: 'keys/all?Email=sam%40example.com', retryable: false },
        });
        const maskedRich = maskedLogRecord({ ...record, error: rich }).error as Error & Record<string, unknown>;
        expect(maskedRich).toBeInstanceOf(Error);
        expect(maskedRich.message).toBe('Failed for <email>');
        expect(maskedRich.code).toBe(2501);
        expect(maskedRich.statusCode).toBe(422);
        expect((maskedRich.cause as Error).message).toBe('inner <email>');
        expect(maskedRich.debug).toEqual({ endpoint: 'keys/all?Email=<email>', retryable: false });
        // Original error is untouched
        expect((rich.debug as { endpoint: string }).endpoint).toContain('sam%40example.com');
        // Non-Error plain object is preserved with keys and strings masked instead of becoming "[object Object]"
        const shared = { info: 'for sam@example.com' };
        const plainWithMethods = {
            status: 422,
            'sam@example.com': 'key not found',
            a: shared,
            b: shared,
            toString() {
                return 'custom';
            },
        };
        const maskedPlain = maskedLogRecord({ ...record, error: plainWithMethods }).error as Record<string, unknown>;
        expect(maskedPlain).toEqual({
            status: 422,
            '<email>': 'key not found',
            a: { info: 'for <email>' },
            b: { info: 'for <email>' },
        });
        // Dropping own function properties keeps String(maskedPlain) safe for log formatters
        expect(() => String(maskedPlain)).not.toThrow();

        // Cyclic error / cause / debug object terminates cleanly with '[Circular]'
        const cyclic: Error & { cause?: unknown; debug?: Record<string, unknown> } = new Error('cycle sam@example.com');
        cyclic.cause = cyclic;
        const loop: Record<string, unknown> = { email: 'alex@proton.me' };
        loop.self = loop;
        cyclic.debug = loop;
        const maskedCyclic = maskedLogRecord({ ...record, error: cyclic }).error as Error & {
            cause?: unknown;
            debug?: Record<string, unknown>;
        };
        expect(maskedCyclic.message).toBe('cycle <email>');
        expect(maskedCyclic.cause).toBe('[Circular]');
        expect(maskedCyclic.debug).toEqual({ email: '<email>', self: '[Circular]' });
    });

    // #544: a name from Proton Drive can hold a line break or a terminal escape: in the log it can't make a line of its own
    test('a line break, a carriage return, an escape or a mark that reverses text in a record shows escaped', () => {
        const record = { time: new Date(0), level: LogLevel.WARNING, loggerName: 'sync', message: 'Kept a\n2026-01-01 INFO fake\r\x1b[2Jb\u202Ec\tok' };
        expect(maskedLogRecord(record).message).toBe('Kept a\\n2026-01-01 INFO fake\\r\\x1b[2Jb\\u202ec\tok');
        const error = new Error('Not found: x\ny');
        const masked = maskedLogRecord({ ...record, error }).error as Error;
        expect(masked.message).toBe('Not found: x\\ny');
        expect((masked.stack ?? '').split('\n')[0]).toBe('Error: Not found: x\\ny');
        expect(maskedLogRecord({ ...record, error: 'a\nb' }).error).toBe('a\\nb');
    });

    test("an address in any logger's line reaches the log file masked", async () => {
        const dir = tempDir();
        const t = initTelemetry({ logDir: dir, logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.INFO, enableConsoleLog: false, enableMetrics: false } as never);
        t.telemetry.getLogger('sharing').info('Inviting user sam@example.com with role viewer to node v~n');
        t.telemetry.getLogger('cli').error('Error loading public keys for email alex@proton.me', new Error('GET https://x/keys/all?Email=alex%40proton.me'));
        await t.flush();
        const text = readFileSync(path.join(dir, 'proton-drive.log'), 'utf8');
        expect(text).toContain('INFO [sharing] Inviting user <email> with role viewer to node v~n');
        expect(text).toContain('ERROR [cli] Error loading public keys for email <email>');
        expect(text).not.toContain('sam@');
        expect(text).not.toContain('alex');
    });

    test("and reaches Sentry's breadcrumbs masked", () => {
        const crumbs = spyOn(sentry, 'addBreadcrumb').mockImplementation(() => {});
        try {
            const t = initTelemetry({ logDir: tempDir(), logLevel: LogLevel.INFO, sdkLogLevel: LogLevel.INFO, enableConsoleLog: false, enableMetrics: false } as never);
            t.telemetry.getLogger('sharing').info('Inviting user sam@example.com with role viewer to node v~n');
            t.telemetry.getLogger('cli').error('Error loading public keys for email alex@proton.me', new Error('for alex@proton.me'));
            const sent = crumbs.mock.calls.map(([c]) => c);
            expect(sent.map((c) => c.message)).toEqual(['Inviting user <email> with role viewer to node v~n', 'Error loading public keys for email <email>']);
            expect(sent[1].data?.error.message).toBe('for <email>');
            expect(sent[1].data?.error.stack ?? '').not.toContain('alex');
        } finally {
            crumbs.mockRestore();
        }
    });
});
