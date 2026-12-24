import { APP_PACKAGE_VERSION } from '../version';
import { runHelperVersion as defaultRunHelperVersion, startHelperVersionProbe } from './versionInfo';

export type StatusRouteDeps = {
    helperPath: string | null;
    runHelperVersion?: (path: string) => Promise<string | null>;
    logDir: string;
    appVersion: string | undefined;
    sdkVersion: string | undefined;
    disclosure: string;
    getEngineStatus: () => Record<string, unknown>;
    getVfsStatus: () => unknown;
    getBackingDir?: () => string | undefined; // where the virtual drive keeps the files, while it is on (#685)
    defaultBackingDir?: string; // where it does unless another folder was chosen
    // The folders backed up under this computer (#514)
    getBackups?: () => unknown[];
    getComputer?: () => string | null; // this computer's name among Proton Drive's Computers
    getVirtualDriveWanted: () => boolean;
    getAccount: () => Promise<unknown>;
    getSessionFields: () => Record<string, unknown>;
    getSystemdStatus: () => Promise<unknown>;
};

/** GET /api/status handler (#96, #625): probes the helper's version once asynchronously at start so neither daemon
 *  startup nor status requests ever block on a hung helper. */
export function createStatusRoute(deps: StatusRouteDeps): {
    handle(): Promise<Response>;
    helperVersionReady: Promise<string | null>;
} {
    const helperProbe = startHelperVersionProbe(deps.helperPath, deps.runHelperVersion ?? defaultRunHelperVersion);
    return {
        helperVersionReady: helperProbe.ready,
        async handle(): Promise<Response> {
            const [account, systemd] = await Promise.all([deps.getAccount(), deps.getSystemdStatus()]);
            return Response.json({
                ...deps.getEngineStatus(),
                backups: deps.getBackups?.() ?? [],
                computer: deps.getComputer?.() ?? null,
                vfs: deps.getVfsStatus(),
                backingDir: deps.getBackingDir?.(),
                defaultBackingDir: deps.defaultBackingDir,
                virtualDriveWanted: deps.getVirtualDriveWanted(),
                account,
                ...deps.getSessionFields(),
                appVersion: deps.appVersion,
                sdkVersion: deps.sdkVersion,
                disclosure: deps.disclosure,
                // This build's version, the helper's, and where the logs are, for About & help (#96)
                version: APP_PACKAGE_VERSION,
                helperVersion: helperProbe.current(),
                logDir: deps.logDir,
                systemd,
            });
        },
    };
}
