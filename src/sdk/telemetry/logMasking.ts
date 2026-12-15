import { LogHandler, LogRecord } from '@protontech/drive-sdk/telemetry';

import { escapeControls } from '../node';

// No email address reaches the log file or Sentry's breadcrumbs, whichever logger writes it (#216, #219). The SDKs log
// them: the drive SDK's sharing logger at INFO ("Inviting user …", sharingManagement.ts), and the account SDK at ERROR
// when an address's keys can't be loaded (addresses.ts), with an error whose message holds the request's URL, where the
// address is URL-encoded (%40). Anything shaped like an address becomes <email>.
//
// Scanning left-to-right from each '@' or '%40' while bounding the left scan at the previous separator or match end
// masks every address-shaped run in a line (including multiple addresses separated by &, |, %2C, +, #, ?, !) in strict
// linear time, while preserving prefixes (owner=, Email=) and retina asset names like Pictures/icon@2x.png.
const LOCAL_CHAR = /[\p{L}\p{M}\p{N}._+~-]/u;
const DOMAIN_CHAR = /[\p{L}\p{M}\p{N}._-]/u;
const VALID_LOCAL = /^[\p{L}\p{M}\p{N}._+~-]+$/u;
const VALID_DOMAIN_CHARS = /^[\p{L}\p{M}\p{N}._-]+$/u;
const TLD_LABEL = /^(?:\p{L}{2,}|xn--[\p{L}\p{N}-]+)$/u;
// HiDPI/retina file names such as Pictures/icon@2x.png, hero@3x.webp, sprite@1.5x.svg, name@2x.ext
const RETINA_FILE_DOMAIN =
    /^\d+(?:\.\d+)?x\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|icns|tiff?|heic|heif|psd|ai|eps|pdf|cur|ext)$/i;
const HEX_DIGIT = /^[0-9a-fA-F]$/;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function hexByteAt(text: string, percentIndex: number): number {
    if (percentIndex + 2 >= text.length) return -1;
    if (!HEX_DIGIT.test(text[percentIndex + 1]!) || !HEX_DIGIT.test(text[percentIndex + 2]!)) return -1;
    return parseInt(text.slice(percentIndex + 1, percentIndex + 3), 16);
}

/** Decodes a percent-encoded ASCII or 2–4-byte UTF-8 character ending at `endIndex` (bounded by `leftBound`). */
function prevPercentEncodedChar(
    text: string,
    endIndex: number,
    leftBound: number,
): { char: string; start: number } | null {
    if (endIndex < leftBound + 3 || text[endIndex - 3] !== '%') return null;
    const lastByte = hexByteAt(text, endIndex - 3);
    if (lastByte < 0) return null;
    if (lastByte < 0x80) {
        return { char: String.fromCharCode(lastByte), start: endIndex - 3 };
    }
    if (lastByte > 0xbf) return null;
    const bytes = [lastByte];
    let pos = endIndex - 3;
    while (bytes.length < 4 && pos >= leftBound + 3 && text[pos - 3] === '%') {
        const b = hexByteAt(text, pos - 3);
        if (b < 0) break;
        bytes.unshift(b);
        pos -= 3;
        if (b >= 0xc2 && b <= 0xf4) {
            try {
                const decoded = UTF8_FATAL.decode(new Uint8Array(bytes));
                if ([...decoded].length === 1) {
                    return { char: decoded, start: pos };
                }
            } catch {
                return null;
            }
            return null;
        }
        if (b < 0x80 || b > 0xbf) return null;
    }
    return null;
}

function prevCodePoint(text: string, endIndex: number): { char: string; start: number } {
    const low = text.charCodeAt(endIndex - 1);
    if (endIndex >= 2 && low >= 0xdc00 && low <= 0xdfff) {
        const high = text.charCodeAt(endIndex - 2);
        if (high >= 0xd800 && high <= 0xdbff) {
            return { char: text.slice(endIndex - 2, endIndex), start: endIndex - 2 };
        }
    }
    return { char: text[endIndex - 1]!, start: endIndex - 1 };
}

function nextCodePoint(text: string, startIndex: number): { char: string; end: number } {
    const high = text.charCodeAt(startIndex);
    if (startIndex + 1 < text.length && high >= 0xd800 && high <= 0xdbff) {
        const low = text.charCodeAt(startIndex + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
            return { char: text.slice(startIndex, startIndex + 2), end: startIndex + 2 };
        }
    }
    return { char: text[startIndex]!, end: startIndex + 1 };
}

function isValidDomain(domain: string): boolean {
    if (RETINA_FILE_DOMAIN.test(domain)) return false;
    const labels = domain.split('.');
    if (labels.length < 2) return false;
    for (const label of labels) {
        if (label.length === 0) return false;
    }
    return TLD_LABEL.test(labels[labels.length - 1]!);
}

/** Whether `address` is a single email address that `maskEmails` recognises in full (#219). */
export function isValidEmail(address: string): boolean {
    const at = address.indexOf('@');
    if (at <= 0 || at !== address.lastIndexOf('@')) return false;
    const local = address.slice(0, at);
    const domain = address.slice(at + 1);
    return VALID_LOCAL.test(local) && VALID_DOMAIN_CHARS.test(domain) && isValidDomain(domain);
}

