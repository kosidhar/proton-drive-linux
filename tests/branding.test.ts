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

// proton-drive-ubuntu is only ever the data folder. Each entry says why.
const DATA_FOLDER_ALLOWED: Array<[file: string, line: RegExp, why: string]> = [
    ['scripts/demo-daemon.ts', /defaultBackingDir: '\/home\/user\/\.local\/share\/proton-drive-ubuntu\/files'/, 'the data folder, in made-up data'],
    ['src/sdk/config.ts', /^const APP_DIR_NAME = 'proton-drive-ubuntu';/, 'the data folder name'],
    ['native-gui/src/main.rs', /\.local\/share\/proton-drive-ubuntu/, 'the data folder, in the layout move and its test'],
    ['packaging/linux/install.sh', /^# \/proton-drive-ubuntu; under sudo, the invoking user's$/, 'proton_app_dir: the data folder (comment)'],
    ['packaging/linux/install.sh', /^  echo "\$\{data:-\$home\/\.local\/share\}\/proton-drive-ubuntu"$/, 'proton_app_dir: the data folder (echo)'],
    ['packaging/linux/appimage/AppRun', /proton-drive-ubuntu\/appimage/, 'the AppImage record in the data folder (#554)'],
    ['linux/nemo/proton_drive_nemo.py', /"proton-drive-ubuntu", "appimage"/, 'the AppImage record in the data folder (#554)'],
    ['linux/nautilus/proton_drive_nautilus.py', /"proton-drive-ubuntu", "appimage"/, 'the AppImage record in the data folder (#554)'],
    ['linux/nemo/test_proton_drive_nemo.py', /"proton-drive-ubuntu"/, 'its test'],
    ['linux/nautilus/test_proton_drive_nautilus.py', /"proton-drive-ubuntu"/, 'its test'],
    ['tests/appimageAppRun.test.ts', /proton-drive-ubuntu\/appimage/, 'its test'],
    ['docs/INSTALL.md', /proton-drive-ubuntu\/appimage/, 'removing the AppImage record'],
    ['docs/USER_GUIDE.md', /~\/\.local\/share\/proton-drive-ubuntu\/files/, 'the data folder, where the store lives'],
    ['docs/INSTALL.md', /^caches, in `~\/\.local\/share\/proton-drive-ubuntu`, and its logs, in `~\/\.local\/state\/proton-drive-ubuntu`\. Delete those$/, 'the data folders, which an uninstall leaves'],
    ['CLAUDE.md', /^   D=~\/\.local\/share\/proton-drive-ubuntu$/, "the data folder, in the owner's-laptop install steps (backing up the sync database)"],
    ['.github/ISSUE_TEMPLATE/bug_report.yml', /`~\/\.local\/state\/proton-drive-ubuntu\/proton-drive\.log`/, "the service's log, in the data folders, for bug reports"],
    ['.github/ISSUE_TEMPLATE/bug_report.yml', /`~\/\.local\/share\/proton-drive-ubuntu\/vfs\.log`/, "the drive helper's log, in the data folder, for bug reports"],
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

    test('proton-drive-ubuntu appears only as the data folder', () => {
        const found = occurrences(/proton-drive-ubuntu/, (file, line) =>
            DATA_FOLDER_ALLOWED.some(([f, re]) => f === file && re.test(line)),
        );
        expect(found).toEqual([]);
    });

    test('what must not change is unchanged', () => {
        const config = readFileSync(path.join(ROOT, 'src/sdk/config.ts'), 'utf8');
        expect(config).toContain("const APP_DIR_NAME = 'proton-drive-ubuntu';");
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
