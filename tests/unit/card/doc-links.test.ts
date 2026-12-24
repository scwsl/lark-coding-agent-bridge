import { describe, expect, it } from 'vitest';
import { openDocsInBrowser } from '../../../src/card/doc-links.js';

const URL = 'https://alphaess.feishu.cn/file/V27qbGYXUo5zsrxhxZzcnlBznDb';
const OUT = `${URL}?lk_jump_to_browser=true`;

describe('openDocsInBrowser', () => {
  it('marks drive file links, markdown and bare', () => {
    expect(openDocsInBrowser(`见 [报告](${URL})，或 ${URL}。`)).toBe(`见 [报告](${OUT})，或 ${OUT}。`);
    expect(openDocsInBrowser(`<a href="${URL}">x</a>`)).toBe(`<a href="${OUT}">x</a>`);
  });

  it('keeps an existing query and fragment', () => {
    expect(openDocsInBrowser(`(${URL}?from=im#h2)`)).toBe(`(${URL}?from=im&lk_jump_to_browser=true#h2)`);
    expect(openDocsInBrowser(`(${URL}#h2)`)).toBe(`(${OUT}#h2)`);
  });

  it('is idempotent', () => {
    expect(openDocsInBrowser(openDocsInBrowser(`[a](${URL}) ${URL}?`))).toBe(openDocsInBrowser(`[a](${URL}) ${URL}?`));
  });

  it('leaves every other link alone', () => {
    for (const t of [
      '[多维表格](https://alphaess.feishu.cn/base/Fv1NbZwG9a6wsrsZWVzcZ4bLn6c)',
      '[文档](https://alphaess.feishu.cn/docx/AbC123)',
      '[PR](https://github.com/alphaess-developer/antelope/pull/6972)',
      '/tmp/file/abc',
    ]) expect(openDocsInBrowser(t)).toBe(t);
  });
});
