import path from 'node:path';

import { defaultControlSocketPath } from '../daemon/controlServer';
import { driveRelPath } from '../daemon/fileManagerRoutes';
import type { AvailabilityAction } from '../sync/syncEngine';
import { sendDesktopNotification } from '../linux/notifications';
import { forTerminal } from '../sdk/node';
import { controlSocketDirProblem } from './daemonProbe';

export const DAEMON_NOT_RUNNING_MESSAGE = `The Proton Drive daemon isn't running; start it with "protondrive daemon".`;

const MY_FILES_PREFIX = '/my-files';

const WHOLE_DRIVE_HINT = 'Name a file or folder inside your Proton Drive folder; to act on the whole drive, use /my-files.';

/**
 * Turn a user-typed path into a My files relPath (no leading slash, root is '').
 * Accepts '<syncDir>/a/b' and '/my-files/a/b' (absolute), or a relative path, which resolves against `cwd`
 * when cwd is inside syncDir and against the My files root otherwise. Throws for anything outside My files,
 * and for empty or dot targets that would mean the whole drive: the root has to be named explicitly.
 */
export function toMyFilesRelPath(input: string, syncDir: string, cwd: string = process.cwd()): string {
    const raw = input.trim();
    const syncRoot = path.resolve(syncDir);
    let rel: string;
    if (raw === MY_FILES_PREFIX || raw.startsWith(`${MY_FILES_PREFIX}/`)) {
        rel = raw.slice(MY_FILES_PREFIX.length);
        if (!isWithin(rel)) throw new Error(`${input} is outside your Proton Drive folder`);
    } else if (path.isAbsolute(raw)) {
        const fromRoot = path.relative(syncRoot, path.resolve(raw));
        if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
            throw new Error(`${input} is outside your Proton Drive folder (${syncRoot})`);
        }
        rel = fromRoot.split(path.sep).join('/');
    } else {
        const cwdFromRoot = path.relative(syncRoot, path.resolve(cwd));
        const cwdInside = cwdFromRoot !== '..' && !cwdFromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(cwdFromRoot);
        const base = cwdInside ? cwdFromRoot.split(path.sep).join('/') : '';
        rel = base ? `${base}/${raw}` : raw;
        if (!isWithin(rel)) throw new Error(`${input} is outside your Proton Drive folder`);
        if (path.posix.normalize(`/${rel}`).replace(/^\/+|\/+$/g, '') === '') {
            throw new Error(WHOLE_DRIVE_HINT);
        }
    }
    return path.posix.normalize(`/${rel}`).replace(/^\/+|\/+$/g, '');
}

/** True if '..' segments never climb above the start of the path. */
function isWithin(rel: string): boolean {
    let depth = 0;
    for (const segment of rel.split('/')) {
        if (segment === '' || segment === '.') continue;
        depth += segment === '..' ? -1 : 1;
        if (depth < 0) return false;
    }
    return true;
}

interface AvailabilityReply {
    state?: string;
    kept?: string[];
    refused?: string | null;
    error?: string;
}

type PostResult =
    | { kind: 'ok'; body: AvailabilityReply }
    | { kind: 'down' }
    | { kind: 'error'; message: string };

/** One request to the daemon's control socket; the caller says what each outcome means to its user. */
async function requestAvailability(action: AvailabilityAction | 'status', relPath: string, socketPath: string): Promise<PostResult> {
    let res: Response;
    try {
        const init: RequestInit & { unix: string } = { unix: socketPath };
        if (action === 'status') {
            res = await fetch(`http://localhost/availability?path=${encodeURIComponent(relPath)}`, init);
        } else {
            res = await fetch('http://localhost/availability', {
                ...init,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: relPath, action }),
            });
        }
    } catch {
        return { kind: 'down' };
    }
    let body: AvailabilityReply;
    try {
        body = (await res.json()) as AvailabilityReply;
    } catch {
        return { kind: 'error', message: `Unexpected reply from the daemon (HTTP ${res.status})` };
    }
    if (!res.ok) {
        return { kind: 'error', message: body.error ?? `The daemon refused the request (HTTP ${res.status})` };
    }
    return { kind: 'ok', body };
}

/** The folders backed up beside the drive (GET /fm/root); none when the daemon can't say. */
async function backedUpFolders(socketPath: string): Promise<string[]> {
    try {
        const init: RequestInit & { unix: string } = { unix: socketPath };
        const { backups } = (await (await fetch('http://localhost/fm/root', init)).json()) as { backups?: string[] };
        return backups ?? [];
    } catch {
        return [];
    }
}

