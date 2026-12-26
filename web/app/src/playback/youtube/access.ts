/** A membership notice is a valid page, with no recommendations to display. */
export class MusicMembershipNotice extends Error {
  override readonly name = 'MusicMembershipNotice';
}

/** The service refused this operation. A new user action can start another. */
export class YouTubeAccessError extends Error {
  override readonly name: string = 'YouTubeAccessError';
}

export function isYouTubeVerification(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { status, reason } = value as { status?: string; reason?: string };
  if (status === 'OK') return false;
  const text = String(reason ?? '');
  if (/not a bot/i.test(text)) return true;
  // A particular track may be unavailable without restricting other requests.
  if (status === 'AGE_CHECK_REQUIRED' || status === 'AGE_VERIFICATION_REQUIRED' ||
      /(?:confirm|verify) your age|age[- ]restricted|inappropriate for some users|private|country|region|premium/i.test(text)) return false;
  return status === 'LOGIN_REQUIRED' || /sign in to confirm|verify it[’']s you/i.test(text);
}

function clientRejected(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { status, reason } = value as { status?: string; reason?: string };
  return (status === 'UNPLAYABLE' || status === 'ERROR') &&
    /the page needs to be reloaded|not available on this app/i.test(reason ?? '');
}

const denials = new Set<unknown>([401, 403, 429, '401', '403', '429', 'unauthenticated', 'forbidden', 'permission', 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED']);

/** youtubei.js throws a status message. The bridge and API return structured errors. */
export function isYouTubeAccessDenied(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof YouTubeAccessError) return true;
  const { name, status, status_code, code, message, playabilityStatus, error: detail, response, cause } = error as {
    name?: string; playabilityStatus?: unknown; status?: unknown; status_code?: number; code?: unknown; message?: string;
    error?: { code?: unknown; status?: unknown; message?: string }; response?: { status?: unknown }; cause?: Error;
  };
  if (name === 'VerificationRequiredError' ||
      [status, status_code, code, detail?.code, detail?.status, response?.status].some((s) => denials.has(s))) return true;
  if (cause instanceof YouTubeAccessError || clientRejected(playabilityStatus) || isYouTubeVerification(playabilityStatus)) return true;
  const text = message ?? detail?.message ?? cause?.message ?? '';
  return /\b(?:HTTP|status code)\s+(?:401|403|429)\b/i.test(text) || isYouTubeVerification({ reason: text });
}
