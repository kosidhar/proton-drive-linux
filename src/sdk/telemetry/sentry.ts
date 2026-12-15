import type { Breadcrumb, ErrorEvent, StackFrame } from '@sentry/bun';
import * as Sentry from '@sentry/bun';

import { maskEmails } from './logMasking';

export type { SeverityLevel } from '@sentry/bun';

let sentryEnabled = false;

const PATH_REDACT = '[PATH]';
const URL_REDACT = '[URL]';

const SEG_CHAR = String.raw`[^\s/'"()[\]{}<>,;:=]`;
const SEG = `${SEG_CHAR}+`;
const RELATIVE_PATH_RE = new RegExp(String.raw`(?<!${SEG_CHAR}|/)(?:${SEG}(?:/${SEG})+)(?::\d+){0,2}`, 'g');
const UNIX_ABS_PATH_RE = new RegExp(String.raw`(?<!${SEG_CHAR})(/(?:${SEG}/)*${SEG}(?::\d+){0,2})`, 'g');

export function initSentry(options: { dsn?: string; appVersion: string; sdkVersion?: string }) {
    const dsn = options.dsn;
    if (!dsn?.trim()) {
        return;
    }

    sentryEnabled = true;

    Sentry.init({
        dsn: dsn.trim(),
        release: `${options.appVersion} (sdk: ${options.sdkVersion ?? 'unknown'})`,
        includeServerName: false,
        sendDefaultPii: false,
        beforeSend(event) {
            return scrubErrorEventForLocalPii(event);
        },
        beforeBreadcrumb(breadcrumb) {
            return scrubBreadcrumb(breadcrumb);
        },
        // Do not send console outputs to Sentry to avoid sending PII.
        integrations: (defaults) => {
            return defaults.filter((integration) => integration.name !== 'Console');
        },
    });
}

export function disableSentry() {
    sentryEnabled = false;
    void Sentry.close();
}

function scrubText(str: string): string {
    return maskEmails(scrubPathsInString(str));
}

function defineScrubbedProperty(target: object, key: string, value: unknown): void {
    Object.defineProperty(target, scrubText(key), {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

function scrubValue(
    value: unknown,
    ancestors = new WeakSet<object>(),
    clones = new WeakMap<object, unknown>(),
): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return scrubText(value);
    if (typeof value !== 'object') return value;
    if (ancestors.has(value)) return '[Circular]';
    if (clones.has(value)) return clones.get(value);

    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const out = value.map((item) => scrubValue(item, ancestors, clones));
            clones.set(value, out);
            return out;
        }
        if (value instanceof Error) {
            const scrubbed = new Error(scrubText(value.message));
            scrubbed.name = value.name;
            if (value.stack !== undefined) {
                scrubbed.stack = scrubText(value.stack);
            }
            if ('cause' in value && (value as { cause?: unknown }).cause !== undefined) {
                (scrubbed as { cause?: unknown }).cause = scrubValue((value as { cause?: unknown }).cause, ancestors, clones);
            }
            for (const [k, v] of Object.entries(value)) {
                if (k === 'message' || k === 'name' || k === 'stack' || k === 'cause') continue;
                if (typeof v === 'function') continue;
                defineScrubbedProperty(scrubbed, k, scrubValue(v, ancestors, clones));
            }
            clones.set(value, scrubbed);
            return scrubbed;
        }

        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (typeof v === 'function') continue;
            defineScrubbedProperty(out, k, scrubValue(v, ancestors, clones));
        }
        clones.set(value, out);
        return out;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Drops [sync] and INFO/DEBUG breadcrumbs (which carry local file decisions) and scrubs absolute/relative paths and
 * email addresses from every breadcrumb that stays (#187).
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
    if (breadcrumb.category === 'sync') {
        return null;
    }
    if (breadcrumb.level === 'debug' || breadcrumb.level === 'info') {
        return null;
    }
    const scrubbed: Breadcrumb = { ...breadcrumb };
    if (scrubbed.message !== undefined) {
        scrubbed.message = scrubText(scrubbed.message);
    }
    if (scrubbed.data !== undefined) {
        scrubbed.data = scrubValue(scrubbed.data) as Record<string, unknown>;
    }
    return scrubbed;
}

export function scrubErrorEventForLocalPii(event: ErrorEvent): ErrorEvent {
    if (event.message) {
        event.message = scrubText(event.message);
    }
    if (event.logentry?.message) {
        event.logentry.message = scrubText(event.logentry.message);
    }

    if (event.breadcrumbs) {
        const cleaned: Breadcrumb[] = [];
        for (const breadcrumb of event.breadcrumbs) {
            const scrubbed = scrubBreadcrumb(breadcrumb);
            if (scrubbed) {
                cleaned.push(scrubbed);
            }
        }
        event.breadcrumbs = cleaned;
    }

    const exceptions = event.exception?.values;
    if (exceptions) {
        for (const ex of exceptions) {
            if (ex.value) {
                ex.value = scrubText(ex.value);
            }
            const frames = ex.stacktrace?.frames;
            if (frames) {
                for (const frame of frames) {
                    scrubStackFrame(frame);
                }
            }
        }
    }

    const threads = event.threads?.values;
    if (threads) {
        for (const thread of threads) {
            const frames = thread.stacktrace?.frames;
            if (frames) {
                for (const frame of frames) {
                    scrubStackFrame(frame);
                }
            }
        }
    }

    return event;
}

function scrubStackFrame(frame: StackFrame): void {
    if (frame.filename) {
        frame.filename = scrubText(frame.filename);
    }
    if (frame.abs_path) {
        frame.abs_path = scrubText(frame.abs_path);
    }
    if (frame.context_line) {
        frame.context_line = scrubText(frame.context_line);
    }
    if (frame.pre_context?.length) {
        frame.pre_context = frame.pre_context.map(scrubText);
    }
    if (frame.post_context?.length) {
        frame.post_context = frame.post_context.map(scrubText);
    }
    if (frame.vars && typeof frame.vars === 'object') {
        for (const key of Object.keys(frame.vars)) {
            const v = frame.vars[key];
            if (typeof v === 'string') {
                frame.vars[key] = scrubText(v);
            }
        }
    }
}

/**
 * Redacts absolute and relative path-like spans (and full http(s)/file URLs) so directory layout and local file names
 * are not sent (#187).
 */
export function scrubPathsInString(str: string): string {
    return str
        .replace(/\bfile:\/\/\S+/gi, PATH_REDACT)
        .replace(/\bhttps?:\/\/\S+/gi, URL_REDACT)
        .replace(/\\{2}[^\s'")\]]+/g, PATH_REDACT)
        .replace(/\b[a-zA-Z]:[\\/][^\s'")\]]+/g, PATH_REDACT)
        .replace(RELATIVE_PATH_RE, PATH_REDACT)
        .replace(UNIX_ABS_PATH_RE, PATH_REDACT);
}

export function captureException(error: unknown) {
    if (!sentryEnabled) {
        return;
    }
    Sentry.captureException(error);
}

export function captureMessage(
    message: string,
    data: {
        level: Sentry.SeverityLevel;
        tags?: { [key: string]: string };
        extra?: { [key: string]: unknown };
    },
) {
    if (!sentryEnabled) {
        return;
    }
    Sentry.captureMessage(message, data);
}

export function addBreadcrumb(data: {
    message: string;
    level: Sentry.SeverityLevel;
    category: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data?: { [key: string]: any };
}) {
    if (!sentryEnabled) {
        return;
    }
    Sentry.addBreadcrumb(data);
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
    if (!sentryEnabled) {
        return;
    }
    await Sentry.flush(timeoutMs);
}