/** Runs one availability command against the daemon's control socket and returns the exit code. */
export async function runAvailabilityCommand(
    action: AvailabilityAction | 'status',
    input: string,
    syncDir: string,
    socketPath: string = defaultControlSocketPath(),
): Promise<number> {
    let relPath: string;
    try {
        relPath = toMyFilesRelPath(input, syncDir);
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
    }

    const unsafe = controlSocketDirProblem(socketPath);
    if (unsafe !== null) {
        console.error(unsafe);
        return 1;
    }
    const verbs = { pin: 'Pinning', free: 'Freeing', hide: 'Hiding', unhide: 'Unhiding', status: 'Checking' };
    console.log(`${verbs[action]} ${forTerminal(relPath || '/my-files')}…`);

    const result = await requestAvailability(action, relPath, socketPath);
    if (result.kind === 'down') {
        console.error(DAEMON_NOT_RUNNING_MESSAGE);
        return 2;
    }
    if (result.kind === 'error') {
        console.error(result.message);
        return 1;
    }
    const body = result.body;

    console.log(`${forTerminal(relPath || '/my-files')}: ${body.state}`);
    for (const kept of body.kept ?? []) {
        console.log(`Kept on this device: ${kept}`);
    }
    if (body.refused) {
        console.error(body.refused);
        return 1;
    }
    return 0;
}

export type Notify = (title: string, body: string) => void;

export const NOT_RUNNING_TITLE = "Proton Drive isn't running";
export const NOT_RUNNING_BODY = 'Start Proton Drive, then try again.';
export const NOT_IN_DRIVE_TITLE = 'Not in Proton Drive';
export const BACKED_UP_TITLE = 'Always on this computer';
export const DRIVE_ITSELF_TITLE = "Can't change the drive itself";
export const DRIVE_ITSELF_BODY = 'Choose files or folders inside Proton Drive, not the drive itself';
export const DRIVES_OWN_FILES_TITLE = "Can't change Proton Drive's own files";

const DONE_TITLES = {
    pin: 'Always kept on this device',
    free: 'Now online only', // the end state: the reply can't say whether anything changed
    hide: 'Hidden from this computer',
};

function summarize(names: string[], limit = 3): string {
    const shown = names.slice(0, limit).join(', ');
    return names.length <= limit ? shown : `${shown} and ${names.length - limit} more`;
}

/** Files the drive keeps for itself: never an item to keep, free or hide (the same set the file managers' menus skip). */
function keptByTheDrive(relPath: string): boolean {
    return relPath.split('/').some((part) => part === '.xdg-volume-info' || part.startsWith('.Trash-') || part.startsWith('.proton-drive-tmp-'));
}

/**
 * The file managers' way in (Dolphin's service menu runs `protondrive pin|free|hide --notify <paths>`, with no terminal):
 * every result is told through `notify` (a desktop notification), with the same words as the GNOME Files menu. Each item
 * goes to the daemon in turn; when the daemon isn't running that is said once and the rest are not tried.
 * `syncDir` is null when the daemon isn't running. Returns the exit code: 0 all done, 1 something wasn't, 2 no daemon.
 */
