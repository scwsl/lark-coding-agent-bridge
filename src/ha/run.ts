import { leaveOutAccounts } from '../agent/account';
import type { AppPaths } from '../config/app-paths';
import type { ProfileConfig } from '../config/profile-schema';
import type { AppConfig } from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import type { ClaudeElsewhere } from '../agent/claude/elsewhere';
import { installElsewhere } from '../runtime/agent-runtime';
import { installDuty, type StopMode } from '../runtime/duty';
import type { HaConfig } from './config';
import type { HaIntervals } from './controller';
import { DutyFile } from './duty-file';
import { FeishuApi } from './feishu';
import { Freezer } from './freeze';
import { Health } from './health';
import type { HaTimings } from './lease';
import { Notices } from './notices';
import { Pair } from './pair';
import type { PeerRoutes } from './peer-link';
import { PeerWatch } from './peer-watch';
import { Placements, placementsPath, Staying } from './runs/placing';
import { hostRuns, placeRuns, type RunTimes } from './runs/setup';
import { BridgeDuty } from './service';
import type { SyncIntervals } from './sync/engine';
import { FileSync } from './sync/setup';
import { DutyTasks, LaunchdTasks, runningLaunchdTasks, taskStartsDir } from './tasks';

/** Behind by more than this, the primary first catches up and only then asks for duty back. */
const BEHIND_MS = 90_000;

/** The Supervisor, as far as the pair is concerned. */
export interface PairHost {
  startProfile(profile: string): Promise<void>;
  shutdown(mode?: StopMode): Promise<void>;
  activity(): { active: number; waiting: number };
  channelFor(profile: string): { getConnectionStatus?(): { state: string } | undefined } | undefined;
}

export interface PairSetup {
  cfg: AppConfig;
  profileConfig: ProfileConfig;
  appPaths: AppPaths;
  version: string;
}

/** What a rehearsal replaces (`ha drill`, tests). The rest is the real thing, put together the same way. */
export interface PairStage {
  api?: FeishuApi;
  /** Taken for the home directory: everything that is kept the same lies below it. */
  home?: string;
  /** Gets what the owner would be told. */
  say?: (text: string) => void;
  /** More questions to answer. */
  routes?: PeerRoutes;
  pace?: { tickMs?: number; timings?: HaTimings; intervals?: Partial<HaIntervals>; sync?: Partial<SyncIntervals>; runs?: RunTimes };
}

/**
 * One machine of a pair: puts the parts in `src/ha/` together and starts
 * them. From here on the host is started and stopped by whoever is on duty,
 * not by the caller, who only gets to end it all.
 */
