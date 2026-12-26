import type { NormalizedMessage } from '@larksuite/channel';
import { readFileSync } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({ channel: undefined as unknown }));

vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@larksuite/channel')>()),
  createLarkChannel: () => sdkMock.channel,
}));

import { startChannel } from '../../../src/bot/channel.js';

const OWNER = 'ou_owner';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('bridge that kept dying with 课堂精练 on', () => {
  it('comes up without it, answers messages, tells the owner once, and has it back after a restart', async () => {
    const h = await createHarness();
    const now = Date.now();
    await writeFile(
      h.guardFile,
      JSON.stringify({ active: { pid: 1, since: now - 30_000 }, crashes: [now - 60_000, now - 30_000] }),
    );

    const first = await h.start();
    expect(first.controls.dream).toBeUndefined();
    expect(first.controls.dreamSuspended).toMatchObject({ crashes: 3 });
    await waitFor(() => h.sent.some((s) => s.to === OWNER && s.text.includes('课堂精练已自动停用')));
    await waitFor(() => h.guard().suspended?.notified === true);
    await h.receive('om_1', '还在吗');
    await waitFor(() => h.agent.runOptions.length === 1);

    // `/reconnect` in the same process: still off, no second notice.
    const second = await h.start();
    await first.bridge.disconnect();
    expect(second.controls.dream).toBeUndefined();
    expect(h.sent.filter((s) => s.text.includes('课堂精练已自动停用'))).toHaveLength(1);

    // An orderly stop, then a new start.
    await second.bridge.disconnect();
    expect(h.guard()).toEqual({});
    const third = await h.start();
    expect(third.controls.dream).toBeDefined();
    expect(third.controls.dreamSuspended).toBeUndefined();
    expect(h.guard().active?.pid).toBe(process.pid);
    await third.bridge.disconnect();
    expect(h.guard()).toEqual({});
  });

  it('does not watch while 课堂精练 is switched off', async () => {
    const h = await createHarness({ dream: false });
    const { bridge } = await h.start();
    expect(() => readFileSync(h.guardFile)).toThrow();
    await bridge.disconnect();
  });
});

async function createHarness(preferences: { dream: boolean } = { dream: true }) {
  const tmp = await createTmpProfile('dream-suspended-');
  const base = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedChats: ['oc_chat'], allowedUsers: ['ou_user'] },
  });
  const profileConfig = {
    ...base,
    workspaces: { ...base.workspaces, default: await realpath(tmp.workspace) },
    preferences: { ...base.preferences, ...preferences },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({ events: [{ type: 'done', terminationReason: 'normal' }] });
  const sent: Array<{ to: string; text: string }> = [];
  const handlers: { message?: (msg: NormalizedMessage) => Promise<void> | void } = {};
  sdkMock.channel = {
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: { v6: { application: { get: vi.fn(async () => ({ data: { app: { owner: { owner_id: OWNER } } } })) } } },
      im: {
        v1: {
          message: { get: vi.fn(async () => ({ data: { items: [] } })) },
          messageReaction: { create: vi.fn(async () => ({ data: {} })), delete: vi.fn(async () => ({})) },
        },
      },
    },
    on: (next: object) => void Object.assign(handlers, next),
    connect: async () => {},
    disconnect: async () => {},
    getChatMode: async () => 'group',
    getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
    send: async (to: string, content: unknown) => void sent.push({ to, text: JSON.stringify(content) }),
    stream: async () => {},
  };
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  const guardFile = join(tmp.profile, 'dream-guard.json');
  return {
    agent,
    sent,
    guardFile,
    guard: () =>
      JSON.parse(readFileSync(guardFile, 'utf8')) as { active?: { pid: number }; suspended?: { notified?: boolean } },
    receive: (messageId: string, text: string) =>
      handlers.message?.({
        messageId,
        chatId: 'oc_chat',
        chatType: 'group',
        senderId: 'ou_user',
        senderName: 'User',
        content: `@Bridge ${text}`,
        rawContentType: 'text',
        resources: [],
        mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }],
        mentionAll: false,
        mentionedBot: true,
        createTime: Date.now(),
      } as unknown as NormalizedMessage),
    async start() {
      const controls: Controls = {
        profile: 'test',
        profileConfig,
        ownerRefreshState: 'ok',
        botOwnerId: OWNER,
        knownChats: [],
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.root, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_test',
      };
      const bridge = await startChannel({ cfg: profileConfig, agent, sessions, workspaces, controls, appPaths: appPaths(tmp) });
      return { bridge, controls };
    },
  };
}

function appPaths(tmp: TmpProfile) {
  const at = (name: string) => join(tmp.profile, name);
  return {
    secretsFile: at('secrets.enc'),
    keystoreSaltFile: at('keystore.salt'),
    mediaDir: at('media'),
    runsFile: at('runs.json'),
    knowledgeDir: at('knowledge'),
    jobsFile: at('jobs.json'),
    pendingFile: at('pending.json'),
    usageFile: at('usage.json'),
    auditFile: at('audit.jsonl'),
    profileDir: tmp.profile,
  };
}

async function waitFor(done: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
