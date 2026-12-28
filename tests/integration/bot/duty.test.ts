import type { NormalizedMessage } from '@larksuite/channel';
import { readFileSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import { resolveAppPaths } from '../../../src/config/app-paths.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { dutyChanged, installDuty, type DutyState } from '../../../src/runtime/duty.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@larksuite/channel')>()),
  createLarkChannel: () => sdkMock.channel,
}));

import { startChannel, type BridgeChannel } from '../../../src/bot/channel.js';

/**
 * What the bot does when it changes machines. The two "machines" are two
 * bridges started one after the other on the same files — which is what the
 * sync makes of two disks.
 */
let tmp: TmpProfile;
let duty: { state: DutyState; machine: string };
const machines: Machine[] = [];

beforeEach(async () => {
  tmp = await createTmpProfile('duty-');
  duty = { state: 'on', machine: 'main' };
});
afterEach(async () => {
  duty.state = 'on';
  for (const machine of machines.splice(0)) await machine.bridge.disconnect('shutdown');
  installDuty(undefined);
  await tmp.cleanup();
});

interface Machine {
  bridge: BridgeChannel;
  agent: FakeAgentAdapter;
  /** Everything sent or streamed to Feishu. */
  shown: string[];
  say(id: string, text: string, chatId?: string): Promise<void>;
  release(): void;
  /** What a run cut off half a minute ago gets. */
  resumeDue(): Promise<void>;
}

async function start(name: string, events: AgentEvent[][] = []): Promise<Machine> {
  duty.machine = name;
  installDuty({ state: () => duty.state, machine: name, standIn: name !== 'main' });
  const appPaths = resolveAppPaths({ rootDir: tmp.profile });
  const workspace = await realpath(tmp.workspace);
  const base = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedChats: ['oc_chat', 'oc_other'], allowedUsers: ['ou_user'], admins: ['ou_user'] },
  });
  const profileConfig = { ...base, workspaces: { ...base.workspaces, default: workspace } };
  const agent = new FakeAgentAdapter({ events });
  // A run ends when it is stopped, or when the test lets it.
  const open = new Set<() => void>();
  const run = agent.run.bind(agent);
  agent.run = (opts) => {
    const inner = run(opts);
    const ended = new Promise<void>((resolve) => open.add(resolve));
    const stop = inner.stop.bind(inner);
    return Object.assign(Object.create(inner) as typeof inner, {
      runId: inner.runId,
      events: (async function* () {
        yield* inner.events;
        await ended;
        yield { type: 'done', terminationReason: 'normal' } as AgentEvent;
      })(),
      stop: async () => {
        await stop();
        for (const end of open) end();
      },
      waitForExit: async () => true,
    });
  };
  const shown: string[] = [];
  const handlers: { message?: (msg: NormalizedMessage) => Promise<void> | void } = {};
  sdkMock.channel = {
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      httpInstance: { interceptors: { request: { use: () => 0 } } },
      request: async () => ({ data: { items: [] } }),
      application: { v6: { application: { get: async () => ({ data: { app: { owner: { owner_id: 'ou_user' } } } }) } } },
      im: {
        v1: {
          message: { get: async () => ({ data: { items: [] } }) },
          messageReaction: { create: async () => ({ data: { reaction_id: 'r' } }), delete: async () => ({}) },
        },
      },
    },
    on: (next: object) => Object.assign(handlers, next),
    connect: async () => {},
    disconnect: async () => {},
    getChatMode: async () => 'group',
    getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
    send: async (_to: string, content: unknown) => void shown.push(JSON.stringify(content)),
    stream: async (_to: string, input: { markdown?(ctrl: { setContent(text: string): Promise<void> }): Promise<void> }) =>
      input.markdown?.({ setContent: async (text) => void shown.push(text) }),
  };
  const sessions = new SessionStore(appPaths.sessionsFile);
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  await sessions.load();
  const controls = {
    profile: 'claude',
    profileConfig,
    ownerRefreshState: 'unknown',
    knownChats: [],
    refreshOwner: async () => {},
    restart: async () => {},
    exit: async () => {},
    configPath: join(tmp.root, 'config.json'),
    cfg: profileConfig,
    processId: 'proc',
    botOwnerId: 'ou_user',
  } as unknown as Parameters<typeof startChannel>[0]['controls'];
  const bridge = await startChannel({ cfg: profileConfig, agent, sessions, workspaces, appPaths, controls });
  const machine: Machine = {
    bridge,
    agent,
    shown,
    say: async (id, text, chatId = 'oc_chat') =>
      handlers.message?.({
        messageId: id, chatId, chatType: 'group', senderId: 'ou_user', senderName: 'User', content: `@Bridge ${text}`, rawContentType: 'text',
        resources: [], mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }], mentionAll: false, mentionedBot: true, createTime: Date.now(),
      } as unknown as NormalizedMessage),
    release: () => {
      for (const end of open) end();
    },
    resumeDue: async () => controls.autoResumer?.tick(Date.now() + 60_000),
  };
  machines.push(machine);
  return machine;
}

const stop = async (machine: Machine, mode: 'handover' | 'lost' | 'suspended') => {
  machines.splice(machines.indexOf(machine), 1);
  await machine.bridge.disconnect(mode);
};
const file = (name: string) => JSON.parse(readFileSync(join(tmp.profile, 'profiles/claude', name), 'utf8')) as Record<string, never>;
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });
const WORKING: AgentEvent[] = [{ type: 'system', sessionId: 'sess-1' }, { type: 'text', delta: '正在查' }];

