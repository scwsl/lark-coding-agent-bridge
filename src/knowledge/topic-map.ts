import { readFile, stat } from 'node:fs/promises';
import { GLOBAL_OWNER_SCOPE, GLOBAL_SCOPE } from './digest';
import type { NoteFile } from './store';

/**
 * The map of the knowledge base: one line per topic of the 全局知识整合层
 * (`global/<topic>.md`, the directory of its sub-topics), saying what it
 * covers. It replaces a list of 120 note names (主人 2026-12-09): a name
 * rarely says whether a note holds the answer, and a list of 120 out of
 * 600 leaves most of the knowledge base out; the map names every topic.
 */

/** Longest summary kept per topic: the directory itself has the rest. */
const MAX_ABOUT_CHARS = 90;

interface TopicInfo {
  title: string;
  about: string;
  subtopics: number;
}

const cache = new Map<string, { mtimeMs: number; size: number; info: TopicInfo }>();

/**
 * Lines `<scope>/<topic>：<title>——<summary>（N 篇）`: the layer every chat
 * sees first, then (the owner's private chat) the owner's own topics, then
 * other bots' knowledge. An owner-side directory of a topic the layer has
 * too is folded into that topic's line.
 */
export async function topicMap(directories: readonly NoteFile[]): Promise<string[]> {
  const infos = await Promise.all(directories.map(async (note) => ({ note, info: await readTopic(note.path) })));
  const byName = new Map(infos.map((item) => [item.note.name, item]));
  const ownerSide = (name: string) => byName.get(name.replace(`${GLOBAL_SCOPE}/`, `${GLOBAL_OWNER_SCOPE}/`));
  const order = (name: string) => {
    const scope = name.slice(0, name.indexOf('/'));
    return scope === GLOBAL_SCOPE ? 0 : scope === GLOBAL_OWNER_SCOPE ? 1 : 2;
  };
  const sorted = [...infos].sort((a, b) => order(a.note.name) - order(b.note.name) || a.note.name.localeCompare(b.note.name));
  const lines: string[] = [];
  for (const { note, info } of sorted) {
    const scope = note.name.slice(0, note.name.indexOf('/'));
    if (scope === GLOBAL_OWNER_SCOPE && byName.has(note.name.replace(`${GLOBAL_OWNER_SCOPE}/`, `${GLOBAL_SCOPE}/`))) continue;
    const owner = scope === GLOBAL_SCOPE ? ownerSide(note.name) : undefined;
    lines.push(topicLine(note.name, info, owner?.info));
  }
  return lines;
}

function topicLine(name: string, info: TopicInfo | undefined, owner: TopicInfo | undefined): string {
  if (!info) return name;
  const about = info.about ? `——${clip(info.about, MAX_ABOUT_CHARS)}` : '';
  const counts = [info.subtopics > 0 ? `${info.subtopics} 篇` : '', owner && owner.subtopics > 0 ? `主人篇 ${owner.subtopics} 篇` : '']
    .filter(Boolean)
    .join('，');
  return `${name}：${info.title || name.slice(name.indexOf('/') + 1)}${about}${counts ? `（${counts}）` : ''}`;
}

/** A topic directory's title, summary (`概要：`) and number of sub-topics; undefined when it cannot be read. */
async function readTopic(path: string): Promise<TopicInfo | undefined> {
  try {
    const info = await stat(path);
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.info;
    const parsed = parseTopic(await readFile(path, 'utf8'));
    cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, info: parsed });
    return parsed;
  } catch {
    return undefined;
  }
}

export function parseTopic(body: string): TopicInfo {
  const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? '';
  const about = /^概要[：:]\s*(.+)$/m.exec(body)?.[1]?.trim() ?? '';
  const subtopics = body.split('\n').filter((line) => /^-\s*`[^`]+--[^`]+`/.test(line.trim())).length;
  return { title, about, subtopics };
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}
