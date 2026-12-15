// The versions /api/status reports, so the app's About & help card can say when the daemon or the drive helper isn't
// the app's version: a mixed install, such as an AppImage next to an older package (#96).

/** Runs `<helper> --version` asynchronously: its output when it exits 0 within the timeout, else null (no such file,
 *  an older helper that rejects the flag, a hang). Never blocks daemon startup (#625). */
export async function runHelperVersion(helperPath: string, timeoutMs = 2000): Promise<string | null> {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
        proc = Bun.spawn([helperPath, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    } catch {
        return null;
    }
    const stdoutStream = typeof proc.stdout === 'object' && proc.stdout !== null ? proc.stdout : null;
    const reader = stdoutStream ? stdoutStream.getReader() : null;
    const readStdout = reader
        ? (async () => {
              const decoder = new TextDecoder();
              let text = '';
              try {
                  while (true) {
                      const { value, done } = await reader.read();
                      if (done) break;
                      if (value) text += decoder.decode(value, { stream: true });
                  }
                  text += decoder.decode();
              } catch {
                  return '';
              } finally {
                  reader.releaseLock();
              }
              return text;
          })()
        : Promise.resolve('');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
            try {
                proc.kill('SIGKILL');
            } catch {}
            void reader?.cancel().catch(() => {});
            resolve('timeout');
        }, timeoutMs);
    });
    try {
        const result = await Promise.race([
            Promise.all([proc.exited, readStdout]).then(([exitCode, stdout]) => (exitCode === 0 ? stdout : null)),
            timeout,
        ]);
        return result === 'timeout' ? null : result;
    } catch {
        return null;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/** The helper's version, from its `protondrive-vfs X.Y.Z` line; null without a helper or a line. */
export async function helperVersion(
    helperPath: string | null,
    run: (path: string) => Promise<string | null> = runHelperVersion,
): Promise<string | null> {
    if (!helperPath) return null;
    const output = await run(helperPath).catch(() => null);
    return output?.match(/^protondrive-vfs (\S+)$/m)?.[1] ?? null;
}

/** Starts a single async probe for the helper's version without blocking startup (#625). */
export function startHelperVersionProbe(
    helperPath: string | null,
    run: (path: string) => Promise<string | null> = runHelperVersion,
): { current(): string | null; ready: Promise<string | null> } {
    let value: string | null = null;
    const ready = helperVersion(helperPath, run).then((v) => {
        value = v;
        return v;
    });
    return {
        current: () => value,
        ready,
    };
}
