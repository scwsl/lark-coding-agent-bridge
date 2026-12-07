/** The Feishu error code carried by a Lark SDK error, when there is one. */
export function larkErrorCode(err: unknown): number | undefined {
  const code = (err as { response?: { data?: { code?: unknown } } } | undefined)?.response?.data
    ?.code;
  return typeof code === 'number' ? code : undefined;
}
