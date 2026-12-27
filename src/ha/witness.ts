/**
 * Second place for signs of life: reactions on one fixed message. Used only
 * while the board cannot be written (Base down, IM up) and the direct link is
 * gone too — otherwise a Base outage alone would stop the bot. It never
 * decides a term; it only keeps the current one alive.
 */
export interface Witness {
  /**
   * What the message shows now, comparable between two looks. `gone` when the
   * message does not exist (then nobody can renew there either). Rejects when
   * it could not be read: silence must not be concluded from a failed read.
   */
  read(): Promise<string>;
  /** Leaves a new sign of life. */
  touch(): Promise<void>;
}

export const WITNESS_GONE = 'gone';
