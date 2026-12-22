import { NodeEntity } from '@protontech/drive-sdk';

export function findName(nodes: NodeEntity[], uid: string): string {
    for (const node of nodes) {
        if (node.uid === uid) {
            return getName(node);
        }
    }
    return uid;
}

export function getName(node: NodeEntity): string {
    const name = node.name.ok ? node.name.value : '';
    return name.length > 0 ? name : node.uid;
}

export function getClaimedSize(node: NodeEntity): number | undefined {
    return node.activeRevision?.claimedSize;
}

// Why a name from Proton Drive can't be the name of a file or folder on this computer, or null when it can (#536). Names
// are encrypted, so Proton's servers can't check them, and the SDK checks only their length: anyone who can edit a
// folder the user shares can give an item any name, `..` or `../../.config/autostart/x.desktop` included. A name that is
// empty, `.` or `..`, or holds a `/` or a NUL, would name another place than an item in its folder, and one over 255
// bytes can't be a name here at all: such a node is never turned into a path (see syncableName).
export function remoteNameProblem(name: string): string | null {
    if (name === '') {
        return 'it is empty';
    }
    if (name === '.' || name === '..') {
        return `it is ${name}`;
    }
    if (name.includes('/')) {
        return 'it holds a /';
    }
    if (name.includes('\0')) {
        return 'it holds a NUL character';
    }
    // Linux names are at most 255 bytes; the SDK allows 255 characters, which in UTF-8 can be up to four times that.
    // Following a rename to such a name fails, and that failure must not read as the item being gone (it would delete
    // the local copy), so the node is left out like any other name that can't be one here
    if (Buffer.byteLength(name, 'utf8') > MAX_LOCAL_NAME_BYTES) {
        return `it is longer than ${MAX_LOCAL_NAME_BYTES} bytes`;
    }
    return null;
}

/** The longest name a file or folder can have on Linux (NAME_MAX), in bytes. */
export const MAX_LOCAL_NAME_BYTES = 255;

// Why a node can't be a file or folder on this computer under its name, or null when it can: its name couldn't be
// decrypted (the SDK then has no name, and getName shows the uid, which is no name of the item's), or see
// remoteNameProblem. A name that fails to decrypt for a while must never read as a rename to its uid, here or anywhere
// else (#697).
export function nodeNameProblem(node: NodeEntity): string | null {
    if (!node.name.ok) {
        return "it can't be decrypted";
    }
    return remoteNameProblem(node.name.value);
}

// The name a node has as a file or folder on this computer, or null when it can't have one (see nodeNameProblem): it
// is then left out of everything synced, listed or downloaded, with its whole subtree.
export function syncableName(node: NodeEntity): string | null {
    return nodeNameProblem(node) === null ? getName(node) : null;
}

// A control character, or a mark that reverses the order text is shown in or breaks a line or paragraph: what a name
// from Proton Drive, someone else's text, may not bring into a terminal or a log line as it is (#544)
const CONTROLS = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

// Text with those written as escapes (\n, \r, \x1b, \u202e): a name can't start a line, move the cursor or reorder what
// is shown after it. A tab stays.
export function escapeControls(text: string): string {
    return text.replace(CONTROLS, (c) => {
        const code = c.charCodeAt(0);
        if (code === 0x0a) return '\\n';
        if (code === 0x0d) return '\\r';
        return code < 0x100 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    });
}

// Text for the CLI to print: escaped when the output is a terminal, which would act on the escapes, as it is otherwise
// (a pipe or a file gets the names as they are)
export function forTerminal(text: string, stream: { isTTY?: boolean } = process.stdout): string {
    return stream.isTTY ? escapeControls(text) : text;
}

// A name from Proton Drive as it may be written in a log or a message: JSON, which escapes quotes, backslashes and
// control characters, with the marks that reverse the order text is shown in, and the line and paragraph separators,
// escaped too. The name is someone else's text (#536).
export function quotedName(name: string): string {
    return JSON.stringify(name).replace(
        /[\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}
