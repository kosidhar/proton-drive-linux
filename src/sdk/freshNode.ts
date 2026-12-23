import type { MaybeMissingNode, NodeEntity } from '@protontech/drive-sdk';

// The key the SDK keeps a node under in its entities cache (vendor/sdk: internal/nodes/cache.ts; freshNode.test.ts
// checks that it is still that)
export const nodeCacheKey = (uid: string) => `node-${uid}`;

// A node as Proton Drive has it now; null when it has none. The SDK answers from its own copy until an event says it
// changed, and a folder's delete can be told of after those of what was in it: its copy is dropped first, so that it asks.
export async function freshNode(
    sdk: { iterateNodes(uids: string[]): AsyncIterable<MaybeMissingNode> },
    cache: { removeEntities(keys: string[]): Promise<void> },
    uid: string,
): Promise<NodeEntity | null> {
    await cache.removeEntities([nodeCacheKey(uid)]);
    for await (const node of sdk.iterateNodes([uid])) {
        if (!('missingUid' in node)) {
            return node;
        }
    }
    return null;
}
