export const MAX_MOBILE_POST_LENGTH = 500;

export function clampMobilePostDraft(
  value: string,
  maxLength = MAX_MOBILE_POST_LENGTH,
): string {
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function buildMentionDraft(
  mention: string,
  content: string,
  maxLength = MAX_MOBILE_POST_LENGTH,
): string | null {
  const next = `${mention} ${content}`;
  return next.length <= maxLength ? next : null;
}
