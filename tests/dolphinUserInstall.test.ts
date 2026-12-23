import { afterAll, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dir, '..');
const LOGIN_SCRIPT = path.join(ROOT, 'linux', 'dolphin', 'protondrive-qt-plugins.sh');
const INSTALL_SH = path.join(ROOT, 'packaging', 'linux', 'install.sh');
const PLUGIN_REL = 'kf6/overlayicon/protondrive_overlay.so';
const MARKER = '# X-Kosidhar-ProtonDrive=true';
const KF5_REL = 'kf5/overlayicon/protondrive_overlay.so';

function put(file: string, body = 'x', mode = 0o644): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body, { mode });
    chmodSync(file, mode);
}

describe('the login script appends once (#593)', () => {
    const home = '/h/John Smith$';
    const P = `${home}/.local/lib/qt6/plugins`;
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), 'pd-dolphin-root-'));
    afterAll(() => rmSync(emptyRoot, { recursive: true, force: true }));

    function source(shell: string, before: string | undefined, times = 1, root = emptyRoot): string {
        const env: Record<string, string> = { HOME: home, PATH: '/usr/bin:/bin', PROTONDRIVE_HOST_ROOT: root };
        if (before !== undefined) env.QT_PLUGIN_PATH = before;
        const dots = Array.from({ length: times }, () => '. "$1"').join('; ');
        const r = Bun.spawnSync([shell, '-c', `${dots}; printf %s "\${QT_PLUGIN_PATH-unset}"`, 'sh', LOGIN_SCRIPT], {
            env,
        });
        expect(r.exitCode).toBe(0);
        return r.stdout.toString();
    }

    test('starts with the marker line', () => {
        expect(readFileSync(LOGIN_SCRIPT, 'utf8').split('\n')[0]).toBe(MARKER);
    });

    for (const shell of ['/bin/sh', 'bash']) {
        test(`appends the folder only when it is missing (${shell})`, () => {
            expect(source(shell, undefined)).toBe(P);
            expect(source(shell, '')).toBe(P);
            expect(source(shell, '/a')).toBe(`/a:${P}`);
            expect(source(shell, `/a:${P}:/b`)).toBe(`/a:${P}:/b`);
            expect(source(shell, P)).toBe(P);
            expect(source(shell, '/a', 2)).toBe(`/a:${P}`);
        });
    }

    test('exports the variable', () => {
        const r = Bun.spawnSync(['/bin/sh', '-c', '. "$1"; /usr/bin/env', 'sh', LOGIN_SCRIPT], {
            env: { HOME: home, PATH: '/usr/bin:/bin', PROTONDRIVE_HOST_ROOT: emptyRoot },
        });
        expect(r.stdout.toString()).toContain(`QT_PLUGIN_PATH=${P}\n`);
    });

    for (const shell of ['/bin/sh', 'bash']) {
        for (const d of ['usr/lib/x86_64-linux-gnu/qt6/plugins', 'usr/lib64/qt6/plugins', 'usr/lib/qt6/plugins']) {
            test(`leaves QT_PLUGIN_PATH alone when a package has the plugin in ${d} (${shell})`, () => {
                const root = mkdtempSync(path.join(os.tmpdir(), 'pd-dolphin-root-'));
                try {
                    put(path.join(root, d, PLUGIN_REL));
                    expect(source(shell, undefined, 1, root)).toBe('unset');
                    expect(source(shell, '/a', 1, root)).toBe('/a');
                    const r = Bun.spawnSync(
                        [shell, '-c', '. "$1"; printf %s "${_pd_qt-unset}"', 'sh', LOGIN_SCRIPT],
                        { env: { HOME: home, PATH: '/usr/bin:/bin', PROTONDRIVE_HOST_ROOT: root } },
                    );
                    expect(r.stdout.toString()).toBe('unset');
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            });
        }

        test(`leaves no helper variable behind without a package's plugin (${shell})`, () => {
            const r = Bun.spawnSync([shell, '-c', '. "$1"; printf %s "${_pd_qt-unset}"', 'sh', LOGIN_SCRIPT], {
                env: { HOME: home, PATH: '/usr/bin:/bin', PROTONDRIVE_HOST_ROOT: emptyRoot },
            });
            expect(r.stdout.toString()).toBe('unset');
        });
    }
});

