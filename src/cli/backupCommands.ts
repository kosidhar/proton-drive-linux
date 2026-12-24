import path from 'node:path';

import type { BackupStatus } from '../daemon/backupFolders';
import { defaultControlSocketPath } from '../daemon/controlServer';
import { forTerminal } from '../sdk/node';
import { DAEMON_NOT_RUNNING_MESSAGE } from './availabilityCommands';
import { controlSocketDirProblem } from './daemonProbe';

export const BACKUP_USAGE = `Usage:
  protondrive backup add <folder>     Back a folder up under this computer in Proton Drive, synced both ways
  protondrive backup remove <folder>  Stop: the folder and its copy in Proton Drive both stay
  protondrive backup list             Show the folders backed up and how each is doing`;

type Reply = { folders?: BackupStatus[]; folder?: BackupStatus; error?: string };

const STATES: Record<string, string> = {
    idle: 'Up to date',
    syncing: 'Syncing',
    paused: 'Paused',
    error: 'Needs attention',
    unauthenticated: 'Signed out',
};

/** Runs `protondrive backup ...` against the daemon's control socket and returns the exit code. */
export async function runBackupCommand(args: string[], opts: { socketPath?: string; cwd?: string } = {}): Promise<number> {
    const [action = 'list', folder, ...rest] = args;
    const named = action === 'add' || action === 'remove';
    if (!(named || action === 'list') || rest.length > 0 || named !== Boolean(folder)) {
        console.error(BACKUP_USAGE);
        return 1;
    }
    const socketPath = opts.socketPath ?? defaultControlSocketPath();
    const unsafe = controlSocketDirProblem(socketPath);
    if (unsafe !== null) {
        console.error(unsafe);
        return 1;
    }
    // A leading ~ the shell left alone is the daemon's to read; anything else is a path from here
    const dir = folder === undefined || folder === '~' || folder.startsWith('~/') ? folder : path.resolve(opts.cwd ?? process.cwd(), folder);
    let res: Response;
    try {
        const init: RequestInit & { unix: string } = { unix: socketPath };
        if (dir !== undefined) {
            Object.assign(init, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dir }) });
        }
        res = await fetch(`http://localhost/backup${named ? `/${action}` : ''}`, init);
    } catch {
        console.error(DAEMON_NOT_RUNNING_MESSAGE);
        return 2;
    }
    const reply = ((await res.json().catch(() => null)) ?? {}) as Reply;
    if (!res.ok) {
        console.error(forTerminal(reply.error ?? `The daemon refused the request (HTTP ${res.status})`));
        return 1;
    }
    if (action === 'add') {
        console.log(`${forTerminal(reply.folder?.path ?? dir!)} is backed up: it syncs with ${forTerminal(reply.folder?.name ?? '')} under this computer in Proton Drive.`);
    } else if (action === 'remove') {
        console.log(`Stopped backing up ${forTerminal(dir!)}. The folder and its copy in Proton Drive both stay.`);
    } else {
        printFolders(reply.folders ?? []);
    }
    return 0;
}

function printFolders(folders: BackupStatus[]): void {
    if (folders.length === 0) {
        console.log('No other folder is backed up. Add one with: protondrive backup add <folder>');
        return;
    }
    for (const folder of folders) {
        console.log(`${forTerminal(folder.path)}: ${STATES[folder.state] ?? folder.state}, ${folder.items} file(s)`);
        if (folder.lastError) console.log(`  ${forTerminal(folder.lastError)}`);
        if (folder.waitingForRoom) console.log(`  ${folder.waitingForRoom.items} file(s) waiting to download until this computer's disk has room`);
        if (folder.keepsChanging) console.log(`  ${folder.keepsChanging.items} file(s) changing as they upload, so uploading less often until they stop`);
    }
}
