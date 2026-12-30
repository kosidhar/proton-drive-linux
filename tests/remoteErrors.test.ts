import { describe, expect, test } from 'bun:test';

import { AbortError, ConnectionError, RateLimitedError, ServerError, ValidationError } from '@protontech/drive-sdk';
import { APICodeError, APIHTTPError } from '@protontech/drive-sdk/internal/apiService/errors';

import { cantReach, isTransient, lostConnection, permanentRefusal, unmappedApiCode } from '../src/sync/remoteErrors';

// Built from the SDK's own error classes: the rules tell some of them by name, so a rename in the SDK fails here (#39)
describe('how Proton Drive errors are told apart', () => {
    test('an HTTP 4xx refusal is permanent, but not a 401 (an expired session), a 408 or a 429', () => {
        expect(permanentRefusal(new APIHTTPError('Unprocessable Entity', 422))).toBe(true);
        expect(permanentRefusal(new APIHTTPError('Forbidden', 403))).toBe(true);
        for (const status of [401, 408, 429, 500, 502, 503]) {
            expect(permanentRefusal(new APIHTTPError('status', status))).toBe(false);
        }
    });

    test('an API code of the 2xxx validation family is permanent; any other is unmapped, as an outage may answer', () => {
        expect(permanentRefusal(new APICodeError('Not allowed', 2061))).toBe(true);
        expect(unmappedApiCode(new APICodeError('Not allowed', 2061))).toBe(false);
        for (const code of [503, 500, 1999, 3000, 9001, 98765]) {
            expect(permanentRefusal(new APICodeError('Something', code))).toBe(false);
            expect(unmappedApiCode(new APICodeError('Something', code))).toBe(true);
        }
    });

    test('network and server trouble is transient and never a refusal', () => {
        for (const error of [
            new ConnectionError('offline'),
            new AbortError('aborted'),
            new ServerError('server'),
            new RateLimitedError('slow down'),
            new APIHTTPError('Bad Gateway', 502),
        ]) {
            expect(isTransient(error)).toBe(true);
            expect(permanentRefusal(error)).toBe(false);
            expect(unmappedApiCode(error)).toBe(false);
        }
    });

    // #806: the SDK passes on what fetch threw as it is. Asked of fetch itself, so a change of Bun's errors fails here
    const thrownBy = async (url: string, init: RequestInit = {}): Promise<unknown> => {
        try {
            await (await fetch(url, init)).arrayBuffer();
        } catch (error: unknown) {
            return error;
        }
        throw new Error('it was reached');
    };
    const server = (answer: string | null) =>
        Bun.listen({
            hostname: '127.0.0.1',
            port: 0,
            socket: {
                data(socket) {
                    if (answer !== null) socket.write(answer);
                    setTimeout(() => socket.terminate(), 20);
                },
            },
        });

    test('no connection at all, as fetch says it: transient, and nothing can be reached', async () => {
        const gone = server(null);
        const { port } = gone;
        gone.stop(true);
        const lookup = Object.assign(new TypeError('getaddrinfo EAI_AGAIN drive-api.proton.me'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' });
        const portal = Object.assign(new TypeError('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }); // a Wi-Fi's sign-in page
        for (const error of [await thrownBy(`http://127.0.0.1:${port}/`), lookup, portal]) {
            expect([(error as { code: string }).code, cantReach(error), lostConnection(error), isTransient(error)]).toEqual([expect.any(String), true, true, true]);
            expect([permanentRefusal(error), unmappedApiCode(error)]).toEqual([false, false]);
        }
        expect(cantReach(new ConnectionError('offline'))).toBe(true);
        expect(cantReach(Object.assign(new TypeError('Was there a typo in the url or port?'), { code: 'FailedToOpenSocket' }))).toBe(true);
    });

    test('a connection lost midway, or no answer in time: transient, but it may be of that one request', async () => {
        const cut = server('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf');
        const mute = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise<Response>(() => {}) });
        const late = await thrownBy(`http://127.0.0.1:${mute.port}/`, { signal: AbortSignal.timeout(50) });
        for (const error of [await thrownBy(`http://127.0.0.1:${cut.port}/`), late]) {
            expect([cantReach(error), lostConnection(error), isTransient(error)]).toEqual([false, true, true]);
        }
        cut.stop(true);
        await mute.stop(true);
    });

    test("this computer's own trouble, or a mistake in the code, is never a lost connection", () => {
        const withCode = (error: Error, code: string) => Object.assign(error, { code });
        for (const error of [
            withCode(new Error('ENOENT: no such file or directory'), 'ENOENT'),
            withCode(new Error('a disk on the network went away'), 'ETIMEDOUT'),
            withCode(new Error('and so did this one'), 'EHOSTUNREACH'),
            withCode(new TypeError('The argument must be a string'), 'ERR_INVALID_ARG_TYPE'),
            new TypeError('undefined is not an object'),
            null,
            'ECONNREFUSED',
        ]) {
            expect([cantReach(error), lostConnection(error), isTransient(error)]).toEqual([false, false, false]);
        }
    });

    test('a ValidationError or a plain Error is neither transient nor one of these refusals', () => {
        for (const error of [new ValidationError('bad'), new Error('boom')]) {
            expect(isTransient(error)).toBe(false);
            expect(permanentRefusal(error)).toBe(false);
            expect(unmappedApiCode(error)).toBe(false);
        }
    });
});
