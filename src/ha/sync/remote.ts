import { callPeer, sendToPeer, streamFromPeer, type PeerIntakes, type PeerRoutes } from '../peer-link';
import { RefusedError, type SyncSide, type Taken, type TreeQuestion, type Wanted } from './side';
import type { Entry } from './tree';

/** Going through a big tree for the first time takes a while. */
const LOOK_TIMEOUT_MS = 120_000;
/** Fingerprints of files of hundreds of MB. */
const HASH_TIMEOUT_MS = 120_000;

/** The other machine's files, by way of the tunnel. */
export function remoteSide(socketPath: string): SyncSide {
  return {
    look: (questions) => callPeer(socketPath, 'sync/look', { questions }, LOOK_TIMEOUT_MS),
    give: (wanted) => streamFromPeer(socketPath, 'sync/give', { wanted }),
    take: async (stream, together = false) =>
      (await sendToPeer<{ taken: Taken[] }>(socketPath, `sync/take${together ? '?together' : ''}`, stream)).taken,
    hash: async (path, bytes) => (await callPeer<{ hash: string }>(socketPath, 'sync/hash', { path, bytes }, HASH_TIMEOUT_MS)).hash,
    touch: async (path, entry) => void (await callPeer(socketPath, 'sync/touch', { path, entry }).catch(refused)),
    discard: async (paths, seen) => void (await callPeer(socketPath, 'sync/discard', { paths, seen }, LOOK_TIMEOUT_MS).catch(refused)),
  };
}

/** The same error as if it had happened here. */
function refused(err: Error): never {
  const [problem, path] = err.message.split(': ');
  if (problem === 'changed' || problem === 'in-use') throw new RefusedError(problem, path ?? '');
  throw err;
}

/** The answering half: this machine's files, for the other one. */
export function sideRoutes(side: SyncSide): { routes: PeerRoutes; intakes: PeerIntakes } {
  return {
    routes: {
      'sync/look': ({ questions }) => side.look(questions as TreeQuestion[]),
      'sync/give': ({ wanted }) => side.give(wanted as Wanted[]),
      'sync/hash': async ({ path, bytes }) => ({ hash: await side.hash(path as string, bytes as number | undefined) }),
      'sync/touch': ({ path, entry }) => side.touch(path as string, entry as Entry),
      'sync/discard': ({ paths, seen }) => side.discard(paths as string[], seen as Array<Entry | null> | undefined),
    },
    intakes: {
      'sync/take': async (body, query) => ({ taken: await side.take(body, query.has('together')) }),
    },
  };
}
