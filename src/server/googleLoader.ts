import { JWT, OAuth2Client } from 'google-auth-library';
import type { calendar_v3 } from 'googleapis';

let googleapisModulePromise: Promise<typeof import('googleapis')> | null = null;

export async function getCalendarClient(
  auth: OAuth2Client | JWT
): Promise<calendar_v3.Calendar> {
  if (!googleapisModulePromise) {
    googleapisModulePromise = import('googleapis');
  }
  const { google } = await googleapisModulePromise;
  return google.calendar({ version: 'v3', auth: auth as any });
}

export { JWT, OAuth2Client };
export type { calendar_v3 };