describe('the login script and the Plasma 5 folder (#617)', () => {
    function withHome<T>(fn: (home: string, root: string) => T): T {
        const tmp = mkdtempSync(path.join(os.tmpdir(), 'pd-dolphin-login5-'));
        try {
            const home = path.join(tmp, 'John Smith$');
            const root = path.join(tmp, 'root');
            mkdirSync(root, { recursive: true });
            put(path.join(home, '.local/lib/qt5/plugins', KF5_REL));
            return fn(home, root);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    }
    function source(shell: string, home: string, root: string, before?: string, times = 1, show = 'QT_PLUGIN_PATH'): string {
        const env: Record<string, string> = { HOME: home, PATH: '/usr/bin:/bin', PROTONDRIVE_HOST_ROOT: root };
        if (before !== undefined) env.QT_PLUGIN_PATH = before;
        const dots = Array.from({ length: times }, () => '. "$1"').join('; ');
        const r = Bun.spawnSync([shell, '-c', `${dots}; printf %s "\${${show}-unset}"`, 'sh', LOGIN_SCRIPT], { env });
        expect(r.exitCode).toBe(0);
        return r.stdout.toString();
    }

    for (const shell of ['/bin/sh', 'bash']) {
        test(`with the Plasma 5 copy there, its folder comes after Plasma 6's, once (${shell})`, () => {
            withHome((home, root) => {
                const P6 = `${home}/.local/lib/qt6/plugins`;
                const P5 = `${home}/.local/lib/qt5/plugins`;
                expect(source(shell, home, root)).toBe(`${P6}:${P5}`);
                expect(source(shell, home, root, '')).toBe(`${P6}:${P5}`);
                expect(source(shell, home, root, '/a')).toBe(`/a:${P6}:${P5}`);
                expect(source(shell, home, root, P5)).toBe(`${P5}:${P6}`);
                expect(source(shell, home, root, `/a:${P6}`)).toBe(`/a:${P6}:${P5}`);
                expect(source(shell, home, root, '/a', 2)).toBe(`/a:${P6}:${P5}`);
                expect(source(shell, home, root, undefined, 1, '_pd_v')).toBe('unset');
                expect(source(shell, home, root, undefined, 1, '_pd_qt')).toBe('unset');
            });
        });

        for (const d of ['usr/lib/x86_64-linux-gnu/qt5/plugins', 'usr/lib64/qt5/plugins', 'usr/lib/qt5/plugins']) {
            test(`a package's Plasma 5 plugin in ${d} leaves the Plasma 5 folder out (${shell})`, () => {
                withHome((home, root) => {
                    put(path.join(root, d, KF5_REL));
                    expect(source(shell, home, root)).toBe(`${home}/.local/lib/qt6/plugins`);
                });
            });
        }
    }
});

describe('install.sh --user and Dolphin\'s status icons (#593)', () => {
    const scripts: string[] = [];
    function tmpdir(): string {
        const t = mkdtempSync(path.join(os.tmpdir(), 'pd-dolphin-user-'));
        scripts.push(t);
        return t;
    }

    // kf5: the host library folder that has KF5's KIOWidgets (and a qt5/plugins folder), or '' for none (#617)
    function build(withQt: boolean, kf5 = '') {
        const tmp = tmpdir();
        const tar = path.join(tmp, 'tarball');
        const home = path.join(tmp, 'John Smith$');
        const host = path.join(tmp, 'host');
        const stubs = path.join(tmp, 'stubs');
        mkdirSync(home, { recursive: true });
        mkdirSync(host, { recursive: true });
        put(path.join(tar, 'install.sh'), readFileSync(INSTALL_SH, 'utf8'), 0o755);
        for (const b of ['protondrive', 'protondrive-gui', 'protondrive-vfs']) {
            put(path.join(tar, 'bin', b), '#!/bin/sh\nexit 0\n', 0o755);
        }
        put(path.join(tar, 'share/icons/hicolor/64x64/apps/protondrive.png'));
        put(path.join(tar, 'share/applications/io.github.kosidhar.ProtonDrive.desktop'));
        put(path.join(tar, 'share/protondrive/protondrive-qt-plugins.sh'), readFileSync(LOGIN_SCRIPT, 'utf8'));
        const pluginBytes = 'plugin-bytes-\x00\x01\x02';
        put(path.join(tar, 'lib/qt6/plugins', PLUGIN_REL), pluginBytes);
        const kf5Bytes = 'kf5-plugin-bytes-\x00\x03';
        put(path.join(tar, 'lib/qt5/plugins', KF5_REL), kf5Bytes);
        if (withQt) mkdirSync(path.join(host, 'usr/lib/qt6/plugins'), { recursive: true });
        if (kf5) {
            put(path.join(host, kf5, 'libKF5KIOWidgets.so.5'));
            mkdirSync(path.join(host, kf5, 'qt5/plugins'), { recursive: true });
        }
        for (const s of ['systemctl', 'update-desktop-database', 'update-mime-database', 'gtk-update-icon-cache', 'notify-send']) {
            put(path.join(stubs, s), '#!/bin/sh\nexit 0\n', 0o755);
        }
        for (const s of ['qtpaths6', 'qtpaths-qt6']) put(path.join(stubs, s), '#!/bin/sh\nexit 1\n', 0o755);
        const run = (args: string[] = ['--user'], extraEnv: Record<string, string> = {}) => {
            const r = Bun.spawnSync(['/bin/bash', path.join(tar, 'install.sh'), ...args], {
                cwd: tmp,
                env: {
                    HOME: home,
                    XDG_DATA_HOME: path.join(tmp, 'data'),
                    PROTON_DRIVE_CACHE_DIR: path.join(tmp, 'cache'),
                    PROTONDRIVE_HOST_ROOT: host,
                    PATH: `${stubs}:/usr/bin:/bin`,
                    ...extraEnv,
                },
            });
            return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
        };
        return { tmp, home, host, pluginBytes, kf5Bytes, run };
    }

    const userPlugin = (home: string) => path.join(home, '.local/lib/qt6/plugins', PLUGIN_REL);
    const userScript = (home: string) => path.join(home, '.config/plasma-workspace/env/protondrive-qt-plugins.sh');
    const cleanup = () => {
        while (scripts.length) rmSync(scripts.pop()!, { recursive: true, force: true });
    };

    test('installs the plugin and the login script', () => {
        try {
            const f = build(true);
            const r = f.run();
            expect(r.err).toBe('');
            expect(r.code).toBe(0);
            expect(readFileSync(userPlugin(f.home), 'latin1')).toBe(f.pluginBytes);
            expect(readFileSync(userScript(f.home))).toEqual(readFileSync(LOGIN_SCRIPT));
            expect(r.out).toContain(`    Dolphin's status icons: ${userPlugin(f.home)}\n`);
            expect(r.out).toContain("    Dolphin shows them after you log out and back in.\n");
            const again = f.run();
            expect(again.code).toBe(0);
            expect(again.out).toContain(`    Dolphin's status icons: ${userPlugin(f.home)}\n`);
            expect(again.out).not.toContain('log out and back in');
        } finally {
            cleanup();
        }
    });

    test('puts the login script under XDG_CONFIG_HOME when it is set', () => {
        try {
            const f = build(true);
            const xdg = path.join(f.tmp, 'xdg config');
            const r = f.run(['--user'], { XDG_CONFIG_HOME: xdg });
            expect(r.code).toBe(0);
            expect(readFileSync(path.join(xdg, 'plasma-workspace/env/protondrive-qt-plugins.sh'))).toEqual(
                readFileSync(LOGIN_SCRIPT),
            );
            expect(existsSync(userScript(f.home))).toBe(false);
        } finally {
            cleanup();
        }
    });

    test('without Qt 6 it skips', () => {
        try {
            const f = build(false);
            const r = f.run();
            expect(r.code).toBe(0);
            expect(r.out).toContain("    Qt 6 isn't installed, so Dolphin's status icons were skipped\n");
            expect(r.out).toContain('    Run this again after installing Dolphin to add them.\n');
            expect(existsSync(userPlugin(f.home))).toBe(false);
            expect(existsSync(userScript(f.home))).toBe(false);
        } finally {
            cleanup();
        }
    });

    // A test for each folder: every one installs three times, which on a busy computer takes seconds (#754)
    for (const d of ['usr/lib/x86_64-linux-gnu/qt6/plugins', 'usr/lib64/qt6/plugins', 'usr/lib/qt6/plugins']) {
        test(`a package's plugin in ${d} blocks the copy and takes ours back`, () => {
            try {
                const f = build(true);
                expect(f.run().code).toBe(0);
                expect(existsSync(userPlugin(f.home))).toBe(true);
                const pkgPlugin = path.join(f.host, d, PLUGIN_REL);
                put(pkgPlugin);
                const r = f.run();
                expect(r.code).toBe(0);
                expect(existsSync(userPlugin(f.home))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
                expect(r.out).toContain(`    Dolphin's status icons: already installed in ${path.join(f.host, d)}/kf6/overlayicon\n`);

                // A user's own script at that path stays
                put(userScript(f.home), 'my own\n');
                expect(f.run().code).toBe(0);
                expect(readFileSync(userScript(f.home), 'utf8')).toBe('my own\n');
            } finally {
                cleanup();
            }
        });
    }

    test('with Qt older than 6.8 it skips, and takes back an earlier copy (#615)', () => {
        // Qt tags its symbols with the minor version that added them: the plugin needs the Qt_6.8 tag
        const qtCore = (host: string, minor: number) =>
            put(
                path.join(host, 'usr/lib/libQt6Core.so.6'),
                '\x7fELF\0' + Array.from({ length: minor + 1 }, (_, i) => `Qt_6.${i}\0`).join(''),
            );
        const skipped = "    This Qt is older than 6.8, so Dolphin's status icons were skipped\n";
        try {
            const f = build(true);
            qtCore(f.host, 7);
            const r = f.run();
            expect(r.code).toBe(0);
            expect(r.out).toContain(skipped);
            expect(existsSync(userPlugin(f.home))).toBe(false);
            expect(existsSync(userScript(f.home))).toBe(false);

            for (const minor of [8, 10]) {
                qtCore(f.host, minor);
                const ok = f.run();
                expect(ok.code).toBe(0);
                expect(ok.out).not.toContain(skipped);
                expect(existsSync(userPlugin(f.home))).toBe(true);
                expect(existsSync(userScript(f.home))).toBe(true);
            }

            qtCore(f.host, 7);
            expect(f.run().out).toContain(skipped);
            expect(existsSync(userPlugin(f.home))).toBe(false);
            expect(existsSync(userScript(f.home))).toBe(false);

            // A user's own script at that path stays
            put(userScript(f.home), 'my own\n');
            expect(f.run().code).toBe(0);
            expect(readFileSync(userScript(f.home), 'utf8')).toBe('my own\n');
        } finally {
            cleanup();
        }
    });

    test("a login script that can't be written doesn't stop the install", () => {
        try {
            const f = build(true);
            put(path.join(f.home, '.config/plasma-workspace/env'), 'not a folder\n');
            const r = f.run();
            expect(r.code).toBe(0);
            expect(r.out).toContain(`    Couldn't write ${userScript(f.home)}, so Dolphin won't show the status icons\n`);
            expect(r.out).not.toContain('log out and back in');
            expect(existsSync(path.join(f.home, '.config/systemd/user/protondrive.service'))).toBe(true);
        } finally {
            cleanup();
        }
    });

    describe('the Plasma 5 plugin (#617)', () => {
        const userPlugin5 = (home: string) => path.join(home, '.local/lib/qt5/plugins', KF5_REL);
        const line5 = (p: string) => `    Dolphin's status icons (Plasma 5): ${p}\n`;
        const skipped5 = "    This Qt 5 is older than 5.15, so Dolphin's status icons (Plasma 5) were skipped\n";
        // Qt tags its symbols with the minor version that added them: the plugin needs Qt_5.15
        const qt5Core = (host: string, libdir: string, minor: number) =>
            put(
                path.join(host, libdir, 'libQt5Core.so.5'),
                '\x7fELF\0' + Array.from({ length: minor + 1 }, (_, i) => `Qt_5.${i}\0`).join(''),
            );
        const DEB = 'usr/lib/x86_64-linux-gnu';

        test('installs the KF5 copy and the login script', () => {
            try {
                const f = build(false, DEB);
                const r = f.run();
                expect(r.err).toBe('');
                expect(r.code).toBe(0);
                expect(readFileSync(userPlugin5(f.home), 'latin1')).toBe(f.kf5Bytes);
                expect(readFileSync(userScript(f.home))).toEqual(readFileSync(LOGIN_SCRIPT));
                expect(r.out).toContain(line5(userPlugin5(f.home)));
                expect(r.out.split('Dolphin shows them after you log out and back in.').length - 1).toBe(1);
                // A Plasma 5 system without Qt 6 isn't told to add Qt 6
                expect(r.out).not.toContain("Qt 6 isn't installed");
                const again = f.run();
                expect(again.code).toBe(0);
                expect(again.out).toContain(line5(userPlugin5(f.home)));
                expect(again.out).not.toContain('log out and back in');
            } finally {
                cleanup();
            }
        });

        test('without KF5\'s KIO nothing about Plasma 5', () => {
            try {
                const f = build(true);
                const r = f.run();
                expect(r.code).toBe(0);
                expect(r.out).not.toContain('Plasma 5');
                expect(existsSync(userPlugin5(f.home))).toBe(false);
                expect(existsSync(path.join(f.home, '.local/lib/qt5'))).toBe(false);
            } finally {
                cleanup();
            }
        });

        for (const d of ['usr/lib/x86_64-linux-gnu/qt5/plugins', 'usr/lib64/qt5/plugins', 'usr/lib/qt5/plugins']) {
            test(`a package's KF5 plugin in ${d} takes ours back`, () => {
                try {
                    const f = build(false, DEB);
                    expect(f.run().code).toBe(0);
                    expect(existsSync(userPlugin5(f.home))).toBe(true);
                    put(path.join(f.host, d, KF5_REL));
                    const r = f.run();
                    expect(r.code).toBe(0);
                    expect(existsSync(userPlugin5(f.home))).toBe(false);
                    expect(existsSync(userScript(f.home))).toBe(false);
                    expect(r.out).toContain(
                        `    Dolphin's status icons (Plasma 5): already installed in ${path.join(f.host, d)}/kf5/overlayicon\n`,
                    );
                } finally {
                    cleanup();
                }
            });
        }

        test('the login script stays while one copy is left', () => {
            try {
                const f = build(true, DEB);
                expect(f.run().code).toBe(0);
                expect(existsSync(userPlugin(f.home))).toBe(true);
                expect(existsSync(userPlugin5(f.home))).toBe(true);
                // A package brings the Plasma 6 plugin: only that copy goes
                put(path.join(f.host, 'usr/lib/qt6/plugins', PLUGIN_REL));
                expect(f.run().code).toBe(0);
                expect(existsSync(userPlugin(f.home))).toBe(false);
                expect(existsSync(userPlugin5(f.home))).toBe(true);
                expect(existsSync(userScript(f.home))).toBe(true);
                // and then the Plasma 5 one: nothing of ours is left
                put(path.join(f.host, DEB, 'qt5/plugins', KF5_REL));
                expect(f.run().code).toBe(0);
                expect(existsSync(userPlugin5(f.home))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
                // A user's own script at that path stays
                put(userScript(f.home), 'my own\n');
                expect(f.run().code).toBe(0);
                expect(readFileSync(userScript(f.home), 'utf8')).toBe('my own\n');
            } finally {
                cleanup();
            }
        });

        test('Qt 5 older than 5.15 is skipped, and an earlier copy is taken back', () => {
            try {
                const f = build(false, DEB);
                qt5Core(f.host, DEB, 14);
                const r = f.run();
                expect(r.code).toBe(0);
                expect(r.out).toContain(skipped5);
                expect(existsSync(userPlugin5(f.home))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
                qt5Core(f.host, DEB, 15);
                const ok = f.run();
                expect(ok.out).not.toContain(skipped5);
                expect(existsSync(userPlugin5(f.home))).toBe(true);
                expect(existsSync(userScript(f.home))).toBe(true);
                qt5Core(f.host, DEB, 14);
                expect(f.run().out).toContain(skipped5);
                expect(existsSync(userPlugin5(f.home))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
            } finally {
                cleanup();
            }
        });

        test('KF5 in lib64', () => {
            try {
                const f = build(false, 'usr/lib64');
                expect(f.run().out).toContain(line5(userPlugin5(f.home)));
                expect(existsSync(userPlugin5(f.home))).toBe(true);
                qt5Core(f.host, 'usr/lib64', 14);
                expect(f.run().out).toContain(skipped5);
                expect(existsSync(userPlugin5(f.home))).toBe(false);
            } finally {
                cleanup();
            }
        });

        test('--uninstall removes the KF5 copy, its empty folders and the login script', () => {
            try {
                const f = build(true, DEB);
                expect(f.run().code).toBe(0);
                expect(existsSync(userPlugin5(f.home))).toBe(true);
                const r = f.run(['--user', '--uninstall']);
                expect(r.code).toBe(0);
                expect(existsSync(path.join(f.home, '.local/lib/qt5'))).toBe(false);
                expect(existsSync(path.join(f.home, '.local/lib/qt6'))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
            } finally {
                cleanup();
            }
        });
    });

    describe('--uninstall', () => {
        test('removes both files, only ours, and the empty folders', () => {
            try {
                const f = build(true);
                expect(f.run().code).toBe(0);
                const r = f.run(['--user', '--uninstall']);
                expect(r.code).toBe(0);
                expect(r.out).toContain('==> Uninstalled Proton Drive.');
                expect(existsSync(userPlugin(f.home))).toBe(false);
                expect(existsSync(userScript(f.home))).toBe(false);
                expect(existsSync(path.join(f.home, '.local/lib/qt6'))).toBe(false);

                // A script without the marker survives
                put(userScript(f.home), 'my own\n');
                const r2 = f.run(['--user', '--uninstall']);
                expect(r2.code).toBe(0);
                expect(readFileSync(userScript(f.home), 'utf8')).toBe('my own\n');
            } finally {
                cleanup();
            }
        });

        test('on a home with none of it, still exits 0 and reaches the end', () => {
            try {
                const f = build(true);
                const r = f.run(['--user', '--uninstall']);
                expect(r.code).toBe(0);
                expect(r.out).toContain('==> Uninstalled Proton Drive.');
            } finally {
                cleanup();
            }
        });
    });
});

describe('package.sh stages the login script (#593)', () => {
    test('install line', () => {
        const pkg = readFileSync(path.join(ROOT, 'packaging', 'linux', 'package.sh'), 'utf8');
        expect(pkg).toContain(
            'install -Dm644 "$ROOT/linux/dolphin/protondrive-qt-plugins.sh" "$STAGE/usr/share/protondrive/protondrive-qt-plugins.sh"',
        );
    });
});
