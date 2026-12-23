import path from 'node:path';
import { createInterface } from 'node:readline/promises';

import { defaultControlSocketPath } from '../daemon/controlServer';
import { driveRelPath } from '../daemon/fileManagerRoutes';
import type { FileVersion } from '../daemon/versions';
import { forTerminal } from '../sdk/node';
import { versionTime } from '../sync/conflictResolver';
import { formatBytes } from '../sync/syncEngine';
import { DAEMON_NOT_RUNNING_MESSAGE, toMyFilesRelPath } from './availabilityCommands';
import { controlSocketDirProblem } from './daemonProbe';

export const VERSIONS_USAGE = `Usage:
  protondrive versions list <file>          List a file's versions, newest first
  protondrive versions restore <file> <id>  Make one the current version; the one it replaces stays in the list
  protondrive versions copy <file> <id>     Save one as a new file next to it

restore asks first; --yes answers for you.`;

type Confirm = (question: string) => Promise<boolean>;

class Refused extends Error {}
class NotRunning extends Error {}

/** Runs `protondrive versions ...` against the daemon's control socket and returns the exit code. */
export async function runVersionsCommand(args: string[], opts: { socketPath?: string; cwd?: string; confirm?: Confirm } = {}): Promise<number> {
    const yes = args.includes('--yes') || args.includes('-y');
    const [action, file, id, ...rest] = args.filter((arg) => arg !== '--yes' && arg !== '-y');
    const onOne = action === 'restore' || action === 'copy';
    if (!(onOne || action === 'list') || !file || rest.length > 0 || onOne !== Boolean(id)) {
        console.error(VERSIONS_USAGE);
        return 1;
    }
    const socketPath = opts.socketPath ?? defaultControlSocketPath();
    const unsafe = controlSocketDirProblem(socketPath);
    if (unsafe !== null) {
        console.error(unsafe);
        return 1;
    }
    try {
        const fullPath = await fullPathOf(file, opts.cwd ?? process.cwd(), socketPath);
        const { versions } = await ask<{ versions: FileVersion[] }>(socketPath, `/versions?path=${encodeURIComponent(fullPath)}`);
        if (action === 'list') {
            printVersions(versions);
            return 0;
        }
        const version = pick(versions, id!);
        const name = forTerminal(path.basename(fullPath));
        const which = `version of ${versionTime(new Date(version.savedAt))} (${formatBytes(version.size)})`;
        if (action === 'copy') {
            const made = await ask<{ path: string }>(socketPath, '/versions/copy', { path: fullPath, id: version.id });
            console.log(`Saved the ${which} as ${forTerminal(made.path)}`);
            return 0;
        }
        const confirm = opts.confirm ?? askInTerminal;
        if (!yes && !(await confirm(`Restore ${name} to the ${which}? The current version stays in the list. [y/N] `))) {
            console.error('Nothing was changed.');
            return 1;
        }
        await ask(socketPath, '/versions/restore', { path: fullPath, id: version.id });
        console.log(`Restored ${name} to the ${which}.`);
        return 0;
    } catch (error) {
        if (error instanceof NotRunning) {
            console.error(DAEMON_NOT_RUNNING_MESSAGE);
            return 2;
        }
        console.error(forTerminal(error instanceof Error ? error.message : String(error)));
        return 1;
    }
}

async function ask<T>(socketPath: string, route: string, body?: unknown): Promise<T> {
    // No time limit (Bun's is 5 minutes): a copy is answered once it has downloaded
    const init: RequestInit & { unix: string; timeout: false } = { unix: socketPath, timeout: false };
    if (body !== undefined) {
        Object.assign(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }
    const res = await fetch(`http://localhost${route}`, init).catch(() => {
        throw new NotRunning();
    });
    const reply = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok || reply === null) throw new Refused(reply?.error ?? `The daemon refused the request (HTTP ${res.status})`);
    return reply;
}

// The file named, as a full path: one from here when that is in the drive or a backed-up folder, else one inside My files,
// as the other commands take it
async function fullPathOf(file: string, cwd: string, socketPath: string): Promise<string> {
    const { syncDir, backups = [] } = await ask<{ syncDir: string; backups?: string[] }>(socketPath, '/fm/root');
    const here = path.resolve(cwd, file);
    if ([syncDir, ...backups].some((root) => driveRelPath(root, here) !== null)) return here;
    return path.join(syncDir, toMyFilesRelPath(file, syncDir, cwd));
}

// What names a version here: the last part of its uid, which no other version of the file has
const shortId = (version: FileVersion) => version.id.slice(version.id.lastIndexOf('~') + 1);

function pick(versions: FileVersion[], id: string): FileVersion {
    const exact = versions.filter((version) => shortId(version) === id);
    const found = exact.length > 0 ? exact : versions.filter((version) => shortId(version).startsWith(id));
    if (found.length === 0) throw new Refused(`No version ${id}: protondrive versions list <file> shows them`);
    if (found.length > 1) throw new Refused(`${id} could be more than one version: type more of it`);
    return found[0]!;
}

function printVersions(versions: FileVersion[]): void {
    const ids = versions.map(shortId);
    // As short as still tells them apart
    let length = 8;
    while (length < 200 && new Set(ids.map((id) => id.slice(0, length))).size < ids.length) length += 1;
    const sizes = versions.map((version) => formatBytes(version.size));
    const widest = Math.max(...sizes.map((size) => size.length));
    for (const [i, version] of versions.entries()) {
        const by = version.by === null ? '' : `  ${forTerminal(version.by)}${version.byVerified ? '' : ' (not verified)'}`;
        const when = versionTime(new Date(version.savedAt)).padStart(17);
        console.log(`${ids[i]!.slice(0, length)}  ${when}  ${sizes[i]!.padStart(widest)}${by}${version.current ? '  current' : ''}`);
    }
}

async function askInTerminal(question: string): Promise<boolean> {
    if (!process.stdin.isTTY) {
        console.error('Add --yes to restore without being asked.');
        return false;
    }
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return /^y(es)?$/i.test((await terminal.question(question)).trim());
    } finally {
        terminal.close();
    }
}
