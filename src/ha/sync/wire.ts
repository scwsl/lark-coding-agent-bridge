import { Readable } from 'node:stream';
import type { Entry } from './tree';

/** What comes before the content of a file. */
export interface PieceHeader {
  path: string;
  /** The file as it was when it was opened for this. `null`: it is not there. */
  entry: Entry | null;
  /** It is there, but cannot be read. */
  problem?: string;
  /** Only what follows these bytes is sent, … */
  from?: number;
  /** …for a file that has the same last bytes before them ({@link SyncSide.take}). */
  tail?: string;
  /** Only to be put in the place of this; `null`: of nothing. */
  over?: Entry | null;
}

export interface Piece extends PieceHeader {
  body?: AsyncIterable<Buffer>;
}

/**
 * Any number of files in one stream: over a line with 200 ms there and back,
 * thousands of small ones cannot go one by one. Per file a line of JSON, then
 * chunks with their length before them, an empty one ending it.
 */
export function pack(pieces: AsyncIterable<Piece>): Readable {
  const length = (bytes: number): Buffer => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(bytes);
    return head;
  };
  return Readable.from(
    (async function* () {
      for await (const { body, ...header } of pieces) {
        yield Buffer.from(`${JSON.stringify(header)}\n`);
        if (body) {
          for await (const chunk of body) {
            if (chunk.length === 0) continue;
            yield length(chunk.length);
            yield chunk;
          }
        }
        yield length(0);
      }
      // Otherwise a cut connection would look like the end.
      yield Buffer.from('\n');
    })(),
    { objectMode: false },
  );
}

/** Calls `take` for one file after the other. Rejects when the stream ends early or `take` does. */
export async function unpack(stream: Readable, take: (header: PieceHeader, body: AsyncIterable<Buffer>) => Promise<void>): Promise<void> {
  const bytes = new ByteReader(stream);
  for (;;) {
    const line = await bytes.line();
    if (!line) return;
    let ended = false;
    let left = 0;
    async function* body(): AsyncGenerator<Buffer> {
      while (!ended) {
        if (left === 0) left = (await bytes.exactly(4)).readUInt32BE();
        if (left === 0) {
          ended = true;
          return;
        }
        const chunk = await bytes.some(left);
        left -= chunk.length;
        yield chunk;
      }
    }
    await take(JSON.parse(line) as PieceHeader, body());
    // Whatever was not read, so that the next file starts where it should.
    for await (const _ of body());
  }
}

/** The whole content of the only file in a stream. */
export async function single(stream: Readable): Promise<{ entry: Entry | null; data: Buffer }> {
  let entry: Entry | null = null;
  const chunks: Buffer[] = [];
  try {
    await unpack(stream, async (header, body) => {
      entry = header.entry;
      for await (const chunk of body) chunks.push(chunk);
    });
  } finally {
    stream.destroy();
  }
  return { entry, data: Buffer.concat(chunks) };
}

class ByteReader {
  private rest: Buffer = Buffer.alloc(0);
  private readonly source: AsyncIterator<Buffer>;

  constructor(stream: Readable) {
    this.source = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async line(): Promise<string> {
    let end: number;
    while ((end = this.rest.indexOf(10)) < 0) await this.more();
    const line = this.rest.subarray(0, end).toString('utf8');
    this.rest = this.rest.subarray(end + 1);
    return line;
  }

  async exactly(size: number): Promise<Buffer> {
    while (this.rest.length < size) await this.more();
    const bytes = this.rest.subarray(0, size);
    this.rest = this.rest.subarray(size);
    return bytes;
  }

  /** What has arrived already, `max` bytes at most; at least one. */
  async some(max: number): Promise<Buffer> {
    if (this.rest.length === 0) await this.more();
    const bytes = this.rest.subarray(0, max);
    this.rest = this.rest.subarray(bytes.length);
    return bytes;
  }

  private async more(): Promise<void> {
    const { value, done } = await this.source.next();
    if (done) throw new Error('the stream ended in the middle');
    this.rest = this.rest.length === 0 ? value : Buffer.concat([this.rest, value]);
  }
}
