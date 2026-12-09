import { describe, expect, it } from 'vitest';
import { entities, errorLines, hookQuery, knowledgeUse } from '../../../src/knowledge/hook-query.js';

describe('hookQuery', () => {
  it('searches with the skill a call opens', () => {
    expect(hookQuery('Skill', { skill: 'antelope:tcpdump' })).toEqual({ query: 'antelope tcpdump', skill: 'antelope:tcpdump' });
    expect(hookQuery('Read', { file_path: '/x/skills/antelope-tcpdump/SKILL.md' })).toEqual({ query: 'antelope tcpdump', skill: 'antelope-tcpdump' });
  });

  it('searches nothing for plumbing and for reads of the knowledge itself', () => {
    expect(hookQuery('Bash', { command: 'ls -la && git status' })).toBeUndefined();
    expect(hookQuery('Read', { file_path: '/src/app.ts' })).toBeUndefined();
    expect(hookQuery('Grep', { pattern: 'x', path: '/u/.lark-channel/profiles/claude/knowledge/notes/global' })).toBeUndefined();
    expect(hookQuery('Bash', { command: 'grep -ril 0x04 /u/.lark-channel/profiles/claude/knowledge/notes/global' })).toBeUndefined();
    expect(hookQuery('WebFetch', { url: 'https://x' })).toBeUndefined();
  });

  it('searches with the SN, frame, Jira key and script of a command, and the errors it returned', () => {
    const q = hookQuery(
      'Bash',
      { command: 'bash scripts/prodq.sh eur mysql "select * from sys_device where sn=\'ALB001022060555\'" # ANTELOPE-8827 0x15' },
      { stdout: 'ok', stderr: 'ERROR 1045 (28000): Access denied for user' },
    );
    expect(q?.query).toContain('ALB001022060555');
    expect(q?.query).toContain('0x15');
    expect(q?.query).toContain('ANTELOPE-8827');
    expect(q?.query).toContain('prodq');
    expect(q?.query).toContain('sys_device');
    expect(q?.query).toContain('Access denied');
  });

  it('searches with a Grep pattern, its regex syntax dropped', () => {
    expect(hookQuery('Grep', { pattern: 'Report regen for sysSn=\\w+' })?.query).toBe('Report regen for sysSn=');
  });
});

describe('entities / errorLines', () => {
  it('keeps regions and services', () => {
    expect(entities('kubectl get pods -n prod-eur | grep antelope-asset-report')).toEqual(
      expect.arrayContaining(['antelope-asset-report', 'prod-eur', 'kubectl get pods']),
    );
  });

  it('reads error lines of a string or a Bash result', () => {
    expect(errorLines('fine\n{"code": 6134, "msg": "设备不存在"}')).toEqual(['{"code": 6134, "msg": "设备不存在"}']);
    expect(errorLines({ stdout: 'all good' })).toEqual([]);
    expect(errorLines(' Test Files  1 failed | 13 passed (14)\n      Tests  1 failed | 104 passed (105)\nTests run: 104, Failures: 1, Errors: 0')).toEqual([]);
    expect(errorLines('Tests  1 failed | 104 passed (105)\nError: connect ECONNREFUSED 127.0.0.1:3306')).toEqual(['Error: connect ECONNREFUSED 127.0.0.1:3306']);
  });
});

describe('knowledgeUse', () => {
  const notes = '/u/.lark-channel/profiles/claude/knowledge/notes';
  it('names the notes a Read or a shell read opens', () => {
    expect(knowledgeUse('Read', { file_path: `${notes}/global/ev-charger--generation.md` })).toEqual({ read: ['global/ev-charger--generation'] });
    expect(knowledgeUse('Bash', { command: `sed -n 1,40p ${notes}/global/a--b.md; cat ~/.lark-channel/profiles/claude/knowledge/notes/oc_x/c.md` })).toEqual({
      read: ['global/a--b', 'oc_x/c'],
    });
  });

  it('takes a grep over the notes as the agent searching on its own', () => {
    expect(knowledgeUse('Grep', { pattern: '充电桩', path: `${notes}/global` })).toEqual({ grep: '充电桩' });
    expect(knowledgeUse('Bash', { command: `grep -ril 0x04 ${notes}/global ${notes}/global-external` })).toEqual({
      grep: `grep -ril 0x04 ${notes}/global ${notes}/global-external`,
    });
  });

  it('ignores everything else, skills under the knowledge directory included', () => {
    expect(knowledgeUse('Read', { file_path: '/src/app.ts' })).toBeUndefined();
    expect(knowledgeUse('Read', { file_path: '/u/.lark-channel/profiles/claude/knowledge/skills/x/SKILL.md' })).toBeUndefined();
    expect(hookQuery('Read', { file_path: '/u/.lark-channel/profiles/claude/knowledge/skills/antelope-x/SKILL.md' })).toEqual({
      query: 'antelope x',
      skill: 'antelope-x',
    });
    expect(knowledgeUse('Bash', { command: 'ls -la' })).toBeUndefined();
  });
});
