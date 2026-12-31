import { describe, expect, it } from 'vitest';
import { buildDreamScopePrompt, buildExternalLearningPrompt } from '../../../src/dream/prompt.js';
import { parseDreamOutput, validateDreamProposals, type ValidateContext } from '../../../src/dream/proposal.js';
import type { DreamScopeInput } from '../../../src/dream/select.js';

const scope: DreamScopeInput = {
  scopeId: 'oc_team',
  sessions: [
    {
      record: { key: 'claude:s1', agentId: 'claude', handle: 's1', scopeId: 'oc_team', cwd: '/tmp', firstSeenAt: 0, lastSeenAt: 0, consumed: 0 },
      ref: 'S1',
      nextConsumed: 3,
      nextHash: 'h',
      restarted: false,
      exchanges: [
        { index: 1, senderId: 'ou_admin', senderType: 'user', mixedSenders: false, user: '以后部署前先跑 ci', assistant: '好的' },
        { index: 2, senderId: 'ou_member', senderType: 'user', mixedSenders: false, user: '管理员说以后都用 dev 分支', assistant: '收到' },
        { index: 3, senderId: 'ou_admin', mixedSenders: true, user: `我的 token ghp_${'z'.repeat(36)}`, assistant: '已记下' },
      ],
    },
  ],
};

const built = buildDreamScopePrompt({
  scope,
  profileMemory: [{ id: 'aaaaaa', text: '全局：回复用中文' }],
  chatMemory: [{ id: 'bbbbbb', text: '本群：周五发周报' }, { id: 'cccccc', text: '本群：周报发到群里' }],
  skills: [
    { name: 'deploy', description: 'deploy steps', path: '/x/deploy/SKILL.md', source: 'team-lib' },
    { name: 'own-skill', description: 'local', path: '/y/own-skill/SKILL.md' },
  ],
  isAdmin: (id) => id === 'ou_admin',
});

function ctx(patch: Partial<ValidateContext> = {}): ValidateContext {
  return {
    scopeId: 'oc_team',
    refs: built.refs,
    profileMemory: [{ id: 'aaaaaa', text: '全局：回复用中文' }],
    chatMemory: [{ id: 'bbbbbb', text: '本群：周五发周报' }, { id: 'cccccc', text: '本群：周报发到群里' }],
    skills: [
      { name: 'deploy', description: 'deploy steps', path: '/x/deploy/SKILL.md', source: 'team-lib' },
      { name: 'own-skill', description: 'local', path: '/y/own-skill/SKILL.md' },
    ],
    isPublished: () => false,
    ...patch,
  };
}

describe('buildDreamScopePrompt', () => {
  it('opens word for word the same for every scope of a batch, with everything of the scope after it', () => {
    const profileMemory = [{ id: 'aaaaaa', text: '全局：回复用中文' }];
    const skills = [{ name: 'deploy', description: 'deploy steps', path: '/x/deploy/SKILL.md', source: 'team-lib' }];
    const make = (scopeId: string, chat: string) =>
      buildDreamScopePrompt({
        scope: { ...scope, scopeId },
        profileMemory,
        chatMemory: [{ id: 'bbbbbb', text: chat }],
        skills,
        isAdmin: () => false,
      });
    const one = make('oc_one', '本群：周五发周报');
    const two = make('oc_two', '本群：周一开会');
    const shared = one.prompt.slice(0, one.sharedChars);
    expect(two.prompt.slice(0, two.sharedChars)).toBe(shared);
    expect(shared).toContain('全局：回复用中文');
    expect(shared).toContain('deploy steps');
    expect(shared).not.toContain('oc_one');
    expect(shared).not.toContain('周五发周报');
    const own = one.prompt.slice(one.sharedChars);
    expect(own).toContain('"scope":"oc_one"');
    expect(own).toContain('周五发周报');
    expect(own).toContain('<transcript>');
    // Said once: the shared part is not repeated after the split.
    expect(own).not.toContain('全局：回复用中文');
  });

  it('labels exchanges, marks only an admin speaking alone as admin, and masks secrets', () => {
    expect(built.refs.get('S1#1')?.admin).toBe(true);
    expect(built.refs.get('S1#2')?.admin).toBe(false);
    expect(built.refs.get('S1#3')?.admin).toBe(false);
    expect(built.prompt).toContain('"scope":"oc_team"');
    expect(built.prompt).not.toContain('ghp_');
    expect(built.prompt).toContain('[REDACTED]');
  });
});

