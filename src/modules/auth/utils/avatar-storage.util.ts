export const LOCAL_AVATAR_PREFIX = '/api/v1/auth/avatars/';

const AVATAR_STORAGE_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function assertValidAvatarStorageKey(key: string): void {
  if (!AVATAR_STORAGE_KEY_PATTERN.test(key)) throw new Error('Invalid avatar storage key');
}

export function extractLocalAvatarStorageKey(avatarUrl: string | null | undefined): string | null {
  if (!avatarUrl?.startsWith(LOCAL_AVATAR_PREFIX)) return null;
  const key = avatarUrl.slice(LOCAL_AVATAR_PREFIX.length);
  return AVATAR_STORAGE_KEY_PATTERN.test(key) ? key : null;
}