export async function runAvailabilityNotify(
    action: 'pin' | 'free' | 'hide',
    inputs: string[],
    syncDir: string | null,
    notify: Notify,
    socketPath: string = defaultControlSocketPath(),
): Promise<number> {
    if (syncDir === null) {
        notify(NOT_RUNNING_TITLE, NOT_RUNNING_BODY);
        return 2;
    }
    const unsafe = controlSocketDirProblem(socketPath);
    if (unsafe !== null) {
        notify("Proton Drive couldn't change anything", unsafe);
        return 1;
    }
    let code = 0;
    const outside: string[] = [];
    const backedUp: string[] = [];
    let backups: string[] | null = null;
    const driveItself: string[] = [];
    const ownFiles: string[] = [];
    const failed: Array<{ name: string; message: string }> = [];
    const done: string[] = [];
    let kept = 0;
    for (const input of inputs) {
        const name = path.basename(input.replace(/\/+$/, '')) || input;
        let relPath: string;
        try {
            relPath = toMyFilesRelPath(input, syncDir);
        } catch {
            backups ??= await backedUpFolders(socketPath);
            const inBackup = path.isAbsolute(input) && backups.some((folder) => driveRelPath(folder, input) !== null);
            (inBackup ? backedUp : outside).push(name);
            continue;
        }
        // Dolphin offers the menu on the drive folder itself too; never act on the whole drive from a click
        if (relPath === '') {
            driveItself.push(name);
            continue;
        }
        if (keptByTheDrive(relPath)) {
            ownFiles.push(name);
            continue;
        }
        const result = await requestAvailability(action, relPath, socketPath);
        if (result.kind === 'down') {
            notify(NOT_RUNNING_TITLE, NOT_RUNNING_BODY);
            return 2;
        }
        if (result.kind === 'error') {
            failed.push({ name, message: result.message });
            continue;
        }
        kept += result.body.kept?.length ?? 0;
        if (result.body.refused) {
            notify(`Can't ${action} ${name}`, result.body.refused);
            code = 1;
            continue;
        }
        done.push(name);
    }
    if (outside.length > 0) {
        notify(NOT_IN_DRIVE_TITLE, `${summarize(outside)} ${outside.length === 1 ? "isn't" : "aren't"} in your Proton Drive folder`);
        code = 1;
    }
    if (backedUp.length > 0) {
        notify(BACKED_UP_TITLE, `Backed-up folders have no online-only files: nothing was changed for ${summarize(backedUp)}`);
        code = 1;
    }
    if (driveItself.length > 0) {
        notify(DRIVE_ITSELF_TITLE, DRIVE_ITSELF_BODY);
        code = 1;
    }
    if (ownFiles.length > 0) {
        notify(DRIVES_OWN_FILES_TITLE, `${summarize(ownFiles)} ${ownFiles.length === 1 ? 'is' : 'are'} kept by Proton Drive itself`);
        code = 1;
    }
    if (kept > 0) {
        notify(`Kept ${kept} item(s) on this computer`, "They aren't in Proton Drive yet.");
    }
    if (failed.length > 0) {
        notify(`Proton Drive couldn't change ${summarize(failed.map((f) => f.name))}`, failed[0].message);
        code = 1;
    }
    if (done.length > 0) {
        notify(DONE_TITLES[action], summarize(done));
    }
    return code;
}

/** What follows `pin`, `free` or `hide`: the `--notify` flag (before any `--`) and the paths. Everything else, `-x` or a
 *  file named `--notify` after `--`, is a path. */
export function parseAvailabilityArgs(rest: string[]): { notify: boolean; targets: string[] } {
    let notify = false;
    const targets: string[] = [];
    let literal = false;
    for (const arg of rest) {
        if (!literal && arg === '--') {
            literal = true;
        } else if (!literal && arg === '--notify') {
            notify = true;
        } else {
            targets.push(arg);
        }
    }
    return { notify, targets };
}

/** A notifier for the file managers' menus: prints the message and shows it as a desktop notification. */
export function desktopNotifier(send: typeof sendDesktopNotification = sendDesktopNotification): Notify {
    return (title, body) => {
        console.log(forTerminal(`${title}: ${body}`));
        // Both as plain text: the notification escapes the body's markup itself (#544), and the title is plain text (#606)
        send({ title, body });
    };
}

export interface AvailabilityCliDeps {
    /** The sync folder as the running daemon says, or null when it isn't running. */
    syncDir: () => Promise<string | null>;
    notify?: Notify;
    socketPath?: string;
}

/** `protondrive pin|free|hide|unhide|status <args>`: the exit code. With `--notify` (pin, free, hide) results are desktop notifications. */
export async function runAvailabilityCli(
    action: AvailabilityAction | 'status',
    rest: string[],
    deps: AvailabilityCliDeps,
): Promise<number> {
    const { notify, targets } = parseAvailabilityArgs(rest);
    const socketPath = deps.socketPath ?? defaultControlSocketPath();
    if (notify && (action === 'pin' || action === 'free' || action === 'hide')) {
        const tell = deps.notify ?? desktopNotifier();
        if (targets.length === 0) {
            tell('Nothing chosen', `Choose a file or folder to ${action}.`);
            return 1;
        }
        return runAvailabilityNotify(action, targets, await deps.syncDir(), tell, socketPath);
    }
    if (targets.length !== 1) {
        console.error(`Usage: protondrive ${action} <path>`);
        return 1;
    }
    const syncDir = await deps.syncDir();
    if (syncDir === null) {
        console.error(DAEMON_NOT_RUNNING_MESSAGE);
        return 2;
    }
    return runAvailabilityCommand(action, targets[0], syncDir, socketPath);
}
