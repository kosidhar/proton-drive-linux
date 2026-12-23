import path from 'node:path';

import { maskEmails } from '../sdk/telemetry/logMasking';
import { ShareError } from './shareService';
import type { VersionService } from './versions';

// A file's earlier versions, on the control socket (see VersionService):
// GET /versions?path=, POST /versions/restore {path, id} and POST /versions/copy {path, id}, with the file's full path.
// A refusal is 400 with its words, shown as they are. The log gets only the class of any other failure.

const bad = (message: string, status = 400) => Response.json({ error: message }, { status });

const METHODS: Record<string, string> = { '/versions': 'GET', '/versions/restore': 'POST', '/versions/copy': 'POST' };

export async function versionsRoute(
    req: Request,
    url: URL,
    versions: VersionService | undefined,
    signedIn: () => boolean,
    log: (line: string) => void = () => {},
): Promise<Response> {
    const method = METHODS[url.pathname];
    if (!method || !versions) return bad('Not found', 404);
    if (req.method !== method) return bad('Method not allowed', 405);
    const asked = method === 'GET' ? { path: url.searchParams.get('path') } : await req.json().catch(() => null);
    const { path: fullPath, id } = (asked ?? {}) as Record<string, unknown>;
    if (typeof fullPath !== 'string' || !path.isAbsolute(fullPath)) return bad('path must be the full path of a file');
    if (method === 'POST' && (typeof id !== 'string' || id === '')) return bad('id must be the id of a listed version');
    if (!signedIn()) return bad('Sign in to Proton Drive first');
    try {
        if (url.pathname === '/versions') return Response.json(await versions.list(fullPath, req.signal));
        return Response.json(url.pathname === '/versions/copy' ? await versions.copy(fullPath, id as string) : await versions.restore(fullPath, id as string));
    } catch (e) {
        if (e instanceof ShareError) return bad(maskEmails(e.message));
        log(`Versions failed: ${e instanceof Error ? e.name : typeof e}`);
        return bad("Couldn't do that", 500);
    }
}
