import { describe, expect, test } from 'bun:test';

import { MemoryCache, type NodeEntity, NodeType } from '@protontech/drive-sdk';
import { NodesCache } from '@protontech/drive-sdk/internal/nodes/cache';

import { freshNode, nodeCacheKey } from '../src/sdk/freshNode';
import { makeMockNode } from './helpers/mockNodes';

describe('a node as Proton Drive has it now', () => {
    // An SDK update that keeps its nodes elsewhere would make every look answer from its copy, without a word
    test('is not the copy the SDK keeps: it is dropped first, by the key the SDK keeps it under', async () => {
        const cache = new MemoryCache<string>();
        const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
        const nodes = new NodesCache(logger, cache);
        const node = makeMockNode({ uid: 'vol~a', nameStr: 'a', type: NodeType.Folder });
        await nodes.setNode(node as never);
        expect((await nodes.getNode('vol~a')).uid).toBe('vol~a');
        const now: NodeEntity = { ...node, trashTime: new Date() };
        const sdk = {
            iterateNodes: async function* ([uid]: string[]) {
                yield await nodes.getNode(uid!).then((kept) => kept as unknown as NodeEntity, () => now);
            },
        };
        expect((await freshNode(sdk, cache, 'vol~a'))?.trashTime).toBeDefined();
        expect(nodeCacheKey('vol~a')).toBe('node-vol~a');
    });

    test('is null when Proton Drive has none, and an error stays one', async () => {
        const cache = { removeEntities: async () => {} };
        expect(await freshNode({ iterateNodes: async function* () { yield { missingUid: 'x' }; } }, cache, 'x')).toBeNull();
        const offline = freshNode({ iterateNodes: async function* () { throw new Error('offline'); } }, cache, 'x');
        await expect(offline).rejects.toThrow('offline');
    });
});
