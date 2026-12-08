/**
 * 全局知识整合层: 课堂精练's last step folds the raw notes of every chat
 * (`notes/<scope>/…`, appended to, never merged in place) into topic notes
 * of their own —
 *
 * - `notes/global/<topic>.md`: what every chat may be told;
 * - `notes/global-owner/<topic>.md`: what only the owner's private chat may
 *   (production hosts, people, the owner's own affairs);
 * - `notes/global-external/<topic>.md`: other bots' notes (`notes/external/`).
 *
 * `notes/global/_manifest.json` says which raw note each layer note stands
 * for. The index lists the layer instead of the raw notes it covers, and a
 * chat's "own" share is the layer topics its notes went into.
 *
 * Restricted chats (`access.restrictedChats`) are never folded in: their
 * notes stay theirs alone.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const GLOBAL_SCOPE = 'global';
export const GLOBAL_OWNER_SCOPE = 'global-owner';
export const GLOBAL_EXTERNAL_SCOPE = 'global-external';
export const DIGEST_SCOPES = [GLOBAL_SCOPE, GLOBAL_OWNER_SCOPE, GLOBAL_EXTERNAL_SCOPE] as const;
export type DigestScope = (typeof DIGEST_SCOPES)[number];
/** Relative to the knowledge directory. */
export const DIGEST_MANIFEST = 'notes/global/_manifest.json';

export interface DigestSource {
  /** sha256 (16 hex) of the raw note's content when it was folded in. */
  hash: string;
  /** Each entry id of the raw note → the layer note (`<layer>/<topic>--<sub>`, older layers `<layer>/<topic>`) it went into; null = dropped as a duplicate or stale. */
  entries: Record<string, string | null>;
}

export interface DigestManifest {
  version: 1;
  /** Last time the layer was rebuilt (epoch ms). */
  updatedAt: number;
  /** Raw note (`<scope>/<topic>`) → how it was folded in. */
  sources: Record<string, DigestSource>;
}

/**
 * A layer file's name (without `.md`), as 课堂精练 writes it (主人 2026-12-08):
 * - `<topic>`: the topic's directory — one line per sub-topic, no entries
 *   (older layers: the topic itself, `<topic>-2`… its size-cut parts);
 * - `<topic>--<sub>`: one sub-topic, rules then cases;
 * - `<topic>--<sub>-2`…: the rest of a sub-topic past its size;
 * - `<topic>--<sub>--cases` (`-2`…): a sub-topic's cases when they do not fit beside its rules.
 */
export interface LayerName {
  topic: string;
  sub?: string;
  cases: boolean;
  part: number;
}

/** Lowercase words joined by single hyphens; the last one not all digits (that reads as a part number). */
const LAYER_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isLayerSlug(slug: string, max: number): boolean {
  return slug.length <= max && LAYER_SLUG_RE.test(slug) && !/-\d+$/.test(slug) && slug !== 'cases';
}

export function parseLayerName(base: string): LayerName | undefined {
  const pieces = base.split('--');
  const withPart = (raw: string) => {
    const match = /^(.*?)(?:-(\d+))?$/.exec(raw)!;
    return { name: match[1]!, part: match[2] ? Number(match[2]) : 1 };
  };
  if (pieces.length === 1) {
    const { name, part } = withPart(pieces[0]!);
    return LAYER_SLUG_RE.test(name) ? { topic: name, cases: false, part } : undefined;
  }
  const topic = pieces[0]!;
  if (!LAYER_SLUG_RE.test(topic)) return undefined;
  if (pieces.length === 2) {
    const { name, part } = withPart(pieces[1]!);
    return LAYER_SLUG_RE.test(name) ? { topic, sub: name, cases: false, part } : undefined;
  }
  const cases = pieces.length === 3 ? /^cases(?:-(\d+))?$/.exec(pieces[2]!) : null;
  if (!cases || !LAYER_SLUG_RE.test(pieces[1]!)) return undefined;
  return { topic, sub: pieces[1]!, cases: true, part: cases[1] ? Number(cases[1]) : 1 };
}

/**
 * The note a layer file belongs to, `<scope>/<topic>--<sub>` (or
 * `<scope>/<topic>`): its parts and its cases file read as one. Anything
 * else comes back as it is.
 */
export function layerNoteKey(name: string): string {
  const at = name.indexOf('/');
  if (at < 0 || !isDigestScope(name.slice(0, at))) return name;
  const parsed = parseLayerName(name.slice(at + 1));
  if (!parsed) return name;
  return `${name.slice(0, at)}/${parsed.topic}${parsed.sub ? `--${parsed.sub}` : ''}`;
}

export function emptyManifest(): DigestManifest {
  return { version: 1, updatedAt: 0, sources: {} };
}

export function isDigestScope(scope: string): scope is DigestScope {
  return (DIGEST_SCOPES as readonly string[]).includes(scope);
}

/** A family (`oc_xxx`) of a scope directory (`oc_xxx` or `oc_xxx_omt_yyy`). */
export function familyOf(scope: string): string {
  const at = scope.indexOf('_omt_');
  return at < 0 ? scope : scope.slice(0, at);
}

