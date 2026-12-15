import { maskEmails } from '../sdk/telemetry/logMasking';
import type { SharedWithMeService } from './sharedWithMe';
import { ShareError, type ShareRole, type ShareService } from './shareService';

// The share routes on the control socket (see ShareService). `path` is the item's path inside My files, as for
// /availability. A ShareError is a refusal in plain words: 400 with its message, which the clients show as is. Any other
// failure is 500, and the daemon's log gets only the error's class: an error's text or a body can carry addresses and
// passwords.

const PATH_ERROR = 'path must be a path inside My files';
const MAX_EMAILS = 50;
const MAX_EXPIRY_YEARS = 10;

class BadRequest extends Error {}

const bad = (message: string, status = 400) => Response.json({ error: message }, { status });

function pathOf(value: unknown): string {
    if (typeof value !== 'string' || value === '' || value.startsWith('/')) throw new BadRequest(PATH_ERROR);
    return value;
}

function uidOf(value: unknown): string {
    if (typeof value !== 'string' || value === '') throw new BadRequest('uid must be the uid of the listed item');
    return value;
}

function invitationUidOf(value: unknown): string {
    if (typeof value !== 'string' || value === '') throw new BadRequest('invitationUid must be the uid of the listed invitation');
    return value;
}

function roleOf(value: unknown): ShareRole {
    if (value !== 'viewer' && value !== 'editor') throw new BadRequest('role must be viewer or editor');
    return value;
}

function emailOf(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') throw new BadRequest('email must be an address');
    return value;
}

function emailsOf(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EMAILS || !value.every((e) => typeof e === 'string')) {
        throw new BadRequest(`emails must be a list of 1 to ${MAX_EMAILS} addresses`);
    }
    return value as string[];
}

async function bodyOf(req: Request): Promise<Record<string, unknown>> {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        throw new BadRequest('The request body must be JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new BadRequest('The request body must be a JSON object');
    return body as Record<string, unknown>;
}

function linkChange(body: Record<string, unknown>, now: number): { password?: string | null; expiresAt?: number | null } {
    const change: { password?: string | null; expiresAt?: number | null } = {};
    if ('password' in body) {
        if (body.password !== null && typeof body.password !== 'string') throw new BadRequest('password must be text or null');
        change.password = body.password;
    }
    if ('expiresAt' in body) {
        const at = body.expiresAt;
        if (at !== null && !(typeof at === 'number' && Number.isInteger(at) && at > now)) {
            throw new BadRequest('expiresAt must be a whole number in the future, or null');
        }
        // Far enough out, a date can't be made (the SDK would then send no expiry at all)
        if (at !== null && at > yearsFrom(now, MAX_EXPIRY_YEARS)) throw new BadRequest(`expiresAt must be within ${MAX_EXPIRY_YEARS} years`);
        change.expiresAt = at;
    }
    if (change.password === undefined && change.expiresAt === undefined) throw new BadRequest('Nothing to change');
    return change;
}

function yearsFrom(now: number, years: number): number {
    const at = new Date(now);
    at.setUTCFullYear(at.getUTCFullYear() + years);
    return at.getTime();
}

type Handler = (share: ShareService, req: Request, url: URL) => Promise<unknown>;

const ROUTES: Record<string, Partial<Record<string, Handler>>> = {
    // The list stops once the app hangs up: Bun aborts the request's signal then. It is ListCancelled, a ShareError, so
    // 400 Cancelled for no one to read, and nothing logged
    '/share/list': { GET: async (s, r) => ({ items: await s.list(r.signal) }) },
    // The uid is the one the list gave the item: the daemon refuses when the path is no longer that item (#260)
    '/share/all': {
        DELETE: async (s, r) => {
            const body = await bodyOf(r);
            const path = pathOf(body.path);
            return s.stopSharing(path, uidOf(body.uid));
        },
    },
    '/share/info': { GET: (s, _r, url) => s.info(pathOf(url.searchParams.get('path'))) },
    '/share/password': {
        GET: async (s, _r, url) => ({ password: await s.password(pathOf(url.searchParams.get('path'))) }),
    },
    '/share/link': {
        POST: async (s, r) => s.ensureLink(pathOf((await bodyOf(r)).path)),
        DELETE: async (s, r) => s.removeLink(pathOf((await bodyOf(r)).path)),
    },
    '/share/link/settings': {
        POST: async (s, r) => {
            const body = await bodyOf(r);
            const path = pathOf(body.path);
            return s.setLinkSettings(path, linkChange(body, Date.now()));
        },
    },
    '/share/invite': {
        POST: async (s, r) => {
            const body = await bodyOf(r);
            const path = pathOf(body.path);
            return s.invite(path, emailsOf(body.emails), roleOf(body.role));
        },
    },
    '/share/role': {
        POST: async (s, r) => {
            const body = await bodyOf(r);
            const path = pathOf(body.path);
            return s.setRole(path, emailOf(body.email), roleOf(body.role));
        },
    },
    '/share/person': {
        DELETE: async (s, r) => {
            const body = await bodyOf(r);
            const path = pathOf(body.path);
            return s.removePerson(path, emailOf(body.email));
        },
    },
};

type WithMeHandler = (withMe: SharedWithMeService, req: Request) => Promise<unknown>;

// What is shared with the user (see SharedWithMeService): the app lists it and acts on an invitation or an item by its uid
const WITH_ME_ROUTES: Record<string, Partial<Record<string, WithMeHandler>>> = {
    '/share/with-me': { GET: (w, r) => w.list(r.signal) },
    '/share/with-me/accept': {
        POST: async (w, r) => {
            await w.accept(invitationUidOf((await bodyOf(r)).invitationUid));
            return { ok: true };
        },
    },
    '/share/with-me/decline': {
        POST: async (w, r) => {
            await w.decline(invitationUidOf((await bodyOf(r)).invitationUid));
            return { ok: true };
        },
    },
    '/share/with-me/leave': {
        POST: async (w, r) => {
            await w.leave(uidOf((await bodyOf(r)).uid));
            return { ok: true };
        },
    },
    '/share/with-me/open-url': { POST: async (w, r) => w.openUrl(uidOf((await bodyOf(r)).uid)) },
    '/share/with-me/download': { POST: async (w, r) => w.download(uidOf((await bodyOf(r)).uid)) },
};

export async function shareRoute(
    req: Request,
    url: URL,
    share: ShareService | undefined,
    signedIn: () => boolean,
    log: (line: string) => void = () => {},
    sharedWithMe?: SharedWithMeService,
): Promise<Response> {
    const withMe = WITH_ME_ROUTES[url.pathname]?.[req.method];
    const own = ROUTES[url.pathname]?.[req.method];
    const known = WITH_ME_ROUTES[url.pathname] ?? ROUTES[url.pathname];
    if (!known || (WITH_ME_ROUTES[url.pathname] ? !sharedWithMe : !share)) return bad('Not found', 404);
    if (!withMe && !own) return bad('Method not allowed', 405);
    if (!signedIn()) return bad('Sign in to share');
    try {
        if (withMe) return Response.json(await withMe(sharedWithMe!, req));
        return Response.json(await own!(share!, req, url));
    } catch (e) {
        if (e instanceof BadRequest || e instanceof ShareError) return bad(maskEmails(e.message));
        log(`Sharing failed: ${e instanceof Error ? e.name : typeof e}`);
        return bad('Sharing failed', 500);
    }
}