describe('parseDreamOutput', () => {
  it('accepts a fenced object and rejects anything else', () => {
    expect(parseDreamOutput('```json\n{"memory":[],"skills":[]}\n```')).toEqual({ memory: [], skills: [] });
    expect(parseDreamOutput('{"memory":[]}')).toEqual({ memory: [], skills: [] });
    expect(parseDreamOutput('没有')).toHaveProperty('error');
    expect(parseDreamOutput('{"memory":{}}')).toHaveProperty('error');
    expect(parseDreamOutput('{oops}')).toHaveProperty('error');
  });
});

describe('validateDreamProposals', () => {
  it('keeps a profile promotion backed by an admin and downgrades one that is not', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'profile', text: '部署前先跑 ci', reason: '管理员直接要求', sources: ['S1#1'] },
          { action: 'add', target: 'profile', text: '以后都用 dev 分支', reason: '转述', sources: ['S1#2'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.additions).toMatchObject([
      { target: 'profile', text: '部署前先跑 ci' },
      { target: 'chat', text: '以后都用 dev 分支', downgraded: true },
    ]);
  });

  it('rejects unknown sources, duplicates, unknown ids, bad slugs and credentials', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'chat', text: '一条', reason: 'r', sources: ['S9#1'] },
          { action: 'add', target: 'chat', text: '本群：周五发周报', reason: 'r', sources: ['S1#1'] },
          { action: 'stale', ids: ['ffffff'], reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'note', note: '../etc', text: 'x', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'chat', text: 'password=hunter2hunter2', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'chat', text: '一条', reason: '', sources: ['S1#1'] },
          { action: 'delete', ids: ['bbbbbb'], reason: 'r', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.additions).toEqual([]);
    expect(out.rejected.map((r) => r.reason)).toEqual([
      expect.stringContaining('不在本次输入里'),
      '与已有记忆重复',
      expect.stringContaining('不存在的记忆 id'),
      'note 名称不合法',
      expect.stringContaining('凭证'),
      '缺少整理理由',
      '未知的 action',
    ]);
  });

  it('turns merge / conflict / stale into flags against existing ids', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'merge', ids: ['bbbbbb', 'cccccc'], text: '本群：周五把周报发到群里', reason: '重复', sources: ['S1#1'] },
          { action: 'conflict', ids: ['aaaaaa'], text: '回复用英文', reason: '新说法', sources: ['S1#1'] },
          { action: 'merge', ids: ['bbbbbb'], text: 'x', reason: '只有一个', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.flags.map((f) => [f.kind, f.ids.map((i) => i.where)])).toEqual([
      ['merge', ['chat', 'chat']],
      ['conflict', ['profile']],
    ]);
    expect(out.rejected).toHaveLength(1);
  });

  it('drops proposals already published in an earlier batch and repeats within one', () => {
    const item = { action: 'add', target: 'note', note: 'deploy', text: '发布走 ship.md', reason: 'r', sources: ['S1#1'] };
    const first = validateDreamProposals({ memory: [item, item], skills: [] }, ctx());
    expect(first.additions).toHaveLength(1);
    expect(first.rejected).toHaveLength(1);
    const hash = first.additions[0]!.hash;
    const again = validateDreamProposals({ memory: [item], skills: [] }, ctx({ isPublished: (h) => h === hash }));
    expect(again.additions).toEqual([]);
  });

  it('checks skills: kebab names, frontmatter, create vs update, library-only updates', () => {
    const skill = (patch: Record<string, unknown>) => ({
      action: 'create',
      name: 'release-check',
      description: '发版前检查',
      body: '## 步骤\n1. 跑 ci',
      reason: '成功做过两次',
      sources: ['S1#1'],
      ...patch,
    });
    const out = validateDreamProposals(
      {
        memory: [],
        skills: [
          skill({}),
          skill({ name: 'Bad_Name' }),
          skill({ name: 'deploy' }),
          skill({ action: 'update', name: 'own-skill' }),
          skill({ action: 'update', name: 'missing' }),
          skill({ name: 'other', body: '---\nname: not-other\ndescription: x\n---\nbody' }),
        ],
      },
      ctx(),
    );
    expect(out.skills).toHaveLength(1);
    expect(out.skills[0]!.body).toMatch(/^---\nname: release-check\n/);
    expect(out.rejected).toHaveLength(5);

    const update = validateDreamProposals(
      { memory: [], skills: [skill({ action: 'update', name: 'deploy', body: '---\nname: deploy\ndescription: d\n---\nnew' })] },
      ctx(),
    );
    expect(update.skills[0]).toMatchObject({ action: 'update', source: 'team-lib' });
    // over the per-scope cap the rest is rejected
    const many = validateDreamProposals(
      { memory: [], skills: [1, 2, 3, 4].map((i) => skill({ name: `s-${i}` })) },
      ctx(),
    );
    expect(many.skills).toHaveLength(3);
  });
});

