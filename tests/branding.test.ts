import { describe, expect, test } from 'bun:test';

import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const SELF = 'tests/branding.test.ts';

// Files the scan must always see: if they are missing from the list, the list is wrong and a pass would mean nothing.
const SENTINELS = ['src/sdk/config.ts', 'packaging/linux/install.sh', 'package.json'];

// Tracked text files, except vendor/, docs/, bun.lock and binary assets. Throws when the list cannot be trusted.
function scannedFiles(cwd: string = ROOT): string[] {
    const ls = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd });
    if (ls.exitCode !== 0) throw new Error(`git ls-files failed (exit ${ls.exitCode}) in ${cwd}: ${ls.stderr.toString().trim()}`);
    const listed = ls.stdout.toString().split('\0').filter(Boolean);
    for (const sentinel of SENTINELS) {
        if (!listed.includes(sentinel)) throw new Error(`git ls-files in ${cwd} did not list ${sentinel}: the scan would be vacuous`);
    }
    return listed.filter(
        (f) =>
            !f.startsWith('vendor/') &&
            !f.startsWith('docs/') &&
            f !== 'bun.lock' &&
            !/\.(png|jpg|jpeg|gif|ico|woff2?|ttf|otf|zip|gz|pdf|webp)$/i.test(f),
    );
}

function occurrences(pattern: RegExp, allowed: (file: string, line: string) => boolean): string[] {
    const found: string[] = [];
    for (const file of scannedFiles()) {
        if (file === SELF) continue;
        // A link (AGENTS.md, GEMINI.md → CLAUDE.md) is scanned through the file it points to (#512)
        if (lstatSync(path.join(ROOT, file), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
        let text: string;
        try {
            text = readFileSync(path.join(ROOT, file), 'utf8');
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // deleted in the working tree but still listed
            throw err;
        }
        text.split('\n').forEach((line, i) => {
            if (pattern.test(line) && !allowed(file, line)) found.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    return found;
}

// proton-drive-ubuntu is only ever the data folder's old name (#809). Each entry says why.
const OLD_DATA_FOLDER_ALLOWED: Array<[file: string, line: RegExp, why: string]> = [
    ['src/sdk/dataFolders.ts', /^export const OLD_DATA_FOLDER = 'proton-drive-ubuntu';$/, 'the name it is renamed from'],
    ['packaging/linux/install.sh', /^  local old="\$data\/proton-drive-ubuntu"$/, 'proton_app_dir: in use until it is renamed'],
    ['packaging/linux/appimage/AppRun', /^  old="\$data\/proton-drive-ubuntu"$/, 'the AppImage record, until it is renamed'],
    ['linux/nemo/proton_drive_nemo.py', /^    old = os\.path\.join\(_data_home\(\), "proton-drive-ubuntu"\)$/, 'the AppImage record, until it is renamed'],
    ['linux/nautilus/proton_drive_nautilus.py', /^    old = os\.path\.join\(_data_home\(\), "proton-drive-ubuntu"\)$/, 'the AppImage record, until it is renamed'],
    ['linux/nemo/test_proton_drive_nemo.py', /"proton-drive-ubuntu"/, 'its test'],
    ['linux/nautilus/test_proton_drive_nautilus.py', /"proton-drive-ubuntu"/, 'its test'],
    ['tests/appimageAppRun.test.ts', /'proton-drive-ubuntu'/, 'its test'],
    ['tests/uninstallWarning.test.ts', /'proton-drive-ubuntu'/, "the installer's test"],
    ['tests/dataFolders.test.ts', /'proton-drive-ubuntu'/, "the rename's test"],
    ['.github/ISSUE_TEMPLATE/bug_report.yml', /up to version 0\.3\.0, the folder is `proton-drive-ubuntu`/, 'where the log of an older version is'],
    ['CHANGELOG.md', /no longer `proton-drive-ubuntu`/, 'the change itself'],
];

describe('names after #413', () => {
    test('the scan refuses a file list it cannot trust', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'branding-'));
        try {
            expect(() => scannedFiles(dir)).toThrow(/git ls-files/); // not a repo
            Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
            expect(() => scannedFiles(dir)).toThrow(/vacuous/); // a repo that lists nothing
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
        expect(scannedFiles().length).toBeGreaterThan(100);
    });

    test('ch.proton.drive and ch_proton appear nowhere', () => {
        expect(occurrences(/ch\.proton\.drive|ch_proton/, () => false)).toEqual([]);
    });

    test('proton-drive-ubuntu appears only as the old name of the data folder', () => {
        const found = occurrences(/proton-drive-ubuntu/, (file, line) =>
            OLD_DATA_FOLDER_ALLOWED.some(([f, re]) => f === file && re.test(line)),
        );
        expect(found).toEqual([]);
    });

    test('what must not change is unchanged', () => {
        // Another name would need another rename of every install's folders (#809)
        const folders = readFileSync(path.join(ROOT, 'src/sdk/dataFolders.ts'), 'utf8');
        expect(folders).toContain("export const DATA_FOLDER = 'proton-drive-linux';");
        const fileOps = readFileSync(path.join(ROOT, 'src/sdk/fileOps.ts'), 'utf8');
        expect(fileOps).toContain("process.env.PROTON_DRIVE_APP_VERSION || 'external-drive-ubuntu_sync@0.1.0-alpha'");
        expect(fileOps).toContain("export const DEFAULT_CLIENT_UID_PREFIX = 'ubuntu-sync';");
    });

    test('the packages are kosidhar-protondrive', () => {
        const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');
        expect(JSON.parse(read('package.json')).name).toBe('kosidhar-protondrive');
        expect(read('packaging/linux/nfpm.yaml')).toMatch(/^name: kosidhar-protondrive$/m);
        expect(read('packaging/linux/arch/PKGBUILD')).toMatch(/^pkgname=kosidhar-protondrive$/m);
        expect(occurrences(/\/usr\/bin\/proton-drive-ubuntu/, () => false)).toEqual([]);
    });

    test('the daemon is built and found as protondrive, and the old deb build is gone', () => {
        const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');
        expect(read('scripts/build.ts')).not.toContain('alias');
        for (const script of ['packaging/linux/package.sh', 'packaging/linux/install.sh']) {
            expect(read(script)).toMatch(/release\/protondrive\b(?!-)/);
            expect(read(script)).not.toMatch(/release\/proton-drive-ubuntu/);
        }
        expect(read('src/linux/notifications.ts')).toContain("serviceName = 'protondrive.service'");
        for (const gone of [
            'scripts/build-deb.sh',
            'linux/desktop/proton-drive.desktop',
            'linux/systemd/proton-drive-ubuntu.service',
            'linux/icons/proton-drive-ubuntu.svg',
        ]) {
            expect(existsSync(path.join(ROOT, gone))).toBe(false);
        }
    });
});