export function maskEmails(text: string): string {
    let out = '';
    let emittedUpTo = 0;
    let leftBound = 0;
    let i = 0;

    while (i < text.length) {
        const isAt = text[i] === '@';
        const isPctAt = !isAt && text[i] === '%' && text[i + 1] === '4' && text[i + 2] === '0';
        if (!isAt && !isPctAt) {
            i += 1;
            continue;
        }

        const domainStart = i + (isAt ? 1 : 3);
        let start = i;
        while (start > leftBound) {
            const encoded = prevPercentEncodedChar(text, start, leftBound);
            if (encoded) {
                if (LOCAL_CHAR.test(encoded.char)) {
                    start = encoded.start;
                    continue;
                }
                break;
            }
            // Keep surrounding single quotes ('sam@example.com'), but mask interior apostrophes (o'neil@example.com)
            if (text[start - 1] === "'") {
                if (start < i && start - 1 > leftBound && LOCAL_CHAR.test(prevCodePoint(text, start - 1).char)) {
                    start -= 1;
                    continue;
                }
                break;
            }
            const prev = prevCodePoint(text, start);
            if (LOCAL_CHAR.test(prev.char)) {
                start = prev.start;
                continue;
            }
            break;
        }

        // A '+' immediately following a previously masked address is a separator (a@x.com+b@y.com -> <email>+<email>)
        if (start === emittedUpTo && emittedUpTo > 0 && text[start] === '+') {
            start += 1;
        }

        if (start >= i) {
            leftBound = domainStart;
            i = domainStart;
            continue;
        }

        let end = domainStart;
        while (end < text.length) {
            const next = nextCodePoint(text, end);
            if (DOMAIN_CHAR.test(next.char)) {
                end = next.end;
            } else {
                break;
            }
        }
        // Keep trailing sentence punctuation (e.g. "contact a@b.co.")
        while (end > domainStart && text[end - 1] === '.') {
            end -= 1;
        }

        const domain = text.slice(domainStart, end);
        if (!isValidDomain(domain)) {
            leftBound = domainStart;
            i = domainStart;
            continue;
        }

        out += text.slice(emittedUpTo, start) + '<email>';
        emittedUpTo = end;
        leftBound = end;
        i = end;
    }

    return emittedUpTo === 0 ? text : out + text.slice(emittedUpTo);
}

function defineMaskedProperty(target: object, key: string, value: unknown): void {
    Object.defineProperty(target, logText(key), {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

// What the log handlers write of an error is its message, stack, and any structured diagnostic fields (code,
// statusCode, cause, debug): a new copy with every string and key masked so non-address fields are kept and the
// original error is never mutated (#219).
function maskedError(
    error: unknown,
    ancestors = new WeakSet<object>(),
    clones = new WeakMap<object, unknown>(),
): unknown {
    if (error === undefined || error === null) return error;
    if (typeof error === 'string') return logText(error);
    if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') return error;
    if (typeof error !== 'object') return logText(String(error));
    if (ancestors.has(error)) return '[Circular]';
    if (clones.has(error)) return clones.get(error);

    ancestors.add(error);
    try {
        if (Array.isArray(error)) {
            const out = error.map((item) => maskedError(item, ancestors, clones));
            clones.set(error, out);
            return out;
        }
        if (error instanceof Date) {
            const out = new Date(error.getTime());
            clones.set(error, out);
            return out;
        }
        if (error instanceof URL) {
            const out = logText(error.href);
            clones.set(error, out);
            return out;
        }
        if (error instanceof Error) {
            const masked = new Error(logText(error.message));
            masked.name = error.name;
            // The stack starts with the message, a name in it with any line break it has: that line as the message is now
            const header = `${error.name}: ${error.message}`;
            const stack = error.stack?.startsWith(header)
                ? `${error.name}: ${masked.message}${error.stack.slice(header.length)}`
                : error.stack;
            masked.stack = stack === undefined ? undefined : maskEmails(stack);
            if ('cause' in error && (error as { cause?: unknown }).cause !== undefined) {
                (masked as { cause?: unknown }).cause = maskedError((error as { cause?: unknown }).cause, ancestors, clones);
            }
            for (const [key, value] of Object.entries(error)) {
                if (key === 'message' || key === 'name' || key === 'stack' || key === 'cause') continue;
                if (typeof value === 'function') continue;
                defineMaskedProperty(masked, key, maskedError(value, ancestors, clones));
            }
            clones.set(error, masked);
            return masked;
        }

        const maskedObj: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(error)) {
            if (typeof value === 'function') continue;
            defineMaskedProperty(maskedObj, key, maskedError(value, ancestors, clones));
        }
        clones.set(error, maskedObj);
        return maskedObj;
    } finally {
        ancestors.delete(error);
    }
}

// A message as a log line may show it: no address, and no line break or terminal escape a name from Proton Drive brought
// in, which would make a line of its own or rewrite the terminal reading the log (#544)
function logText(text: string): string {
    return escapeControls(maskEmails(text));
}

export function maskedLogRecord(log: LogRecord): LogRecord {
    return { ...log, message: logText(log.message), error: maskedError(log.error) };
}

// Hands each record to the handlers that write it out (the file, Sentry, the console) with every address masked, and
// control characters escaped
export class MaskingLogHandler implements LogHandler {
    constructor(private readonly handlers: LogHandler[]) {}

    log(log: LogRecord) {
        const masked = maskedLogRecord(log);
        for (const handler of this.handlers) {
            handler.log(masked);
        }
    }
}
