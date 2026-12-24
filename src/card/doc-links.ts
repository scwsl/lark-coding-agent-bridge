/**
 * Links to HTML documents on the Feishu drive (`https://<tenant>.feishu.cn/file/<token>`)
 * open in the system browser instead of inside Feishu (owner, 2026-12-24).
 * The desktop client keeps a list of query parameters that make it hand a URL
 * to the browser; `lk_jump_to_browser=true` is one of them. It is not in the
 * public docs: a client that doesn't know it just opens the link as before.
 */
const DRIVE_FILE_URL_RE =
  /https:\/\/[\w-]+\.(?:feishu\.cn|larksuite\.com)\/file\/[A-Za-z0-9]+(?:\?[^\s()<>[\]"'`#，。；、）】」]*)?/g;
const PARAM = 'lk_jump_to_browser=true';

export function openDocsInBrowser(text: string): string {
  if (!text.includes('/file/')) return text;
  return text.replace(DRIVE_FILE_URL_RE, (url) => {
    if (url.includes('lk_jump_to_browser=')) return url;
    if (!url.includes('?')) return `${url}?${PARAM}`;
    return /[?&]$/.test(url) ? `${url}${PARAM}` : `${url}&${PARAM}`;
  });
}