export function parseManifest(raw: string | undefined): DigestManifest {
  if (!raw) return emptyManifest();
  try {
    const data = JSON.parse(raw) as Partial<DigestManifest>;
    if (!data || data.version !== 1 || typeof data.sources !== 'object' || data.sources === null) return emptyManifest();
    const sources: Record<string, DigestSource> = {};
    for (const [name, source] of Object.entries(data.sources)) {
      if (!source || typeof source.hash !== 'string' || typeof source.entries !== 'object' || source.entries === null) continue;
      sources[name] = { hash: source.hash, entries: { ...source.entries } };
    }
    return { version: 1, updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0, sources };
  } catch {
    return emptyManifest();
  }
}

/** What the index needs from the manifest. */
export interface DigestView {
  /** Raw notes folded into the layer: listed through it, not on their own. */
  covered: ReadonlySet<string>;
  /** Family (`oc_xxx`, or `external`) → the layer notes its raw notes went into. */
  topicsOf: (family: string) => ReadonlySet<string>;
  /** Raw notes folded into a layer note (`global/x`, or a part of it, `global/x-2`). */
  sourcesOf: (layerNote: string) => readonly string[];
  /** How many sub-topics a topic (`global/x`, owner side included; `global-external/x`) has. */
  subTopics?: (topic: string) => number;
}

export function digestView(manifest: DigestManifest): DigestView {
  const covered = new Set<string>();
  const byFamily = new Map<string, Set<string>>();
  const byTarget = new Map<string, Set<string>>();
  for (const [name, source] of Object.entries(manifest.sources)) {
    covered.add(name);
    for (const target of Object.values(source.entries)) {
      if (!target) continue;
      let names = byTarget.get(target);
      if (!names) byTarget.set(target, (names = new Set()));
      names.add(name);
    }
    const family = familyOf(name.split('/')[0] ?? '');
    let topics = byFamily.get(family);
    if (!topics) byFamily.set(family, (topics = new Set()));
    for (const target of Object.values(source.entries)) if (target) topics.add(target);
  }
  const subs = new Map<string, Set<string>>();
  for (const target of byTarget.keys()) {
    const topic = layerTopicOf(target, true);
    const sub = parseLayerName(target.slice(target.indexOf('/') + 1))?.sub;
    if (!topic || !sub) continue;
    let set = subs.get(topic);
    if (!set) subs.set(topic, (set = new Set()));
    set.add(sub);
  }
  const none = new Set<string>();
  return {
    covered,
    topicsOf: (family) => byFamily.get(family) ?? none,
    sourcesOf: (layerNote) => [...(byTarget.get(layerNoteKey(layerNote)) ?? none)],
    subTopics: (topic) => subs.get(topic)?.size ?? 0,
  };
}

/**
 * Reads the manifest of a knowledge directory, once per change of the file:
 * the index is built on every message.
 */
export class DigestManifestReader {
  private cached: { mtimeMs: number; view: DigestView } | undefined;

  constructor(private readonly knowledgeDir: string) {}

  /** The view as last read, without touching the disk (undefined before the first read). */
  last(): DigestView | undefined {
    return this.cached?.view;
  }

  async view(): Promise<DigestView> {
    const path = join(this.knowledgeDir, DIGEST_MANIFEST);
    const info = await stat(path).catch(() => undefined);
    if (!info) {
      this.cached = undefined;
      return digestView(emptyManifest());
    }
    if (this.cached?.mtimeMs === info.mtimeMs) return this.cached.view;
    const view = digestView(parseManifest(await readFile(path, 'utf8').catch(() => undefined)));
    this.cached = { mtimeMs: info.mtimeMs, view };
    return view;
  }
}

/**
 * A note's rank from read counts (`reads('note:<name>')`): its own reads, its
 * raw sources' reads, and — a sub-topic file — its share of the reads of its
 * topic's directory and of an older layer's files of that topic (`x`,
 * `x-2`…; `global` and `global-owner` counted together), split evenly over
 * the topic's sub-topics: a re-split layer does not start from nothing, nor
 * does one much-read topic fill every slot. `keys` are the read-count keys there are.
 */
export function layerNoteRank(
  reads: (key: string) => number,
  keys: Iterable<string>,
  digest: Pick<DigestView, 'sourcesOf' | 'subTopics'> | undefined,
): (name: string) => number {
  const topics = new Map<string, number>();
  for (const key of keys) {
    const topic = key.startsWith('note:') ? layerTopicOf(key.slice('note:'.length), false) : undefined;
    if (topic) topics.set(topic, (topics.get(topic) ?? 0) + reads(key));
  }
  return (name) => {
    const topic = layerTopicOf(name, true);
    const inherited = topic ? (topics.get(topic) ?? 0) / Math.max(1, digest?.subTopics?.(topic) ?? 1) : 0;
    return reads(`note:${name}`) + (digest?.sourcesOf(name) ?? []).reduce((sum, raw) => sum + reads(`note:${raw}`), 0) + inherited;
  };
}

/** `<global|global-external>/<topic>` of a layer note: whole-topic files only, or (`sub`) sub-topic files only. */
function layerTopicOf(name: string, sub: boolean): string | undefined {
  const at = name.indexOf('/');
  const scope = name.slice(0, at);
  if (!(DIGEST_SCOPES as readonly string[]).includes(scope)) return undefined;
  const parsed = parseLayerName(name.slice(at + 1));
  if (!parsed || (parsed.sub !== undefined) !== sub) return undefined;
  return `${scope === GLOBAL_OWNER_SCOPE ? GLOBAL_SCOPE : scope}/${parsed.topic}`;
}
