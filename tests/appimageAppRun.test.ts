import { afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const APPRUN = path.join(ROOT, 'packaging/linux/appimage/AppRun');
const APP_ID = 'io.github.kosidhar.ProtonDrive';

const KIO = 'kio/servicemenus/protondrive.desktop';
const NAUTILUS = 'nautilus-python/extensions/kosidhar_protondrive_nautilus.py';
const NEMO = 'nemo-python/extensions/proton_drive_nemo.py';
const PLUGIN_DIR = 'qt6/plugins/kf6/overlayicon';
const PLUGIN = 'protondrive_overlay.so';
const QT_SCRIPT = 'protondrive-qt-plugins.sh';
const PLUGIN_DIR5 = 'qt5/plugins/kf5/overlayicon';

const temps: string[] = [];
afterEach(() => {
    for (const t of temps.splice(0)) {
        rmSync(t, { recursive: true, force: true });
    }
});

function tmp(): string {
    const d = mkdtempSync(path.join(os.tmpdir(), 'apprun-'));
    temps.push(d);
    return d;
}

/** A read-only directory that is removed again after the test. */
function readOnlyDir(): string {
    const d = path.join(tmp(), 'ro');
    mkdirSync(d);
    chmodSync(d, 0o500);
    return d;
}

function stub(file: string, body: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

interface Env {
    appDir: string;
    home: string;
    data: string;
    calls: string;
    /** The host's /usr (PROTONDRIVE_HOST_ROOT) and its data folders (XDG_DATA_DIRS), both empty. */
    host: string;
    sys: string;
}

function fakeAppDir(): Env {
    const root = tmp();
    const appDir = path.join(root, 'AppDir');
    const calls = path.join(root, 'calls.log');
    const bin = path.join(appDir, 'usr/bin');
    stub(path.join(bin, 'protondrive'), 'echo "cli:$*"');
    stub(path.join(bin, 'protondrive-gui'), 'echo "gui:$*"');
    stub(path.join(bin, 'update-mime-database'), `echo "mime:$*" >> "${calls}"`);
    stub(path.join(bin, 'update-desktop-database'), `echo "desktop:$*" >> "${calls}"`);
    const share = path.join(appDir, 'usr/share');
    mkdirSync(path.join(share, 'mime/packages'), { recursive: true });
    mkdirSync(path.join(share, 'applications'), { recursive: true });
    mkdirSync(path.join(share, 'icons/hicolor/scalable/mimetypes'), { recursive: true });
    copyFileSync(
        path.join(ROOT, `packaging/linux/${APP_ID}.xml`),
        path.join(share, `mime/packages/${APP_ID}.xml`),
    );
    copyFileSync(
        path.join(ROOT, `packaging/linux/${APP_ID}.OpenDoc.desktop`),
        path.join(share, `applications/${APP_ID}.OpenDoc.desktop`),
    );
    for (const k of ['doc', 'sheet']) {
        const n = `application-vnd.proton.${k}.svg`;
        copyFileSync(
            path.join(ROOT, 'assets/mimetypes', n),
            path.join(share, 'icons/hicolor/scalable/mimetypes', n),
        );
    }
    // The file manager integration the package stages, as the AppImage carries it
    for (const [from, to] of [
        ['linux/dolphin/protondrive.desktop', KIO],
        ['linux/nautilus/proton_drive_nautilus.py', NAUTILUS],
        ['linux/nemo/proton_drive_nemo.py', NEMO],
    ]) {
        mkdirSync(path.dirname(path.join(share, to)), { recursive: true });
        copyFileSync(path.join(ROOT, from), path.join(share, to));
    }
    mkdirSync(path.join(share, 'icons/hicolor/scalable/emblems'), { recursive: true });
    for (const e of readdirSync(path.join(ROOT, 'linux/icons/emblems'))) {
        copyFileSync(
            path.join(ROOT, 'linux/icons/emblems', e),
            path.join(share, 'icons/hicolor/scalable/emblems', e),
        );
    }
    // Dolphin's status icons: the plugin and the Plasma login script, as the stage carries them
    mkdirSync(path.join(appDir, 'usr/lib', PLUGIN_DIR), { recursive: true });
    writeFileSync(path.join(appDir, 'usr/lib', PLUGIN_DIR, PLUGIN), 'fake plugin\n');
    mkdirSync(path.join(appDir, 'usr/lib', PLUGIN_DIR5), { recursive: true });
    writeFileSync(path.join(appDir, 'usr/lib', PLUGIN_DIR5, PLUGIN), 'fake Plasma 5 plugin\n');
    mkdirSync(path.join(share, 'protondrive'), { recursive: true });
    copyFileSync(
        path.join(ROOT, `linux/dolphin/${QT_SCRIPT}`),
        path.join(share, 'protondrive', QT_SCRIPT),
    );
    // AppRun puts usr/bin first on PATH, so no test can send a real notification
    // Each argument in brackets, so a change in how they are quoted shows. One write per call: it
    // runs in the background, next to the other stubs.
    stub(
        path.join(bin, 'notify-send'),
        `out=notify:; for a in "$@"; do out="$out[$a]"; done; printf '%s\\n' "$out" >> "${calls}"`,
    );
    copyFileSync(APPRUN, path.join(appDir, 'AppRun'));
    chmodSync(path.join(appDir, 'AppRun'), 0o755);
    const home = path.join(root, 'home');
    const data = path.join(root, 'data');
    mkdirSync(home);
    mkdirSync(data);
    const host = path.join(root, 'host');
    const sys = path.join(root, 'sys');
    mkdirSync(host);
    mkdirSync(sys);
    return { appDir, home, data, calls, host, sys };
}

function run(env: Env, args: string[], extra: Record<string, string> = {}) {
    const e: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        KDE_SESSION_VERSION: '6',
        HOME: env.home,
        XDG_DATA_HOME: env.data,
        PROTONDRIVE_HOST_ROOT: env.host,
        XDG_DATA_DIRS: env.sys,
        ...extra,
    };
    const p = Bun.spawnSync(['sh', path.join(env.appDir, 'AppRun'), ...args], {
        env: e,
        timeout: 20000,
    });
    return {
        code: p.exitCode,
        out: p.stdout.toString().trim(),
        err: p.stderr.toString(),
    };
}

function appImage(): string {
    const d = path.join(tmp(), 'My Apps');
    mkdirSync(d);
    const f = path.join(d, 'kosidhar "q".AppImage');
    writeFileSync(f, 'x', { mode: 0o755 });
    return f;
}

const desktopPath = (env: Env) => path.join(env.data, `applications/${APP_ID}.OpenDoc.desktop`);
const mimePath = (env: Env) => path.join(env.data, `mime/packages/${APP_ID}.xml`);
const iconPath = (env: Env, k: string) =>
    path.join(env.data, `icons/hicolor/scalable/mimetypes/application-vnd.proton.${k}.svg`);
const recordPath = (env: Env) => path.join(env.data, 'proton-drive-linux/appimage');
const isExec = (f: string) => (statSync(f).mode & 0o111) !== 0;
/** Pretends the host has nautilus-python and/or nemo-python installed. */
function withBindings(env: Env, ...which: ('nautilus' | 'nemo')[]): void {
    for (const w of which) {
        const dir = path.join(
            env.host,
            `usr/lib/x86_64-linux-gnu/${w}/extensions-${w === 'nemo' ? '3.0' : '4'}`,
        );
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, `lib${w}-python.so`), '');
    }
}
/** Pretends the host has KDE's KIO library, which is what tells the AppImage that Dolphin is here. */
function withKf6(env: Env): void {
    const dir = path.join(env.host, 'usr/lib/x86_64-linux-gnu');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'libKF6KIOCore.so.6'), '');
}
/** Pretends the host's Qt is 6.<minor>: Qt tags its symbols with the minor version that added them (#615). */
function withQtCore(env: Env, minor: number): void {
    const dir = path.join(env.host, 'usr/lib/x86_64-linux-gnu');
    mkdirSync(dir, { recursive: true });
    const tags = Array.from({ length: minor + 1 }, (_, i) => `Qt_6.${i}\0`).join('');
    writeFileSync(path.join(dir, 'libQt6Core.so.6'), `\x7fELF\0${tags}`);
}
/** Pretends the host has KF5's KIOWidgets, which tells the AppImage that Plasma 5's Dolphin is here (#617). */
function withKf5(env: Env): void {
    const dir = path.join(env.host, 'usr/lib/x86_64-linux-gnu');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'libKF5KIOWidgets.so.5'), '');
}
/** Pretends the host's Qt 5 is 5.<minor>, by its symbol tags (#617). */
function withQt5Core(env: Env, minor: number): void {
    const dir = path.join(env.host, 'usr/lib/x86_64-linux-gnu');
    mkdirSync(dir, { recursive: true });
    const tags = Array.from({ length: minor + 1 }, (_, i) => `Qt_5.${i}\0`).join('');
    writeFileSync(path.join(dir, 'libQt5Core.so.5'), `\x7fELF\0${tags}`);
}
/** Pretends a package or `install.sh --user` is installed. */
function withPackage(
    env: Env,
    how: 'bin' | 'userbin' | 'kio' | 'nautilus' | 'nemo' | 'qt-deb' | 'qt-lib64' | 'qt-lib' | 'qt5-deb' | 'qt5-lib64' | 'qt5-lib',
): void {
    const put = (f: string) => {
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, 'package\n', { mode: 0o755 });
    };
    if (how === 'bin') put(path.join(env.host, 'usr/bin/protondrive'));
    if (how === 'userbin') put(path.join(env.home, '.local/bin/protondrive'));
    if (how === 'kio') put(path.join(env.sys, KIO));
    if (how === 'nautilus') put(path.join(env.sys, NAUTILUS));
    if (how === 'nemo') put(path.join(env.sys, NEMO));
    if (how === 'qt-deb') put(path.join(env.host, 'usr/lib/x86_64-linux-gnu', PLUGIN_DIR, PLUGIN));
    if (how === 'qt-lib64') put(path.join(env.host, 'usr/lib64', PLUGIN_DIR, PLUGIN));
    if (how === 'qt-lib') put(path.join(env.host, 'usr/lib', PLUGIN_DIR, PLUGIN));
    if (how === 'qt5-deb') put(path.join(env.host, 'usr/lib/x86_64-linux-gnu', PLUGIN_DIR5, PLUGIN));
    if (how === 'qt5-lib64') put(path.join(env.host, 'usr/lib64', PLUGIN_DIR5, PLUGIN));
    if (how === 'qt5-lib') put(path.join(env.host, 'usr/lib', PLUGIN_DIR5, PLUGIN));
}
const pluginPath = (env: Env) => path.join(env.home, '.local/lib', PLUGIN_DIR, PLUGIN);
const pluginPath5 = (env: Env) => path.join(env.home, '.local/lib', PLUGIN_DIR5, PLUGIN);
const scriptPath = (env: Env, config?: string) =>
    path.join(config ?? path.join(env.home, '.config'), 'plasma-workspace/env', QT_SCRIPT);
