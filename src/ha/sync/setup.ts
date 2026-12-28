import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { AppPaths } from '../../config/app-paths';
import { log } from '../../core/logger';
import type { PeerAddress } from '../config';
import { haPeerSocketPath, haSocketPath, socketTunnel } from '../pair';
import { callPeer, type PeerIntakes, type PeerRoutes, type Tunnel } from '../peer-link';
import type { StateCopy } from '../service';
import { CONFLICTS, SyncEngine, type SyncIntervals } from './engine';
import { SyncMark } from './mark';
import { remoteSide, sideRoutes } from './remote';
import { LocalSide, TRASH } from './side';
import { sweepDated } from './sweep';
import { bridgeTrees, loadSyncList } from './trees';

const SWEEP_MS = 6 * 3_600_000;

export interface FileSyncOptions {
  appPaths: Pick<AppPaths, 'rootDir' | 'profileDir' | 'mediaDir' | 'kickoffDir' | 'configFile'>;
  /** The standby's address: this is the primary, which does the work. */
  peer?: PeerAddress;
  home?: string;
  intervals?: Partial<SyncIntervals>;
  /** Whether the bridge's own files may be changed by the other machine: while it does not run here. */
  mayReceive: () => boolean;
}

/** This machine's half of keeping the files of both the same. */
export class FileSync {
  readonly mark: SyncMark;
  /** Only on the primary. */
  readonly engine: SyncEngine | undefined;
  /** Files have their own connection, so that they never hold up the state or the heartbeat. */
  readonly tunnel: Tunnel | undefined;
  /** What the standby answers. */
  readonly routes: PeerRoutes;
  readonly intakes: PeerIntakes;
  private readonly home: string;
  private readonly here: LocalSide;
  private sweeping: NodeJS.Timeout | undefined;

  static async create(opts: FileSyncOptions): Promise<FileSync> {
    const { appPaths, peer, home = homedir() } = opts;
    return new FileSync(opts, peer ? [...bridgeTrees(appPaths, home), ...(await loadSyncList(appPaths.rootDir))] : []);
  }

  private constructor(opts: FileSyncOptions, trees: ConstructorParameters<typeof SyncEngine>[0]['trees']) {
    const { appPaths, peer, intervals, mayReceive, home = homedir() } = opts;
    const { rootDir } = appPaths;
    this.home = home;
    this.mark = new SyncMark(join(rootDir, 'ha-synced.json'));

    // On the primary, files that are not the bridge's own may change at any time. The standby takes what it is given or nothing.
    const [inProfile, inMedia, inKickoffs] = [appPaths.profileDir, appPaths.mediaDir, appPaths.kickoffDir].map((dir) => `${relative(home, dir)}/`);
    const configFile = relative(home, appPaths.configFile);
    const own = (path: string): boolean => path === configFile || (path.startsWith(inProfile!) && !path.startsWith(inMedia!) && !path.startsWith(inKickoffs!));
    this.here = new LocalSide(home, (path) => mayReceive() || (peer !== undefined && path !== undefined && !own(path)));

    if (!peer) {
      const { routes, intakes } = sideRoutes(this.here);
      this.routes = { ...routes, 'sync/mark': ({ at, ready, old }) => this.mark.set(Number(at), ready === true, typeof old === 'number' ? old : undefined) };
      this.intakes = intakes;
      return;
    }
    this.routes = {};
    this.intakes = {};
    const [direct, bulk] = [haPeerSocketPath(rootDir), haPeerSocketPath(rootDir, 'ha-bulk')];
    this.tunnel = socketTunnel(peer, bulk, haSocketPath(rootDir));
    this.engine = new SyncEngine({
      here: this.here,
      there: remoteSide(direct),
      thereForFiles: remoteSide(bulk),
      trees,
      dir: join(rootDir, 'ha-sync'),
      onDuty: () => !mayReceive(),
      mark: async (at, ready, old) => {
        await this.mark.set(at, ready, old);
        await callPeer(direct, 'sync/mark', { at, ready, old });
      },
      ...(this.mark.at === undefined ? {} : { markedAt: this.mark.at }),
      ...(intervals ? { intervals } : {}),
      log: (level, event, fields) => log[level]('ha-sync', event, fields),
    });
  }

  /** As changing over needs it (service.ts). The standby has nothing to do: the primary fetches and delivers. */
  get copy(): StateCopy {
    return (
      this.engine ?? {
        fetch: async () => {},
        deliver: async () => {},
        completeAt: () => this.mark.at,
        takeConflicts: () => [],
      }
    );
  }

  status(): unknown {
    return this.engine?.status() ?? { completeAt: this.mark.at, ready: this.mark.ready, ...(this.mark.old === undefined ? {} : { old: this.mark.old }) };
  }

  async start(): Promise<void> {
    await this.tunnel?.start();
    this.engine?.start();
    this.sweeping = setInterval(() => void this.sweep().catch(log.swallow('ha-sync', 'sweep-failed')), SWEEP_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.sweeping);
    await this.engine?.stop();
    await this.tunnel?.stop();
    this.here.close();
  }

  private async sweep(): Promise<void> {
    for (const dir of [TRASH, CONFLICTS]) {
      const days = await sweepDated(join(this.home, dir));
      if (days.length > 0) log.info('ha-sync', 'swept', { dir, days });
    }
  }
}
