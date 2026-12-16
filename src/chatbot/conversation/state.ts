import path from 'path';
import { ROOT_DIR as __dirname } from '../../config/paths';

export const SESSIONS_CACHE_FILE = path.resolve(__dirname, '.zalo_sessions.json');
export const CHAT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface ZaloUserSession {
  sessionId?: string;
  /** Stable primary identity for linked Zalo customer IDs, when known. */
  canonicalCustomerId?: string;
  sessionStartedAt?: number;
  history: Array<{ role: 'user' | 'model'; content: string }>;
  currentInfo: any;
  lastActive: number;
  humanTakeover?: boolean;
  humanTakeoverBy?: string;
  humanTakeoverAt?: number;
  lastBotMessageAt?: number;
  lastCustomerMessageAt?: number;
  idleFollowUpSent?: boolean;
  consecutiveSpamCount: number;
  customerMessageCount: number;
  isPaused: boolean;
  pauseReason: string | null;
  pausedAt: string | null;
  /** Message IDs persisted for the lifetime of this fixed 24-hour session. */
  processedCustomerMessageIds: string[];
  /** Express Basic summary send state, persisted with this fixed 24-hour chat session. */
  expressBasicSummaryStatus?: 'PENDING' | 'UNKNOWN' | 'COMPLETED';
  expressBasicSummaryAt?: number;
}

export const zaloUserSessions = new Map<string, ZaloUserSession>();
