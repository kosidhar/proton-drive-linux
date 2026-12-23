import { watch } from 'node:fs';
import { tmpdir } from 'node:os';

// Tests that need real folder watching wait here until this process has it (#766). The kernel lets a user's programs have
// 128 inotify instances together; a busy desktop uses most of them, and test files run side by side take one each. Bun
// keeps the one it got for as long as the process runs.
export async function fileWatchersReady(timeoutMs = 60_000): Promise<void> {
    for (const deadline = Date.now() + timeoutMs; ; await Bun.sleep(200)) {
        try {
            watch(tmpdir(), () => {}).close();
            return;
        } catch (error: unknown) {
            if (Date.now() > deadline) {
                throw new Error(`No file watcher free on this computer: ${error}`);
            }
        }
    }
}
