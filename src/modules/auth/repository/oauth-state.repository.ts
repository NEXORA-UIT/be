import { redis } from '../../../infrastructure/redis/client.js';
import { AUTH_CACHE_KEY } from '../utils/auth.constants.js';

export type OAuthLoginState =
  | {
      provider: 'GOOGLE';
      codeVerifier: string;
    }
  | {
      provider: 'GITHUB';
      mode: 'login' | 'connect_repo' | 'link_account';
      userId?: string;
      boardId?: string;
      returnTo?: string;
    };

export const oauthStateRepository = {
  async save(tokenHash: string, state: OAuthLoginState, ttlSeconds: number) {
    const key = AUTH_CACHE_KEY.oauthLogin(tokenHash);
    const value = JSON.stringify(state);
    await redis.set(key, value, { EX: ttlSeconds });
  },

  async peek(tokenHash: string): Promise<OAuthLoginState | null> {
    const value = await redis.get(AUTH_CACHE_KEY.oauthLogin(tokenHash));
    return value ? JSON.parse(value) : null;
  },

  async consume(tokenHash: string) {
    const key = AUTH_CACHE_KEY.oauthLogin(tokenHash);
    const value = await redis.getDel(key);
    if (!value) return null;
    return JSON.parse(value) as OAuthLoginState;
  },
};
