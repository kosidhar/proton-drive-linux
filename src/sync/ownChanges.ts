// What this computer itself changed in Proton Drive in the last few minutes (#567). Right after a change, Proton's
// servers can still answer, for a few seconds, with the state from before it. A pass that lists a folder in that moment
// must not take that older state for a change made elsewhere: download a version this computer has since replaced over
// the newer one, or bring back an item it has just put in the Proton Drive trash. For OWN_CHANGE_WINDOW_MS after the
// change, such an answer is taken for a late one, and the item is left as it is until a later look. After that, it is
// taken at its word: an older version restored elsewhere on purpose still comes down, only later.

/** How long after its own change this computer takes an answer from before it for a late one. */
export const OWN_CHANGE_WINDOW_MS = 10 * 60_000;

// A version of a cloud file, as its active revision claims it: its SHA1 (null when the uploader gave none), modified
// time and size
export interface CloudVersion {
    sha1: string | null;
    mtimeMs: number;
    size: number;
}

// Whether the cloud's file has changed since a version of it seen before: what the drive showed (an edit baseline), or
// what a record says it held. Two checksums decide it alone. A missing checksum never makes it the same (#24): then the
// checksums, the time and the size must all match.
export function cloudChangedSince(seen: CloudVersion, now: CloudVersion): boolean {
    if (seen.sha1 !== null && now.sha1 !== null) {
        return now.sha1 !== seen.sha1;
    }
    return now.sha1 !== seen.sha1 || now.mtimeMs !== seen.mtimeMs || now.size !== seen.size;
}

// A version no longer current, or one the user restored. Its time is null when its uploader gave none: Proton Drive tells
// one of its own then, which a restore changes, so it is told by the rest
export type PastVersion = Omit<CloudVersion, 'mtimeMs'> & { mtimeMs: number | null };

function sameVersion(a: PastVersion, b: PastVersion): boolean {
    const timed = a.mtimeMs !== null && b.mtimeMs !== null;
    return !cloudChangedSince({ ...a, mtimeMs: timed ? a.mtimeMs! : 0 }, { ...b, mtimeMs: timed ? b.mtimeMs! : 0 });
}

export class RecentOwnChanges {
    // By node: the versions its record held until this computer replaced them (by an upload or a download), and when
    private readonly superseded = new Map<string, Array<{ version: PastVersion; at: number }>>();
    // By node: the version the user last restored, the others there were then, and when, until this computer has it or a
    // newer one
    private readonly restored = new Map<string, { version: PastVersion; others: PastVersion[]; at: number }>();
    // Nodes this computer put in the Proton Drive trash, and when
    private readonly trashed = new Map<string, number>();

    // A monotonic clock: a step of the wall clock (an NTP correction at boot, say) neither stretches nor ends the window
    constructor(private readonly now: () => number = () => performance.now()) {}

    // A node's record moved on from `was` to `is`: an answer with `was` from now on is a late one, for a while
    noteRecorded(nodeUid: string, was: CloudVersion, is: CloudVersion): void {
        this.prune();
        const restored = this.restored.get(nodeUid);
        if (restored && !sameVersion(restored.version, is) && restored.others.some((other) => sameVersion(other, is))) {
            // A download from before the restore, recorded only now: the version restored is still to come
            if (sameVersion(restored.version, was)) {
                return;
            }
        } else {
            this.endRestored(nodeUid, is); // It came, or one made since did
        }
        if (!cloudChangedSince(was, is)) {
            return;
        }
        const versions = this.superseded.get(nodeUid) ?? [];
        versions.push({ version: was, at: this.now() });
        this.superseded.set(nodeUid, versions);
    }

    // Whether Proton Drive answering with this version of the node is, for now, a late answer: one its record held
    // before this computer replaced it, within the window
    isLateVersion(nodeUid: string, version: CloudVersion): boolean {
        this.prune();
        return (this.superseded.get(nodeUid) ?? []).some((seen) => sameVersion(seen.version, version));
    }

    // The user made this version the current one again, from here (#733), with these others there: Proton Drive answering
    // with it is no late answer, and with one of them is one
    noteRestored(nodeUid: string, version: PastVersion, others: PastVersion[]): void {
        this.endRestored(nodeUid, version);
        const at = this.now();
        this.restored.set(nodeUid, { version, others, at });
        // It replaces every other version there was, those that never came down here too
        const replaced = [...(this.superseded.get(nodeUid) ?? []), ...others.map((other) => ({ version: other, at }))];
        this.superseded.set(
            nodeUid,
            replaced.filter((seen) => !sameVersion(seen.version, version)),
        );
    }

    // This computer uploaded a new version of the node
    noteUploaded(nodeUid: string, is: CloudVersion): void {
        this.endRestored(nodeUid, is);
    }

    // The version the user restored before is replaced by `is`, whether or not it ever came down here: an answer with it
    // from now on is a late one too
    private endRestored(nodeUid: string, is: PastVersion): void {
        this.prune();
        const restored = this.restored.get(nodeUid);
        if (restored && !sameVersion(restored.version, is)) {
            this.superseded.set(nodeUid, [...(this.superseded.get(nodeUid) ?? []), { version: restored.version, at: this.now() }]);
        }
        this.restored.delete(nodeUid);
    }

    noteTrashed(nodeUid: string): void {
        this.prune();
        this.trashed.set(nodeUid, this.now());
    }

    // Whether this computer put the node in the Proton Drive trash within the window: listed as live, it is a late answer
    trashedRecently(nodeUid: string): boolean {
        this.prune();
        return this.trashed.has(nodeUid);
    }

    private prune(): void {
        const since = this.now() - OWN_CHANGE_WINDOW_MS;
        for (const [uid, versions] of this.superseded) {
            const kept = versions.filter((v) => v.at > since);
            if (kept.length === 0) {
                this.superseded.delete(uid);
            } else if (kept.length !== versions.length) {
                this.superseded.set(uid, kept);
            }
        }
        for (const [uid, { at }] of this.restored) {
            if (at <= since) {
                this.restored.delete(uid);
            }
        }
        for (const [uid, at] of this.trashed) {
            if (at <= since) {
                this.trashed.delete(uid);
            }
        }
    }
}
