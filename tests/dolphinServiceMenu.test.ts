import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// The Dolphin service menu (#553): a KDE .desktop file, parsed here the way KDE reads it (groups of Key=Value lines)
const FILE = path.join(import.meta.dir, '..', 'linux', 'dolphin', 'protondrive.desktop');

type Groups = Record<string, Record<string, string>>;

function parse(text: string): { groups: Groups; order: string[] } {
    const groups: Groups = {};
    const order: string[] = [];
    let current: Record<string, string> | null = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line === '' || line.startsWith('#')) continue;
        const header = /^\[(.+)\]$/.exec(line);
        if (header) {
            expect(groups[header[1]]).toBeUndefined(); // no group twice
            current = groups[header[1]] = {};
            order.push(header[1]);
            continue;
        }
        const pair = /^([A-Za-z0-9-]+(?:\[[^\]]+\])?)=(.*)$/.exec(line);
        expect(pair).not.toBeNull(); // every other line is Key=Value
        expect(current).not.toBeNull(); // and sits in a group
        expect(current![pair![1]]).toBeUndefined(); // no key twice
        current![pair![1]] = pair![2];
    }
    return { groups, order };
}

const { groups, order } = parse(readFileSync(FILE, 'utf8'));
const entry = groups['Desktop Entry'];
const actionIds = (entry.Actions ?? '').split(';').filter(Boolean);

function action(name: string): Record<string, string> {
    const found = actionIds.map((id) => groups[`Desktop Action ${id}`]).find((a) => a?.Name === name);
    expect(found).toBeDefined();
    return found!;
}

describe('the Dolphin service menu', () => {
    test('is a service menu for files and folders, in one Proton Drive submenu, valid for KDE 5 and 6', () => {
        expect(order[0]).toBe('Desktop Entry');
        expect(entry.Type).toBe('Service');
        expect(entry['X-KDE-ServiceTypes']).toBe('KonqPopupMenu/Plugin'); // KDE 5 wants it, KDE 6 ignores it
        expect(entry.MimeType).toBe('inode/directory;all/allfiles;');
        expect(entry['X-KDE-Submenu']).toBe('Proton Drive');
        expect(entry['X-KDE-Priority']).toBe('TopLevel');
        expect(entry.Actions?.endsWith(';')).toBe(true);
    });

    test('lists every action once, each has its own group, and every group is listed', () => {
        expect(new Set(actionIds).size).toBe(actionIds.length);
        expect(order.slice(1).sort()).toEqual(actionIds.map((id) => `Desktop Action ${id}`).sort());
        for (const id of actionIds) {
            const group = groups[`Desktop Action ${id}`];
            expect(group.Name).toBeTruthy();
            expect(group.Exec).toBeTruthy();
            expect(group.Icon).toBe('io.github.kosidhar.ProtonDrive');
        }
    });

    test('offers the per-item actions and the old two, in the words of the GNOME Files menu', () => {
        const names = actionIds.map((id) => groups[`Desktop Action ${id}`].Name);
        expect(names).toEqual([
            'Always keep on this device',
            'Free up space',
            'Hide from this computer',
            'Share…',
            'Version history…',
            'Sync Now',
            'Status & Settings…',
        ]);
    });

    test('keep, free and hide run the CLI with --notify on every selected path (%F)', () => {
        expect(action('Always keep on this device').Exec).toBe('protondrive pin --notify %F');
        expect(action('Free up space').Exec).toBe('protondrive free --notify %F');
        expect(action('Hide from this computer').Exec).toBe('protondrive hide --notify %F');
    });

    test('Share opens the app on the one item (%f)', () => {
        expect(action('Share…').Exec).toBe('protondrive-gui --share %f');
    });

    test('Version history opens the app on the one file (%f)', () => {
        expect(action('Version history…').Exec).toBe('protondrive-gui --versions %f');
    });

    test('Sync Now and Status & Settings are as they were', () => {
        expect(action('Sync Now').Exec).toBe('protondrive sync');
        expect(action('Status & Settings…').Exec).toBe('protondrive-gui --tab home');
    });

    test('each Exec uses at most one field code, %F or %f, and no quotes', () => {
        for (const id of actionIds) {
            const exec = groups[`Desktop Action ${id}`].Exec;
            const codes = exec.match(/%./g) ?? [];
            expect(codes.length).toBeLessThanOrEqual(1);
            for (const code of codes) expect(['%F', '%f']).toContain(code);
            expect(exec).not.toMatch(/["']/);
        }
    });
});

describe('the Dolphin and Nemo files are installed (#553)', () => {
    const root = path.join(import.meta.dir, '..');
    const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');

    test('package.sh stages both, in the folders KDE and nemo-python read', () => {
        const sh = read('packaging/linux/package.sh');
        expect(sh).toContain('"$ROOT/linux/dolphin/protondrive.desktop"');
        expect(sh).toContain('"$STAGE/usr/share/kio/servicemenus/protondrive.desktop"');
        expect(sh).toContain('"$ROOT/linux/nemo/proton_drive_nemo.py"');
        expect(sh).toContain('"$STAGE/usr/share/nemo-python/extensions/proton_drive_nemo.py"');
    });

    test('install.sh installs both from the source tree and removes both, the service menu executable for --user', () => {
        const sh = read('packaging/linux/install.sh');
        expect(sh).toContain('"$SRC_Root/linux/nemo/proton_drive_nemo.py" "$PREFIX/share/nemo-python/extensions/proton_drive_nemo.py"');
        expect(sh).toContain('install -Dm755 "$SRC_Root/linux/dolphin/protondrive.desktop" "$PREFIX/share/kio/servicemenus/protondrive.desktop"');
        expect(sh).toContain('install -Dm755 "$SRC_Root/share/kio/servicemenus/protondrive.desktop"');
        expect(sh).toContain('"$PREFIX/share/nemo-python/extensions/proton_drive_nemo.py"');
        expect(sh).toContain('"$PREFIX/share/kio/servicemenus/protondrive.desktop"');
    });
});
