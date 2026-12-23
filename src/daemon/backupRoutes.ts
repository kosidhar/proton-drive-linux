import path from 'node:path';

import { type BackupFolders, BackupRefused } from './backupFolders';

// The folders backed up under this computer (#514), on the user-only control socket, never the TCP API: adding one sends
// its files to Proton Drive.
export const BACKUP_ROUTES: readonly string[] = ['/backup', '/backup/add', '/backup/remove'];

export type BackupSource = Pick<BackupFolders, 'list' | 'add' | 'remove'>;

const refuse = (error: string, code: string, status: number) => Response.json({ error, code }, { status });

// GET /backup: { folders }, as in /api/status. POST /backup/add { path }: { ok, folder }, once its cloud folder is there,
// while its files sync on. POST /backup/remove { path }: { ok }; the folder and its cloud copy stay. 400 EINVAL for a
// malformed request, 409 EEXIST with the reason when it can't be done as asked, 500 EIO when it failed.
export async function backupRoute(req: Request, route: string, backups: BackupSource | undefined): Promise<Response> {
    if (!backups) return Response.json({ error: 'Not found' }, { status: 404 });
    if (req.method !== (route === '/backup' ? 'GET' : 'POST')) return Response.json({ error: 'Method not allowed' }, { status: 405 });
    if (route === '/backup') return Response.json({ folders: backups.list() });
    const body = (await req.json().catch(() => null)) as { path?: unknown } | null;
    const dir = body?.path;
    if (typeof dir !== 'string' || !(path.isAbsolute(dir) || dir === '~' || dir.startsWith('~/'))) {
        return refuse('path must be the full path of a folder', 'EINVAL', 400);
    }
    try {
        if (route === '/backup/add') return Response.json({ ok: true, folder: await backups.add(dir) });
        await backups.remove(dir);
        return Response.json({ ok: true });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return error instanceof BackupRefused ? refuse(message, 'EEXIST', 409) : refuse(message, 'EIO', 500);
    }
}
