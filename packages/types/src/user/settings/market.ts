/** OIDC clients LobeHub signs in to Market with */
export type MarketOIDCClientId = 'lobechat-com' | 'lobehub-desktop';

/**
 * Market authentication tokens
 */
export interface MarketAuthTokens {
  /**
   * Access token for Market API requests
   */
  accessToken?: string;
  /**
   * OIDC client that issued the tokens; a refresh must present the same client
   */
  clientId?: MarketOIDCClientId;
  /**
   * Token expiration timestamp (milliseconds since epoch)
   */
  expiresAt?: number;
  /**
   * Refresh token for renewing access tokens
   */
  refreshToken?: string;
}
