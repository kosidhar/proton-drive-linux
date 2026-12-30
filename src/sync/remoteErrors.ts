import { AbortError, ConnectionError, RateLimitedError, ServerError } from '@protontech/drive-sdk';

// How the errors of Proton Drive requests are told apart. The SDK turns any error response it has no class for into an
// APIHTTPError (no JSON body: it keeps the HTTP status) or an APICodeError (a JSON body with an API code: it keeps the
// code, not the HTTP status). Both are ServerErrors. Neither class is exported by the SDK, so they are told by name
// (tests/remoteErrors.test.ts builds the SDK's own classes, so a rename there fails).

// The network or the server, which a later try may get past (a rate limit is a ServerError too)
export function isTransient(error: unknown): boolean {
    return lostConnection(error) || error instanceof AbortError || error instanceof ServerError;
}

// The SDK passes on what fetch threw as it is, and Bun's is a plain TypeError with a code (#806). Only those: a file or
// disk of this computer can fail with some of the same codes, and a mistake in the code is a TypeError too, without one
// of these.
// Nothing could be reached: no name found, no route, nobody there, or somebody else (a Wi-Fi's sign-in page answers with
// a certificate of its own)
const NOTHING_REACHED = new Set([
    'ConnectionRefused', // Bun's own names, for some of its failures
    'FailedToOpenSocket',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENODATA',
    'ESERVFAIL',
    'ECONNREFUSED',
    'ENETDOWN',
    'ENETUNREACH',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'EPROTO',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'ERR_TLS_CERT_ALTNAME_INVALID',
]);
// Reached, then lost: it may be of that one request, such as a big upload that something on the way cuts each time
const LOST_MIDWAY = new Set(['ConnectionClosed', 'ConnectionReset', 'ConnectionTimeout', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT']);

const fetchFailedWith = (error: unknown, codes: ReadonlySet<string>): boolean =>
    error instanceof TypeError && codes.has(String((error as { code?: unknown }).code));

// No connection to Proton Drive at all: every request fails alike until it is back
export function cantReach(error: unknown): boolean {
    return error instanceof ConnectionError || nameOfError(error) === 'OfflineError' || fetchFailedWith(error, NOTHING_REACHED);
}

// That, or a connection lost midway, or no answer in time (ky's TimeoutError, once the SDK's own retries are spent)
export function lostConnection(error: unknown): boolean {
    return cantReach(error) || ['TimeoutError', 'NetworkError'].includes(nameOfError(error)) || fetchFailedWith(error, LOST_MIDWAY);
}

const nameOfError = (error: unknown): string => (error instanceof Error ? error.name : '');

// A refusal of this one request that no later try gets past: an HTTP 4xx other than 401 (an expired session), 408 (a
// timeout) or 429 (a rate limit), or an API code of the 2xxx validation family (the SDK maps the 2xxx codes it knows to
// ValidationErrors; others of the family come as APICodeErrors)
export function permanentRefusal(error: unknown): boolean {
    if (!(error instanceof ServerError) || error instanceof RateLimitedError) {
        return false;
    }
    if (error.name === 'APIHTTPError') {
        const status = (error as { statusCode?: unknown }).statusCode;
        return typeof status === 'number' && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
    }
    const code = apiCodeOf(error);
    return code !== null && code >= 2000 && code < 3000;
}

// An API code outside the 2xxx family: it may be a refusal, or what a 5xx outage or an expired session answered with
export function unmappedApiCode(error: unknown): boolean {
    const code = apiCodeOf(error);
    return code !== null && !(code >= 2000 && code < 3000);
}

function apiCodeOf(error: unknown): number | null {
    if (!(error instanceof ServerError) || error instanceof RateLimitedError || error.name !== 'APICodeError') {
        return null;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : null;
}