describe('changing machines', () => {
  it('hands over what is running and what is waiting: the other machine goes on in the same conversation, once each', async () => {
    const main = await start('main', [WORKING]);
    await main.say('om_1', '查一下');
    await until(() => expect(file('runs.json')).toMatchObject({}));
    await until(() => expect(main.agent.runOptions).toHaveLength(1));
    await until(() => expect(file('sessions.json')).toMatchObject({ oc_chat: { sessionId: 'sess-1' } }));
    await main.say('om_2', '还有一件事');
    await until(() => expect(JSON.stringify(file('pending.json'))).toContain('om_2'));

    await stop(main, 'handover');
    expect(main.shown.join('\n')).toContain('换到另一台机器');
    expect(file('runs.json')).toEqual({});
    expect(JSON.stringify(file('auto-resume.json'))).toContain('"reason":"moved"');
    expect(JSON.stringify(file('pending.json'))).toContain('om_2');

    const m4 = await start('m4', [WORKING, WORKING]);
    await until(() => expect(m4.agent.runOptions).toHaveLength(1));
    expect(m4.agent.runOptions[0]).toMatchObject({ sessionId: 'sess-1', prompt: expect.stringContaining('还有一件事') });
    // Feishu delivers again what was not confirmed in time.
    await m4.say('om_1', '查一下');
    m4.release();
    await until(() => expect(file('runs.json')).toEqual({}));
    // The waiting message got its answer; the work that was cut off still goes on.
    await m4.resumeDue();
    await until(() => expect(m4.agent.runOptions).toHaveLength(2));
    expect(m4.agent.runOptions[1]).toMatchObject({ sessionId: 'sess-1', prompt: expect.stringContaining('换到另一台机器') });
    m4.release();
    await until(() => expect(file('runs.json')).toEqual({}));
    await m4.resumeDue();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(m4.agent.runOptions).toHaveLength(2);
  }, 15_000);

  it('says and registers nothing when the other machine is already at it', async () => {
    const main = await start('main', [WORKING]);
    await main.say('om_1', '查一下');
    await until(() => expect(main.agent.runOptions).toHaveLength(1));
    await until(() => expect(file('sessions.json')).toMatchObject({ oc_chat: { sessionId: 'sess-1' } }));
    await main.say('om_2', '还有一件事');
    const before = main.shown.length;
    duty.state = 'off';
    dutyChanged();
    await stop(main, 'lost');
    expect(main.shown.slice(before).join('\n')).not.toContain('这轮任务被中断了');
    expect(file('runs.json')).toEqual({});
    expect(file('pending.json')).toEqual({});
    expect(JSON.stringify(file('auto-resume.json') ?? {})).not.toContain('oc_chat');
  }, 15_000);

  it('shut down while it is unclear who is on duty: says nothing, and goes on from its records after the restart', async () => {
    const main = await start('main', [WORKING]);
    await main.say('om_1', '查一下');
    await until(() => expect(main.agent.runOptions).toHaveLength(1));
    await until(() => expect(Object.keys(file('runs.json'))).toHaveLength(1));
    await until(() => expect(file('sessions.json')).toMatchObject({ oc_chat: { sessionId: 'sess-1' } }));
    await main.say('om_2', '还有一件事');
    await until(() => expect(JSON.stringify(file('pending.json'))).toContain('om_2'));
    const before = main.shown.length;
    duty.state = 'suspended';
    const stopped = stop(main, 'suspended');
    duty.state = 'off';
    dutyChanged();
    main.release();
    await stopped;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(main.shown.slice(before).join('\n')).not.toContain('中断');
    expect(JSON.stringify(file('runs.json'))).toContain('om_1');
    expect(JSON.stringify(file('pending.json'))).toContain('om_2');

    // The machine it was: another process now.
    const runs = file('runs.json') as unknown as Record<string, object>;
    for (const id of Object.keys(runs)) runs[id] = { ...runs[id], ownerPid: 999_999 };
    writeFileSync(join(tmp.profile, 'profiles/claude', 'runs.json'), JSON.stringify(runs));
    duty.state = 'on';
    const again = await start('main', [WORKING, WORKING]);
    await until(() => expect(again.agent.runOptions).toHaveLength(1));
    expect(again.agent.runOptions[0]).toMatchObject({ prompt: expect.stringContaining('还有一件事') });
    expect(JSON.stringify(file('auto-resume.json'))).toContain('om_1');
  }, 15_000);

  it('holds a message while it is unclear who is on duty, then takes it or leaves it', async () => {
    const main = await start('main', [WORKING, WORKING]);
    duty.state = 'suspended';
    void main.say('om_1', '第一条');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(main.agent.runOptions).toHaveLength(0);
    duty.state = 'on';
    dutyChanged();
    await until(() => expect(main.agent.runOptions).toHaveLength(1));
    duty.state = 'suspended';
    void main.say('om_2', '第二条', 'oc_other');
    duty.state = 'off';
    dutyChanged();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(main.agent.runOptions).toHaveLength(1);
    // Not noted as taken: the other machine finds it, or this one after it is back on duty.
    expect(JSON.stringify(file('intake.json'))).not.toContain('om_2');
  }, 15_000);
});