const staged = (env: Env, rel: string) => readFileSync(path.join(env.appDir, 'usr', rel));
const NOTIFY =
    `notify:[--app-name=Proton Drive][--][Dolphin's sync status icons]` +
    '[Dolphin shows them after you log out and back in.]';
const notifyLines = (env: Env) => callLines(env).filter((l) => l.startsWith('notify:'));
// AppRun sends the notification in the background: wait for it, or give a stray one time to show up
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function notified(env: Env) {
    for (let i = 0; i < 100 && notifyLines(env).length === 0; i++) await sleep(50);
    await sleep(100);
    return notifyLines(env);
}
async function quiet(env: Env) {
    await sleep(500);
    return notifyLines(env);
}
const callLines = (env: Env) =>
    existsSync(env.calls) ? readFileSync(env.calls, 'utf8').trim().split('\n') : [];

describe('AppImage AppRun', () => {
    test('(a) outside an AppImage nothing is written and dispatch works', () => {
        const env = fakeAppDir();
        expect(run(env, ['open-doc', 'x']).out).toBe('cli:open-doc x');
        expect(run(env, []).out).toBe('gui:');
        expect(run(env, ['--version']).out).toBe('gui:--version');
        expect(existsSync(desktopPath(env))).toBe(false);
        expect(existsSync(mimePath(env))).toBe(false);
        expect(callLines(env)).toEqual([]);
    });

    test('(b) first AppImage run registers types, icons and handler', () => {
        const env = fakeAppDir();
        const ai = appImage();
        const r = run(env, ['open-doc', 'x'], { APPIMAGE: ai });
        expect(r.out).toBe('cli:open-doc x');
        expect(existsSync(mimePath(env))).toBe(true);
        expect(existsSync(iconPath(env, 'doc'))).toBe(true);
        expect(existsSync(iconPath(env, 'sheet'))).toBe(true);
        const d = readFileSync(desktopPath(env), 'utf8');
        // The file's string escaping comes first: a literal backslash is four, " ` $ get two.
        const escaped = ai.replace(/\\/g, '\\\\\\\\').replace(/["`$]/g, (c) => '\\\\' + c);
        expect(d).toContain(`Exec="${escaped}" open-doc %f\n`);
        expect(d).toContain('X-Kosidhar-AppImage=true');
        // TryExec is a plain string: only backslashes are escaped (none in this path)
        expect(d).toContain(`TryExec=${ai}\n`);
        expect(d).toContain('MimeType=application/vnd.proton.doc;application/vnd.proton.sheet;');
        expect(callLines(env)).toEqual([
            `mime:${env.data}/mime`,
            `desktop:${env.data}/applications`,
        ]);
    });

    test('(b2) a path with a percent sign is skipped (GLib rejects it) and the app still starts', () => {
        const env = fakeAppDir();
        const d = path.join(tmp(), '100%');
        mkdirSync(d);
        const ai = path.join(d, 'a.AppImage');
        writeFileSync(ai, 'x', { mode: 0o755 });
        const r = run(env, ['open-doc', 'x'], { APPIMAGE: ai });
        expect(r.out).toBe('cli:open-doc x');
        expect(existsSync(desktopPath(env))).toBe(false);
        expect(existsSync(mimePath(env))).toBe(false);
        expect(callLines(env)).toEqual([]);
    });

    const hasGio =
        Bun.spawnSync([
            'python3',
            '-I',
            '-c',
            'import gi; gi.require_version("Gio","2.0")',
        ]).exitCode === 0;
    if (!hasGio) console.log('skipping the GLib check: python3 gi (Gio 2.0) is not available');
    test.skipIf(!hasGio)('(g) GLib loads the written entry and reads back the exact path', () => {
        const env = fakeAppDir();
        const ai = path.join(tmp(), 'My Apps', 'kosidhar "q" $x `y` \\z.AppImage');
        mkdirSync(path.dirname(ai));
        writeFileSync(ai, 'x', { mode: 0o755 });
        run(env, [], { APPIMAGE: ai });
        const script = [
            'import sys',
            'import gi',
            'gi.require_version("Gio", "2.0")',
            'from gi.repository import Gio, GLib',
            'try:',
            '    a = Gio.DesktopAppInfo.new_from_filename(sys.argv[1])',
            'except TypeError:  # PyGObject raises when the constructor returns NULL',
            '    a = None',
            'print("NULL" if a is None else GLib.shell_parse_argv(a.get_commandline())[1][0])',
        ].join('\n');
        const load = () =>
            Bun.spawnSync(['python3', '-I', '-W', 'ignore', '-c', script, desktopPath(env)])
                .stdout.toString()
                .replace(/\n$/, '');
        expect(load()).toBe(ai);
        // Once the AppImage is gone GLib ignores the entry, so a system handler wins again.
        rmSync(ai);
        expect(load()).toBe('NULL');
    });

    test('(c) a second run with the same AppImage writes nothing', () => {
        const env = fakeAppDir();
        const ai = appImage();
        run(env, ['open-doc', 'x'], { APPIMAGE: ai });
        const before = readFileSync(desktopPath(env), 'utf8');
        const r = run(env, ['open-doc', 'x'], { APPIMAGE: ai });
        expect(r.out).toBe('cli:open-doc x');
        expect(readFileSync(desktopPath(env), 'utf8')).toBe(before);
        expect(callLines(env).length).toBe(2);
    });

    test('(d) a moved AppImage rewrites the marked entry', () => {
        const env = fakeAppDir();
        run(env, [], { APPIMAGE: appImage() });
        const other = path.join(tmp(), 'other.AppImage');
        writeFileSync(other, 'x');
        run(env, [], { APPIMAGE: other });
        const d = readFileSync(desktopPath(env), 'utf8');
        expect(d).toContain(`Exec="${other}" open-doc %f`);
        expect(d).toContain('X-Kosidhar-AppImage=true');
        expect(callLines(env).length).toBe(4);
    });

    test('(e) an unmarked entry is left untouched', () => {
        const env = fakeAppDir();
        mkdirSync(path.dirname(desktopPath(env)), { recursive: true });
        const mine = '[Desktop Entry]\nExec=protondrive open-doc %f\n';
        writeFileSync(desktopPath(env), mine);
        run(env, [], { APPIMAGE: appImage() });
        expect(readFileSync(desktopPath(env), 'utf8')).toBe(mine);
    });

    test('(f) an unwritable data dir still launches the app', () => {
        const env = fakeAppDir();
        const r = run(env, ['open-doc', 'x'], { APPIMAGE: appImage(), XDG_DATA_HOME: readOnlyDir() });
        expect(r.code).toBe(0);
        expect(r.out).toBe('cli:open-doc x');
    });

    test('(f2) the app exit code is passed through when integration fails', () => {
        const env = fakeAppDir();
        stub(path.join(env.appDir, 'usr/bin/protondrive'), 'exit 7');
        expect(run(env, ['x'], { APPIMAGE: appImage(), XDG_DATA_HOME: readOnlyDir() }).code).toBe(7);
    });

    const kioPath = (env: Env) => path.join(env.data, KIO);
    const extPath = (env: Env, which: string) => path.join(env.data, which);
    const escaped = (p: string) => p.replace(/\\/g, '\\\\\\\\').replace(/["`$]/g, (c) => '\\\\' + c);

    test('(h) a fresh run writes the Dolphin menu: executable, quoted, with TryExec', () => {
        const env = fakeAppDir();
        const ai = appImage();
        run(env, ['x'], { APPIMAGE: ai });
        const k = kioPath(env);
        expect(isExec(k)).toBe(true);
        const text = readFileSync(k, 'utf8');
        const q = escaped(ai);
        expect(text).toContain(`Exec="${q}" pin --notify %F\n`);
        expect(text).toContain(`Exec="${q}" free --notify %F\n`);
        expect(text).toContain(`Exec="${q}" hide --notify %F\n`);
        expect(text).toContain(`Exec="${q}" --share %f\n`);
        expect(text).toContain(`Exec="${q}" sync\n`);
        expect(text).toContain(`Exec="${q}" --tab home\n`);
        expect(text).not.toMatch(/^Exec=protondrive/m);
        expect(text).toContain(`TryExec=${ai}\n`);
        // Both keys are in the main group, not in an action's
        const main = text.split('[Desktop Action')[0];
        expect(main).toContain('TryExec=');
        expect(main).toContain('X-Kosidhar-AppImage=true');
        // everything else is the packaged menu
        expect(text).toContain('Actions=ProtonDriveKeep;');
        expect(text).toContain('X-KDE-Submenu=Proton Drive');
    });

    test.skipIf(!hasGio)('(h2) GLib reads the Dolphin menu and its TryExec back', () => {
        const env = fakeAppDir();
        const ai = path.join(tmp(), 'My Apps', 'kosidhar "q" $x `y` \\z.AppImage');
        mkdirSync(path.dirname(ai));
        writeFileSync(ai, 'x', { mode: 0o755 });
        run(env, [], { APPIMAGE: ai });
        const script = [
            'import sys',
            'import gi',
            'gi.require_version("Gio", "2.0")',
            'from gi.repository import Gio, GLib',
            'kf = GLib.KeyFile()',
            'kf.load_from_file(sys.argv[1], GLib.KeyFileFlags.NONE)',
            'print(kf.get_string("Desktop Entry", "TryExec"))',
            'print(GLib.shell_parse_argv(kf.get_string("Desktop Action ProtonDriveKeep", "Exec"))[1][0])',
        ].join('\n');
        const out = Bun.spawnSync(['python3', '-I', '-W', 'ignore', '-c', script, kioPath(env)])
            .stdout.toString()
            .split('\n');
        expect(out[0]).toBe(ai);
        expect(out[1]).toBe(ai);
    });

    test('(i) the Nemo and Nautilus extensions are written only where their bindings are installed', () => {
        const none = fakeAppDir();
        run(none, [], { APPIMAGE: appImage() });
        expect(existsSync(extPath(none, NAUTILUS))).toBe(false);
        expect(existsSync(extPath(none, NEMO))).toBe(false);
        expect(existsSync(path.join(none.data, 'icons/hicolor/scalable/emblems'))).toBe(false);

        const nautilusOnly = fakeAppDir();
        withBindings(nautilusOnly, 'nautilus');
        run(nautilusOnly, [], { APPIMAGE: appImage() });
        expect(readFileSync(extPath(nautilusOnly, NAUTILUS), 'utf8')).toBe(
            readFileSync(path.join(ROOT, 'linux/nautilus/proton_drive_nautilus.py'), 'utf8'),
        );
        expect(existsSync(extPath(nautilusOnly, NEMO))).toBe(false);
        expect(
            existsSync(path.join(nautilusOnly.data, 'icons/hicolor/scalable/emblems/emblem-protondrive-pinned.svg')),
        ).toBe(true);

        const nemoOnly = fakeAppDir();
        withBindings(nemoOnly, 'nemo');
        run(nemoOnly, [], { APPIMAGE: appImage() });
        expect(existsSync(extPath(nemoOnly, NAUTILUS))).toBe(false);
        expect(isExec(extPath(nemoOnly, NEMO))).toBe(false);
        expect(readFileSync(extPath(nemoOnly, NEMO), 'utf8')).toBe(
            readFileSync(path.join(ROOT, 'linux/nemo/proton_drive_nemo.py'), 'utf8'),
        );
    });

    test('(j) the AppImage records its path first and then what it wrote', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus', 'nemo');
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        const lines = readFileSync(recordPath(env), 'utf8').trim().split('\n');
        expect(lines[0]).toBe(ai);
        expect(lines).toContain(extPath(env, NAUTILUS));
        expect(lines).toContain(extPath(env, NEMO));
        expect(lines.some((l) => l.endsWith('emblem-protondrive-pinned.svg'))).toBe(true);
        // a second run changes nothing
        const before = readFileSync(recordPath(env), 'utf8');
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(recordPath(env), 'utf8')).toBe(before);
    });

    for (const how of ['bin', 'userbin'] as const) {
        test(`(k) with the packaged binary present (${how}) nothing of the file managers is written`, () => {
            const env = fakeAppDir();
            withBindings(env, 'nautilus', 'nemo');
            withKf6(env);
            withPackage(env, how);
            const r = run(env, ['open-doc', 'x'], { APPIMAGE: appImage() });
            expect(r.out).toBe('cli:open-doc x');
            expect(existsSync(kioPath(env))).toBe(false);
            expect(existsSync(extPath(env, NAUTILUS))).toBe(false);
            expect(existsSync(extPath(env, NEMO))).toBe(false);
            expect(existsSync(pluginPath(env))).toBe(false);
            expect(existsSync(scriptPath(env))).toBe(false);
            expect(existsSync(recordPath(env))).toBe(false);
            // the Docs and Sheets handler is still registered
            expect(existsSync(desktopPath(env))).toBe(true);
        });
    }

    test('(j2) the record goes in the folder the app uses: the old one until the service has renamed it (#809)', () => {
        const old = (env: Env) => path.join(env.data, 'proton-drive-ubuntu');
        // Not renamed yet: a folder at the new name would keep the service from renaming the old one
        const before = fakeAppDir();
        withBindings(before, 'nautilus');
        mkdirSync(old(before), { recursive: true });
        run(before, [], { APPIMAGE: appImage() });
        expect(existsSync(path.join(old(before), 'appimage'))).toBe(true);
        expect(existsSync(path.dirname(recordPath(before)))).toBe(false);
        // Renamed, with a link at the old name
        const after = fakeAppDir();
        withBindings(after, 'nautilus');
        mkdirSync(path.dirname(recordPath(after)), { recursive: true });
        symlinkSync('proton-drive-linux', old(after));
        run(after, [], { APPIMAGE: appImage() });
        expect(existsSync(recordPath(after))).toBe(true);
        // The records are at the new name: what is at the old one since isn't the app's folder
        rmSync(recordPath(after));
        rmSync(old(after));
        mkdirSync(old(after));
        writeFileSync(path.join(path.dirname(recordPath(after)), 'ubuntu-sync-state.sqlite'), '');
        run(after, [], { APPIMAGE: appImage() });
        expect(existsSync(recordPath(after))).toBe(true);
    });

    test('(k2) a packaged copy of one piece blocks only that piece', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus', 'nemo');
        withPackage(env, 'kio');
        withPackage(env, 'nautilus');
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(kioPath(env))).toBe(false);
        expect(existsSync(extPath(env, NAUTILUS))).toBe(false);
        expect(existsSync(extPath(env, NEMO))).toBe(true);
    });

    test('(k3) installing a system package later takes back what the AppImage wrote, and only that', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus');
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(kioPath(env))).toBe(true);
        // a file of the user's, in the same folder
        const keep = extPath(env, 'nautilus-python/extensions/mine.py');
        writeFileSync(keep, 'mine');
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(kioPath(env))).toBe(false);
        expect(existsSync(extPath(env, NAUTILUS))).toBe(false);
        expect(existsSync(recordPath(env))).toBe(false);
        expect(existsSync(path.join(env.data, 'icons/hicolor/scalable/emblems/emblem-protondrive-pinned.svg'))).toBe(false);
        expect(readFileSync(keep, 'utf8')).toBe('mine');
    });

    test("(k4) a crafted record never makes the cleanup remove anything but the AppImage's own copies", () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus');
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        const outside = path.join(tmp(), 'victim');
        writeFileSync(outside, 'v');
        const mine = path.join(env.data, 'applications/mine.desktop');
        writeFileSync(mine, 'm');
        const traversal = `${env.data}/../${path.basename(path.dirname(outside))}/victim`;
        writeFileSync(
            recordPath(env),
            [ai, traversal, outside, mine, `${env.data}/../../../etc/hostname`].join('\n') + '\n',
        );
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(outside, 'utf8')).toBe('v');
        expect(readFileSync(mine, 'utf8')).toBe('m');
        // the AppImage's own unchanged copies are still taken back
        expect(existsSync(extPath(env, NAUTILUS))).toBe(false);
        expect(existsSync(kioPath(env))).toBe(false);
    });

    test('(k5) a --user install over the AppImage keeps its files, and the AppImage leaves them', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus');
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        // install.sh --user: same paths, written in place, and the binary appears
        const userExt = readFileSync(path.join(env.appDir, 'usr/share', NAUTILUS), 'utf8');
        writeFileSync(extPath(env, NAUTILUS), userExt);
        writeFileSync(kioPath(env), '[Desktop Entry]\nType=Service\nExec=protondrive sync\n', { mode: 0o755 });
        withPackage(env, 'userbin');
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(extPath(env, NAUTILUS), 'utf8')).toBe(userExt);
        expect(readFileSync(kioPath(env), 'utf8')).toContain('Exec=protondrive sync');
        expect(
            existsSync(path.join(env.data, 'icons/hicolor/scalable/emblems/emblem-protondrive-pinned.svg')),
        ).toBe(true);
    });

    test('(k6) a symlinked path is not followed by the cleanup', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus');
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        // the extensions folder becomes a link to a folder with an identical file
        const real = path.join(tmp(), 'elsewhere');
        mkdirSync(real);
        copyFileSync(extPath(env, NAUTILUS), path.join(real, path.basename(NAUTILUS)));
        rmSync(path.dirname(extPath(env, NAUTILUS)), { recursive: true });
        symlinkSync(real, path.dirname(extPath(env, NAUTILUS)));
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(path.join(real, path.basename(NAUTILUS)))).toBe(true);
    });

    test('(k7) a copy that no longer matches the AppImage (edited, or another version) is kept', () => {
        const env = fakeAppDir();
        withBindings(env, 'nemo');
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        writeFileSync(extPath(env, NEMO), "# somebody else's\n");
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(extPath(env, NEMO), 'utf8')).toBe("# somebody else's\n");
    });

    test('(s) Dolphin\'s status icons: the plugin and the login script, once, with one notification', async () => {
        const env = fakeAppDir();
        withKf6(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(pluginPath(env))).toEqual(staged(env, `lib/${PLUGIN_DIR}/${PLUGIN}`));
        expect(statSync(pluginPath(env)).mode & 0o777).toBe(0o644);
        expect(readFileSync(scriptPath(env))).toEqual(staged(env, `share/protondrive/${QT_SCRIPT}`));
        const lines = readFileSync(recordPath(env), 'utf8').trim().split('\n');
        expect(lines).toContain(pluginPath(env));
        expect(lines).toContain(scriptPath(env));
        expect(await notified(env)).toEqual([NOTIFY]);

        const record = readFileSync(recordPath(env), 'utf8');
        const plugin = readFileSync(pluginPath(env));
        run(env, [], { APPIMAGE: ai });
        expect(await notified(env)).toEqual([NOTIFY]);
        expect(readFileSync(recordPath(env), 'utf8')).toBe(record);
        expect(readFileSync(pluginPath(env))).toEqual(plugin);
        expect(readFileSync(scriptPath(env))).toEqual(staged(env, `share/protondrive/${QT_SCRIPT}`));
    });

    test('(s) the login script goes under XDG_CONFIG_HOME when it is set', async () => {
        const env = fakeAppDir();
        withKf6(env);
        const config = path.join(tmp(), 'cfg');
        run(env, [], { APPIMAGE: appImage(), XDG_CONFIG_HOME: config });
        expect(existsSync(scriptPath(env, config))).toBe(true);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(readFileSync(recordPath(env), 'utf8')).toContain(scriptPath(env, config));
        expect(await notified(env)).toEqual([NOTIFY]);
    });

    for (const version of [undefined, '5']) {
        test(`(s1) outside a Plasma 6 session (KDE_SESSION_VERSION=${version}) both files are written, with no notification`, async () => {
            const env = fakeAppDir();
            withKf6(env);
            const e: Record<string, string> = { APPIMAGE: appImage() };
            if (version === undefined) {
                // a Plasma 6 session is the default of run(); here there is no session version at all
                const p = Bun.spawnSync(['sh', path.join(env.appDir, 'AppRun')], {
                    env: {
                        PATH: process.env.PATH ?? '/usr/bin:/bin',
                        HOME: env.home,
                        XDG_DATA_HOME: env.data,
                        PROTONDRIVE_HOST_ROOT: env.host,
                        XDG_DATA_DIRS: env.sys,
                        ...e,
                    },
                    timeout: 20000,
                });
                expect(p.exitCode).toBe(0);
            } else {
                run(env, [], { ...e, KDE_SESSION_VERSION: version });
            }
            expect(existsSync(pluginPath(env))).toBe(true);
            expect(existsSync(scriptPath(env))).toBe(true);
            expect(await quiet(env)).toEqual([]);
        });
    }

    test('(s2) without KF6 neither file is written and nothing is announced', async () => {
        const env = fakeAppDir();
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(pluginPath(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(await quiet(env)).toEqual([]);
    });

    test('(s8) with Qt older than 6.8 neither file is written, and an earlier copy is taken back (#615)', async () => {
        const env = fakeAppDir();
        withKf6(env);
        withQtCore(env, 7);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(await quiet(env)).toEqual([]);

        // Qt 6.8, and a later one that still has the 6.8 tag, get both
        withQtCore(env, 8);
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(env))).toBe(true);
        expect(existsSync(scriptPath(env))).toBe(true);
        withQtCore(env, 10);
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(env))).toBe(true);

        // Back to an older Qt: ours are taken back and leave the record
        withQtCore(env, 7);
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        const record = readFileSync(recordPath(env), 'utf8');
        expect(record).not.toContain(PLUGIN);
        expect(record).not.toContain(QT_SCRIPT);
    });

    const recordLines = (env: Env) => readFileSync(recordPath(env), 'utf8').trim().split('\n');

    test("(s9) a Plasma 6 copy the AppImage can't place (a symlink there) leaves its login script alone, as before (#617)", async () => {
        const env = fakeAppDir();
        withKf6(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(scriptPath(env))).toBe(true);
        // Someone points the plugin path at their own build
        const own = path.join(env.home, 'my-build', PLUGIN);
        mkdirSync(path.dirname(own), { recursive: true });
        writeFileSync(own, 'my own build\n');
        rmSync(pluginPath(env));
        symlinkSync(own, pluginPath(env));
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(pluginPath(env), 'utf8')).toBe('my own build\n');
        expect(existsSync(scriptPath(env))).toBe(true);
        expect(recordLines(env)).toContain(scriptPath(env));
    });

    test('(p1) KF5 alone: the Plasma 5 copy and the script, with one notification in a Plasma 5 session (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        run(env, [], { APPIMAGE: appImage(), KDE_SESSION_VERSION: '5' });
        expect(readFileSync(pluginPath5(env))).toEqual(staged(env, `lib/${PLUGIN_DIR5}/${PLUGIN}`));
        expect(statSync(pluginPath5(env)).mode & 0o777).toBe(0o644);
        expect(readFileSync(scriptPath(env))).toEqual(staged(env, `share/protondrive/${QT_SCRIPT}`));
        expect(existsSync(pluginPath(env))).toBe(false);
        expect(recordLines(env)).toContain(pluginPath5(env));
        expect(recordLines(env)).toContain(scriptPath(env));
        expect(await notified(env)).toEqual([NOTIFY]);
    });

    test('(p2) KF5 alone in a Plasma 6 session: both files, no notification (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        run(env, [], { APPIMAGE: appImage(), KDE_SESSION_VERSION: '6' });
        expect(existsSync(pluginPath5(env))).toBe(true);
        expect(existsSync(scriptPath(env))).toBe(true);
        expect(await quiet(env)).toEqual([]);
    });

    test('(p3) KF5 and KF6: both copies, one script, one notification (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        withKf6(env);
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(pluginPath(env))).toBe(true);
        expect(existsSync(pluginPath5(env))).toBe(true);
        expect(existsSync(scriptPath(env))).toBe(true);
        expect(await notified(env)).toEqual([NOTIFY]);
    });

    for (const how of ['qt5-deb', 'qt5-lib64', 'qt5-lib'] as const) {
        test(`(p4) a package's KF6 plugin takes back only the KF6 copy; then one in ${how} takes the rest (#617)`, async () => {
            const env = fakeAppDir();
            withKf5(env);
            withKf6(env);
            const ai = appImage();
            run(env, [], { APPIMAGE: ai });
            withPackage(env, 'qt-deb');
            run(env, [], { APPIMAGE: ai });
            expect(existsSync(pluginPath(env))).toBe(false);
            expect(existsSync(pluginPath5(env))).toBe(true);
            expect(existsSync(scriptPath(env))).toBe(true);
            expect(recordLines(env)).not.toContain(pluginPath(env));
            expect(recordLines(env)).toContain(pluginPath5(env));
            withPackage(env, how);
            run(env, [], { APPIMAGE: ai });
            expect(existsSync(pluginPath5(env))).toBe(false);
            expect(existsSync(scriptPath(env))).toBe(false);
            const record = readFileSync(recordPath(env), 'utf8');
            expect(record).not.toContain(PLUGIN);
            expect(record).not.toContain(QT_SCRIPT);
        });
    }

    test('(p5) a record from a KF6-only run gains the KF5 lines and keeps the KF6 ones (#617)', async () => {
        const env = fakeAppDir();
        withKf6(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        expect(recordLines(env)).toContain(pluginPath(env));
        withKf5(env);
        run(env, [], { APPIMAGE: ai });
        const lines = recordLines(env);
        expect(lines).toContain(pluginPath(env));
        expect(lines).toContain(pluginPath5(env));
        expect(lines).toContain(scriptPath(env));
        expect(existsSync(pluginPath(env))).toBe(true);
        expect(existsSync(pluginPath5(env))).toBe(true);
    });

    test('(p6) Qt 5 older than 5.15: no Plasma 5 copy, and an earlier one is taken back (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        withQt5Core(env, 14);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai, KDE_SESSION_VERSION: '5' });
        expect(existsSync(pluginPath5(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(await quiet(env)).toEqual([]);
        withQt5Core(env, 15);
        run(env, [], { APPIMAGE: ai, KDE_SESSION_VERSION: '5' });
        expect(existsSync(pluginPath5(env))).toBe(true);
        expect(existsSync(scriptPath(env))).toBe(true);
        withQt5Core(env, 14);
        run(env, [], { APPIMAGE: ai, KDE_SESSION_VERSION: '5' });
        expect(existsSync(pluginPath5(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        const record = readFileSync(recordPath(env), 'utf8');
        expect(record).not.toContain(PLUGIN);
        expect(record).not.toContain(QT_SCRIPT);
    });

    test('(p7) a system install takes back the Plasma 5 copy too (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath5(env))).toBe(true);
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath5(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
    });

    test('(p8) a --user install is left alone: no Plasma 5 copy (#617)', async () => {
        const env = fakeAppDir();
        withKf5(env);
        withPackage(env, 'userbin');
        run(env, [], { APPIMAGE: appImage(), KDE_SESSION_VERSION: '5' });
        expect(existsSync(pluginPath5(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(await quiet(env)).toEqual([]);
    });

    for (const how of ['qt-deb', 'qt-lib64', 'qt-lib'] as const) {
        test(`(s3) a package's plugin (${how}) means nothing is written on a fresh home`, async () => {
            const env = fakeAppDir();
            withKf6(env);
            withPackage(env, how);
            run(env, [], { APPIMAGE: appImage() });
            expect(existsSync(pluginPath(env))).toBe(false);
            expect(existsSync(scriptPath(env))).toBe(false);
            expect(await quiet(env)).toEqual([]);
        });

        test(`(s3) a package's plugin (${how}) after an earlier run takes ours back`, async () => {
            const env = fakeAppDir();
            withKf6(env);
            const ai = appImage();
            run(env, [], { APPIMAGE: ai });
            expect(existsSync(pluginPath(env))).toBe(true);
            withPackage(env, how);
            run(env, [], { APPIMAGE: ai });
            expect(existsSync(pluginPath(env))).toBe(false);
            expect(existsSync(scriptPath(env))).toBe(false);
            const record = readFileSync(recordPath(env), 'utf8');
            expect(record).not.toContain(PLUGIN);
            expect(record).not.toContain(QT_SCRIPT);
            expect(await notified(env)).toEqual([NOTIFY]);
        });
    }

    test('(s4) a system package takes both back, but keeps an edited script and never follows a symlink', async () => {
        const env = fakeAppDir();
        withKf6(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        withPackage(env, 'bin');
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(env))).toBe(false);
        expect(existsSync(scriptPath(env))).toBe(false);
        expect(existsSync(recordPath(env))).toBe(false);

        const edited = fakeAppDir();
        withKf6(edited);
        run(edited, [], { APPIMAGE: ai });
        writeFileSync(scriptPath(edited), '# my own edit\n');
        withPackage(edited, 'bin');
        run(edited, [], { APPIMAGE: ai });
        expect(existsSync(pluginPath(edited))).toBe(false);
        expect(readFileSync(scriptPath(edited), 'utf8')).toBe('# my own edit\n');

        const linked = fakeAppDir();
        withKf6(linked);
        run(linked, [], { APPIMAGE: ai });
        const real = path.join(tmp(), 'elsewhere');
        mkdirSync(real);
        copyFileSync(pluginPath(linked), path.join(real, PLUGIN));
        rmSync(path.join(linked.home, '.local/lib/qt6'), { recursive: true });
        symlinkSync(real, path.join(linked.home, '.local/lib/qt6'));
        withPackage(linked, 'bin');
        run(linked, [], { APPIMAGE: ai });
        expect(existsSync(path.join(real, PLUGIN))).toBe(true);
    });

    test('(s5) a --user install is left alone: nothing written, nothing announced, copies kept', async () => {
        const fresh = fakeAppDir();
        withKf6(fresh);
        withPackage(fresh, 'userbin');
        run(fresh, [], { APPIMAGE: appImage() });
        expect(existsSync(pluginPath(fresh))).toBe(false);
        expect(existsSync(scriptPath(fresh))).toBe(false);
        expect(await quiet(fresh)).toEqual([]);

        const env = fakeAppDir();
        withKf6(env);
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        withPackage(env, 'userbin');
        run(env, [], { APPIMAGE: ai });
        expect(readFileSync(pluginPath(env))).toEqual(staged(env, `lib/${PLUGIN_DIR}/${PLUGIN}`));
        expect(existsSync(scriptPath(env))).toBe(true);
        expect(await notified(env)).toEqual([NOTIFY]);
    });

    test('(s6) a plasma-workspace/env that is a file still starts the app, with no notification', async () => {
        const env = fakeAppDir();
        withKf6(env);
        mkdirSync(path.join(env.home, '.config/plasma-workspace'), { recursive: true });
        writeFileSync(path.join(env.home, '.config/plasma-workspace/env'), 'not a folder\n');
        const r = run(env, ['x'], { APPIMAGE: appImage() });
        expect(r.code).toBe(0);
        expect(r.out).toBe('cli:x');
        expect(await quiet(env)).toEqual([]);
        expect(readFileSync(path.join(env.home, '.config/plasma-workspace/env'), 'utf8')).toBe('not a folder\n');
    });

    test("(s7) a file the AppImage didn't write is never overwritten, and nothing is announced", async () => {
        const ownScript = fakeAppDir();
        withKf6(ownScript);
        mkdirSync(path.dirname(scriptPath(ownScript)), { recursive: true });
        writeFileSync(scriptPath(ownScript), '# the user\'s own\n');
        run(ownScript, [], { APPIMAGE: appImage() });
        expect(readFileSync(scriptPath(ownScript), 'utf8')).toBe("# the user's own\n");
        expect(readFileSync(recordPath(ownScript), 'utf8')).not.toContain(QT_SCRIPT);
        expect(await quiet(ownScript)).toEqual([]);

        const ownPlugin = fakeAppDir();
        withKf6(ownPlugin);
        mkdirSync(path.dirname(pluginPath(ownPlugin)), { recursive: true });
        writeFileSync(pluginPath(ownPlugin), 'their plugin\n');
        run(ownPlugin, [], { APPIMAGE: appImage() });
        expect(readFileSync(pluginPath(ownPlugin), 'utf8')).toBe('their plugin\n');
        expect(existsSync(scriptPath(ownPlugin))).toBe(false);
        expect(await quiet(ownPlugin)).toEqual([]);
    });

    test("(q) every Exec of the AppImage's Dolphin menu runs the AppImage", () => {
        const env = fakeAppDir();
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        const execs = readFileSync(kioPath(env), 'utf8')
            .split('\n')
            .filter((l) => l.startsWith('Exec='));
        expect(execs.length).toBeGreaterThan(0);
        for (const l of execs) expect(l.startsWith(`Exec="${escaped(ai)}" `)).toBe(true);
    });

    test('(q2) a menu with an Exec that cannot be pointed at the AppImage is not written', () => {
        const env = fakeAppDir();
        const menu = path.join(env.appDir, 'usr/share', KIO);
        writeFileSync(menu, readFileSync(menu, 'utf8') + '\n[Desktop Action Odd]\nName=Odd\nExec=protondrive\n');
        run(env, [], { APPIMAGE: appImage() });
        expect(existsSync(kioPath(env))).toBe(false);
    });

    test('(l) a file the AppImage did not write is never overwritten, even when it is a link', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus', 'nemo');
        mkdirSync(path.dirname(kioPath(env)), { recursive: true });
        writeFileSync(kioPath(env), '[Desktop Entry]\nType=Service\n', { mode: 0o755 });
        mkdirSync(path.dirname(extPath(env, NAUTILUS)), { recursive: true });
        writeFileSync(extPath(env, NAUTILUS), '# the user\'s own\n');
        const target = path.join(tmp(), 'real.py');
        writeFileSync(target, '# linked\n');
        mkdirSync(path.dirname(extPath(env, NEMO)), { recursive: true });
        symlinkSync(target, extPath(env, NEMO));
        run(env, [], { APPIMAGE: appImage() });
        expect(readFileSync(kioPath(env), 'utf8')).toBe('[Desktop Entry]\nType=Service\n');
        expect(readFileSync(extPath(env, NAUTILUS), 'utf8')).toBe("# the user's own\n");
        expect(readFileSync(target, 'utf8')).toBe('# linked\n');
        expect(readFileSync(recordPath(env), 'utf8')).not.toContain('kosidhar_protondrive_nautilus.py');
        // and a later run (a package-less one again) still leaves them
        run(env, [], { APPIMAGE: appImage() });
        expect(readFileSync(extPath(env, NAUTILUS), 'utf8')).toBe("# the user's own\n");
    });

    test('(m) a moved AppImage rewrites the menu and the record; a newer one replaces its extension copies', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus', 'nemo');
        run(env, [], { APPIMAGE: appImage() });
        const other = path.join(tmp(), 'new place.AppImage');
        writeFileSync(other, 'x', { mode: 0o755 });
        // a newer AppImage carries newer extension files
        const share = path.join(env.appDir, 'usr/share');
        writeFileSync(path.join(share, NAUTILUS), '# newer nautilus\n');
        writeFileSync(path.join(share, NEMO), '# newer nemo\n');
        run(env, [], { APPIMAGE: other });
        const k = readFileSync(kioPath(env), 'utf8');
        expect(k).toContain(`Exec="${other}" pin --notify %F\n`);
        expect(k).toContain(`TryExec=${other}\n`);
        expect(isExec(kioPath(env))).toBe(true);
        expect(readFileSync(extPath(env, NAUTILUS), 'utf8')).toBe('# newer nautilus\n');
        expect(readFileSync(extPath(env, NEMO), 'utf8')).toBe('# newer nemo\n');
        expect(readFileSync(recordPath(env), 'utf8').split('\n')[0]).toBe(other);
    });

    test('(m2) a menu that lost its executable bit gets it back', () => {
        const env = fakeAppDir();
        const ai = appImage();
        run(env, [], { APPIMAGE: ai });
        chmodSync(kioPath(env), 0o644);
        run(env, [], { APPIMAGE: ai });
        expect(isExec(kioPath(env))).toBe(true);
    });

    test('(n) a path with a percent sign writes none of the file manager files', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus');
        const d = path.join(tmp(), '100%');
        mkdirSync(d);
        const ai = path.join(d, 'a.AppImage');
        writeFileSync(ai, 'x', { mode: 0o755 });
        run(env, [], { APPIMAGE: ai });
        expect(existsSync(kioPath(env))).toBe(false);
        expect(existsSync(recordPath(env))).toBe(false);
    });

    test('(o) an unwritable data folder still launches the app with the file managers enabled', () => {
        const env = fakeAppDir();
        withBindings(env, 'nautilus', 'nemo');
        const r = run(env, ['x'], { APPIMAGE: appImage(), XDG_DATA_HOME: readOnlyDir() });
        expect(r.code).toBe(0);
        expect(r.out).toBe('cli:x');
    });

    test('(p) --share and --tab reach the app; the other arguments still reach the command line tool', () => {
        const env = fakeAppDir();
        expect(run(env, ['--share', '/a b/c']).out).toBe('gui:--share /a b/c');
        expect(run(env, ['--tab', 'home']).out).toBe('gui:--tab home');
        expect(run(env, ['pin', '--notify', '/x']).out).toBe('cli:pin --notify /x');
        expect(run(env, ['sync']).out).toBe('cli:sync');
        expect(run(env, ['--screenshot', 'x']).out).toBe('gui:--screenshot x');
    });

    test('package.sh copies AppRun from its own file', () => {
        const sh = readFileSync(path.join(ROOT, 'packaging/linux/package.sh'), 'utf8');
        expect(sh).toContain('appimage/AppRun');
        expect(sh).not.toMatch(/cat > "\$APPDIR\/AppRun"/);
        expect(sh).not.toContain('SELF="$(readlink -f "$0")"');
    });
});
