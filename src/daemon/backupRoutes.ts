import path from 'node:path';

import { FilesMissingRefused } from '../sync/syncEngine';
import { BACKUP_MISSING_ACTIONS, type BackupFolders, type BackupMissingAction, BackupRefused } from './backupFolders';

// The folders backed up under this computer (#514), on the user-only control socket, never the TCP API: adding one sends
// its files to Proton Drive.
export const BACKUP_ROUTES: readonly string[] = ['/backup', '/backup/add', '/backup/remove', '/backup/files-missing', '/backup/rename'];

export type BackupSource = Pick<BackupFolders, 'list' | 'add' | 'remove' | 'computer' | 'renameComputer' | 'resolveFilesMissing'>;

const refuse = (error: string, code: string, status: number) => Response.json({ error, code }, { status });

// GET /backup: { folders, computer }, as in /api/status. POST /backup/add { path }: { ok, folder }, once its cloud folder is there,
// while its files sync on. POST /backup/remove { path }: { ok }; the folder and its cloud copy stay. POST /backup/rename
// { name }: { ok }, this computer's name in Proton Drive. POST /backup/files-missing { path, action, root, names }: { ok,
// root, names, items }, as POST /sync/files-missing, for one folder. 400 EINVAL for a malformed request, 409 EEXIST with
// the reason when it can't be done as asked, 500 EIO when it failed.
export async function backupRoute(req: Request, route: string, backups: BackupSource | undefined): Promise<Response> {
    if (!backups) return Response.json({ error: 'Not found' }, { status: 404 });
    if (req.method !== (route === '/backup' ? 'GET' : 'POST')) return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (route === '/backup') return Response.json({ folders: backups.list(), computer: backups.computer() });
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const { path: dir, name, action, root, names } = body ?? {};
    try {
        if (route === '/backup/rename') {
            if (typeof name !== 'string') return refuse('name must be the new name', 'EINVAL', 400);
            await backups.renameComputer(name);
            return Response.json({ ok: true });
        }
        if (typeof dir !== 'string' || !(path.isAbsolute(dir) || dir === '~' || dir.startsWith('~/'))) {
            return refuse('path must be the full path of a folder', 'EINVAL', 400);
        }
        if (route === '/backup/add') return Response.json({ ok: true, folder: await backups.add(dir) });
        if (route === '/backup/remove') {
            await backups.remove(dir);
            return Response.json({ ok: true });
        }
        if (!BACKUP_MISSING_ACTIONS.includes(action as BackupMissingAction)) {
            return refuse(`action must be one of ${BACKUP_MISSING_ACTIONS.join(', ')}`, 'EINVAL', 400);
        }
        if (typeof root !== 'string' || !root) return refuse('root must be the folder the files are missing from', 'EINVAL', 400);
        if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === 'string' && n !== '')) {
            return refuse('names must be the items missing', 'EINVAL', 400);
        }
        return Response.json({ ok: true, ...(await backups.resolveFilesMissing(dir, action as BackupMissingAction, { root, names })) });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const refused = error instanceof BackupRefused || error instanceof FilesMissingRefused;
        return refused ? refuse(message, 'EEXIST', 409) : refuse(message, 'EIO', 500);
    }
}