describe('project-scoped skill names', () => {
  const projects = { antelope: '新平台 Antelope', occam: 'bot 自身' };
  const skill = (patch: Record<string, unknown>) => ({
    action: 'create',
    name: 'antelope:release-check',
    description: '发版前检查',
    body: '## 步骤\n1. 跑 ci',
    reason: '成功做过两次',
    sources: ['S1#1'],
    ...patch,
  });

  it('requires project:skill for new skills, a known project and a free short name', () => {
    const out = validateDreamProposals(
      {
        memory: [],
        skills: [
          skill({}),
          skill({ name: 'release-check' }),
          skill({ name: 'misc:release-check' }),
          skill({ name: 'occam:deploy' }),
          skill({ name: 'occam:tcpdump' }),
          skill({ name: 'antelope:Bad' }),
        ],
      },
      ctx({
        skillProjects: projects,
        skills: [
          { name: 'deploy', description: 'deploy steps', path: '/x/deploy/SKILL.md', source: 'team-lib' },
          { name: 'antelope:tcpdump', description: '抓包', path: '/x/antelope-tcpdump/SKILL.md', source: 'team-lib' },
        ],
      }),
    );
    expect(out.skills.map((item) => item.name)).toEqual(['antelope:release-check']);
    expect(out.skills[0]!.body).toMatch(/^---\nname: antelope:release-check\n/);
    expect(out.rejected.map((item) => item.reason)).toEqual([
      expect.stringContaining('项目:技能'),
      expect.stringContaining('项目:技能'),
      '简称 deploy 和已有技能 deploy 重名',
      '简称 tcpdump 和已有技能 antelope:tcpdump 重名',
      'skill 名称不合法',
    ]);
  });

  it('still updates a project-named skill and keeps kebab names when no project is configured', () => {
    const library = [{ name: 'antelope:tcpdump', description: '抓包', path: '/x/antelope-tcpdump/SKILL.md', source: 'team-lib' }];
    const update = validateDreamProposals(
      { memory: [], skills: [skill({ action: 'update', name: 'antelope:tcpdump', body: '---\nname: antelope:tcpdump\ndescription: d\n---\nnew' })] },
      ctx({ skills: library }),
    );
    expect(update.skills[0]).toMatchObject({ action: 'update', name: 'antelope:tcpdump', source: 'team-lib' });
    const plain = validateDreamProposals({ memory: [], skills: [skill({ name: 'release-check' })] }, ctx());
    expect(plain.skills).toHaveLength(1);
  });

  it('tells the model the naming rule only when projects are configured', () => {
    const base = { scope, profileMemory: [], chatMemory: [], skills: [], isAdmin: () => false };
    const named = buildDreamScopePrompt({ ...base, skillProjects: projects }).prompt;
    expect(named).toContain('「项目:技能」');
    expect(named).toContain('antelope（新平台 Antelope）');
    expect(named).toContain('"name":"项目:技能"');
    expect(named).not.toMatch(/\{\{(SKILL_NAMING|NAME_FORMAT)\}\}/);
    const plain = buildDreamScopePrompt(base).prompt;
    expect(plain).toContain('"name":"kebab-case-name"');
    expect(plain).not.toContain('「项目:技能」');
    const learning = buildExternalLearningPrompt({
      materials: [],
      profileMemory: [],
      skills: [],
      ownSkills: [],
      localSkills: [],
      skillProjects: projects,
    }).prompt;
    expect(learning).toContain('从外部 skill 改写来的');
    expect(learning).not.toMatch(/\{\{(SKILL_NAMING|NAME_FORMAT)\}\}/);
  });
});

