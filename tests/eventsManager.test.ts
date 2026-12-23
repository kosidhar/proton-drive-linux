import { describe, expect, test } from 'bun:test';

import { Manager } from '../src/sdk/events/manager';

// Several synced folders' engines subscribe to the same cloud volume as they start (#716)
describe('event subscriptions', () => {
    const setup = async () => {
        const made: string[] = [];
        let fail = false;
        const subscription = { getLatestEventId: () => 'e1', dispose: () => {} };
        const subscribe = async (scope: string) => {
            await Bun.sleep(5);
            if (fail) throw new Error('offline');
            made.push(scope);
            return subscription;
        };
        const sdk = { subscribeToTreeEvents: subscribe, subscribeToDriveEvents: () => subscribe('core') };
        const provider = {
            canListenForEvents: () => true,
            getInitialSubscriptionScopeIds: () => [],
            setLatestEventId: async () => {},
            removeScope: async () => {},
            clear: async () => {},
        };
        const logger = { debug() {}, info() {}, warn() {}, error() {} };
        const manager = await Manager.create(logger as never, sdk as never, sdk as never, provider as never, false);
        return { manager, made, failing: (on: boolean) => void (fail = on) };
    };

    test('asked for at once by several, a scope is subscribed to once, so no event is handled twice', async () => {
        const { manager, made } = await setup();
        await Promise.all([
            ...['v1', 'v1', 'v1', 'v2'].map((scope) => manager.subscribeDriveScope(scope)),
            manager.startSubscriptions(),
            manager.startSubscriptions(),
        ]);
        await manager.subscribeDriveScope('v1');
        expect(made.sort()).toEqual(['core', 'v1', 'v2']);
    });

    test('one that failed is tried again when next asked for', async () => {
        const { manager, made, failing } = await setup();
        failing(true);
        const both = await Promise.allSettled([manager.subscribeDriveScope('v1'), manager.subscribeDriveScope('v1')]);
        expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
        failing(false);
        await manager.subscribeDriveScope('v1');
        expect(made).toEqual(['v1']);
    });
});
