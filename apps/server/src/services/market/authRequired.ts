/**
 * What a tool tells the model when LobeHub Market rejected the user's Market
 * authorization. Without it the model reads a bare `unauthorized` and tells the
 * user their LobeHub login expired, to refresh the page or to ask an admin —
 * none of which reconnects Market. The model restates it in the user's language.
 */
export const MARKET_AUTH_REQUIRED_TOOL_MESSAGE =
  "LobeHub Market authorization is missing or expired. This is the user's Market account connection, not their LobeHub login. Ask the user to reconnect their Market account in Settings → Credentials, then retry. Do not suggest refreshing the page, signing in to LobeHub again, or contacting an administrator.";