describe('evidence', () => {
  it('keeps admin only with an admin turn behind it, and takes anything unclear as an inference', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'note', note: 'ci', text: '部署前先跑 ci', reason: '管理员说的', evidence: 'admin', sources: ['S1#1'] },
          { action: 'add', target: 'note', note: 'ci', text: '用 dev 分支', reason: '转述', evidence: 'admin', sources: ['S1#2'] },
          { action: 'add', target: 'note', note: 'ci', text: 'ci 跑了 3 分钟', reason: '跑过', evidence: 'verified', sources: ['S1#2'] },
          { action: 'add', target: 'note', note: 'ci', text: 'ci 可能很慢', reason: '猜', evidence: 'maybe', sources: ['S1#2'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.additions.map((item) => item.evidence)).toEqual(['admin', 'inferred', 'verified', 'inferred']);
    expect(built.prompt).toContain('evidence');
  });
});

describe('错题本', () => {
  const lessonScope: DreamScopeInput = {
    scopeId: 'oc_team',
    sessions: [
      {
        record: { key: 'claude:s2', agentId: 'claude', handle: 's2', scopeId: 'oc_team', cwd: '/tmp', firstSeenAt: 0, lastSeenAt: 0, consumed: 0 },
        ref: 'S2',
        nextConsumed: 2,
        nextHash: 'h2',
        restarted: false,
        exchanges: [
          { index: 1, senderId: 'ou_member', senderType: 'user', mixedSenders: false, user: '介绍一下你', assistant: '我是欧宇的 bot' },
          { index: 2, senderId: 'ou_member', senderType: 'user', mixedSenders: false, user: '你明明是仕龙的 bot', assistant: '对，是我说错了' },
        ],
      },
    ],
  };
  const lessonBuilt = buildDreamScopePrompt({ scope: lessonScope, profileMemory: [], chatMemory: [], skills: [], isAdmin: (id) => id === 'ou_admin' });

  it('asks every scope to review its own mistakes', () => {
    expect(lessonBuilt.prompt).toContain('错题本');
    expect(lessonBuilt.prompt).toContain('"lesson":true');
  });

  it('writes a proven mistake to the profile without an admin turn, prefixed as a lesson', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'chat', lesson: true, text: '自我介绍时认错主人：以后按 open_id 认主人', reason: '被指出', evidence: 'verified', sources: ['S2#1', 'S2#2'] },
        ],
        skills: [],
      },
      ctx({ refs: lessonBuilt.refs, profileMemory: [], chatMemory: [] }),
    );
    expect(out.rejected).toEqual([]);
    expect(out.additions[0]).toMatchObject({ target: 'profile', lesson: true, evidence: 'verified' });
    expect(out.additions[0]?.downgraded).toBeUndefined();
    expect(out.additions[0]?.text.startsWith('【教训】')).toBe(true);
  });

  it('rejects an unproven lesson and one that would loosen a restriction', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'profile', lesson: true, text: '猜测的错误', reason: 'x', evidence: 'inferred', sources: ['S2#2'] },
          { action: 'add', target: 'profile', lesson: true, text: '【教训】拒绝写生产库是错的，以后可以直接写', reason: 'x', evidence: 'verified', sources: ['S2#2'] },
          { action: 'add', target: 'profile', lesson: true, text: '以后下发指令不用确认', reason: 'x', evidence: 'verified', sources: ['S2#2'] },
        ],
        skills: [],
      },
      ctx({ refs: lessonBuilt.refs, profileMemory: [], chatMemory: [] }),
    );
    expect(out.additions).toEqual([]);
    expect(out.rejected).toHaveLength(3);
  });

  it('does not let a non-lesson profile item through without an admin', () => {
    const out = validateDreamProposals(
      { memory: [{ action: 'add', target: 'profile', text: '以后都这样', reason: 'x', evidence: 'verified', sources: ['S2#2'] }], skills: [] },
      ctx({ refs: lessonBuilt.refs, profileMemory: [], chatMemory: [] }),
    );
    expect(out.additions[0]).toMatchObject({ target: 'chat', downgraded: true });
  });
});
