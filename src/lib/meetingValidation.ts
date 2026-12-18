/**
 * Client-safe meeting URL validation and error definitions
 */

export class MeetingProviderUnavailableError extends Error {
  code = 'MEETING_PROVIDER_UNAVAILABLE';
  statusCode = 503;

  constructor(
    message = "The video room isn't available right now. Please try again shortly or contact the church office."
  ) {
    super(message);
    this.name = 'MeetingProviderUnavailableError';
  }
}

const ALLOWED_ZOOM_DOMAINS = ['zoom.us', 'zoomgov.com'] as const;
const GOOGLE_MEET_CODE_PATH_REGEX = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i;

export function isZoomMeetingUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_ZOOM_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
}

export function validateMeetingUrl(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'meet.google.com') {
      const pathname = parsed.pathname.toLowerCase();
      if (pathname === '/new' || pathname.startsWith('/new/')) {
        return false;
      }
      return GOOGLE_MEET_CODE_PATH_REGEX.test(pathname);
    }
    return isZoomMeetingUrl(trimmed);
  } catch {
    return false;
  }
}
