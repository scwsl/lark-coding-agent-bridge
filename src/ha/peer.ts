import type { TermStatus } from './board';

/**
 * The direct link between the two machines: faster than the board and the
 * way state is handed over, but never what decides who is on duty. The
 * primary always calls, the standby answers (see peer-link.ts).
 */
export type HaPhase =
  | 'starting'
  /** On duty. */
  | 'on'
  /** Was on duty, the lease ran out, trying to win it back. */
  | 'suspended'
  /** On duty, but finishing up to hand over. */
  | 'handing-over'
  /** Not on duty; watching the one that is. */
  | 'watching';

export interface BeatRequest {
  from: string;
  /** The term the caller holds. */
  epoch: number;
  /** Its last renewal on the board: seeing that one there later is no news. */
  beat: number;
}

export interface BeatReply {
  /** The promise of rule 5: "I am not trying, and will not for `takeoverMs`". */
  granted: boolean;
  /** Highest term this machine knows of. */
  epoch: number;
  holder?: string;
  phase: HaPhase;
  /** Whether it could do the work if it had to. */
  fit: boolean;
  /** Why not. */
  unfit?: string;
}

export interface PeerStatus {
  machine: string;
  phase: HaPhase;
  epoch: number;
  holder?: string;
  status?: TermStatus;
  /** Turns in progress and messages waiting, while on duty. */
  active: number;
  waiting: number;
  /** Set while finishing up for a hand-over: when that began. */
  handingOverSince?: number;
  /** Someone on this machine asked for duty to go back to the primary. */
  wantsReturn?: boolean;
  fit: boolean;
  version: string;
}

export interface PeerClient {
  /** Rejects when the machine could not be reached or did not answer in time. */
  beat(request: BeatRequest): Promise<BeatReply>;
  status(): Promise<PeerStatus>;
  /** Ask the machine on duty to finish up and release its term. */
  requestHandover(request: { from: string; epoch: number; reason: string }): Promise<PeerStatus>;
  /** Tell the waiting machine that the term was released and its copy of the state is complete. */
  offer(request: { from: string; epoch: number; reason: string }): Promise<PeerStatus>;
}