export async function runPair(
  config: HaConfig,
  host: PairHost,
  { cfg, profileConfig, appPaths, version }: PairSetup,
  { say, home, routes, ...stage }: PairStage = {},
): Promise<{ pair: Pair; elsewhere: ClaudeElsewhere; stop(): Promise<void> }> {
  const { rootDir, profile, profileDir } = appPaths;
  const { sync: syncPace, runs: runTimes, ...pace } = stage.pace ?? {};
  const api =
    stage.api ??
    new FeishuApi({
      tenant: cfg.accounts.app.tenant,
      appId: cfg.accounts.app.id,
      secret: () => resolveAppSecret(cfg, appPaths),
    });
  const notices: Pick<Notices, 'send'> = say
    ? { send: async (text) => say(text) }
    : new Notices({
        api,
        ...(config.owner ? { owner: config.owner } : {}),
        ...(config.journal ? { journal: config.journal } : {}),
      });
  leaveOutAccounts(profileConfig, profileDir, config.limits?.accounts ?? []);

  const sync = await FileSync.create({
    appPaths,
    ...(config.peer ? { peer: config.peer } : {}),
    ...(home ? { home } : {}),
    ...(syncPace ? { intervals: syncPace } : {}),
    mayReceive: () => pair.controller.mayReceive(),
  });
  const { engine, mark } = sync;
  const health = new Health({
    reachable: () => api.reachable(),
    connected: () => {
      const channel = host.channelFor(profile);
      return channel ? channel.getConnectionStatus?.()?.state === 'connected' : undefined;
    },
    ...(config.probe ? { probe: config.probe } : {}),
    blocked: () => {
      if (!engine) return mark.ready ? undefined : '数据还没有完整同步过';
      const behind = pair.controller.peerServes() && (engine.status().fetchedAt ?? 0) < Date.now() - BEHIND_MS;
      return behind ? '从机上的改动还没取完' : undefined;
    },
    dir: rootDir,
  });
  const { machine, repos = [] } = config;
  const times = runTimes ? { times: runTimes } : {};
  const placed =
    engine && config.runs
      ? placeRuns({ rules: config.runs, repos, appPaths, engine, active: () => host.activity().active, ...(home ? { home } : {}), ...times })
      : undefined;
  const hosted =
    config.role === 'standby'
      ? hostRuns({
          appPaths,
          profileConfig,
          repos,
          ...(config.limits?.note ? { note: config.limits.note } : {}),
          why: () => {
            if (!pair.controller.mayReceive()) return '从机在当班';
            const { ok, reason } = health.current();
            return ok ? undefined : (reason ?? '从机状态不正常');
          },
          full: () => health.crowded(),
          ...times,
        })
      : undefined;
  const startsDir = taskStartsDir(rootDir);
  const pair: Pair = new Pair({
    config,
    api,
    service: new BridgeDuty({
      host,
      profile,
      profileDir,
      role: config.role,
      freezer: new Freezer(
        () => [pair.tunnel?.pid, sync.tunnel?.pid],
        () => (config.role === 'primary' ? runningLaunchdTasks(startsDir, machine) : []),
      ),
      health,
      notices,
      copy: sync.copy,
      extras: [
        ...(config.role === 'primary' ? [new LaunchdTasks(startsDir, machine)] : []),
        ...(config.tasks ? [new DutyTasks({ listPath: config.tasks, startsDir, machine })] : []),
      ],
      ...(hosted ? { hosted } : {}),
    }),
    rootDir,
    version,
    routes: {
      ...sync.routes,
      ...hosted?.routes,
      details: () => ({
        ...pair.controller.status(),
        ...pair.controller.details(),
        sync: sync.status(),
        ...(hosted ? { placed: hosted.count } : {}),
        ...(placed ? { runs: { there: placed.sent.count, why: placed.sent.why() } } : {}),
      }),
      ...routes,
    },
    intakes: sync.intakes,
    ...pace,
  });

  installDuty(pair.controller);
  const standby = config.role === 'standby' ? { ...(config.limits?.note ? { note: config.limits.note } : {}) } : undefined;
  const elsewhere = placed?.placing ?? new Staying(new Placements(placementsPath(profileDir)), standby);
  installElsewhere(elsewhere);
  health.start();
  await pair.start();
  await sync.start();
  placed?.sent.start();
  const watch = new PeerWatch({
    trouble: () => pair.controller.peerTrouble(),
    relevant: () => config.role === 'primary' && pair.controller.phase === 'on',
    send: (text) => void notices.send(text),
  });
  const watching = setInterval(() => watch.tick(), 30_000);
  const dutyFile = new DutyFile(rootDir, machine, () => pair.controller.remainingMs());
  dutyFile.tick();
  const telling = setInterval(() => dutyFile.tick(), 1_000);

  return {
    pair,
    elsewhere,
    async stop() {
      clearInterval(watching);
      clearInterval(telling);
      await hosted?.close('从机上的 bridge 在重启');
      hosted?.stopTimer();
      // Stops the bridge, keeps the term: a restart takes it up again. The gate stays shut.
      await pair.stop();
      placed?.sent.stop();
      await sync.stop();
      health.stop();
    },
  };
}
