import 'dotenv/config';
import express from 'express';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  getAggregateVotesInPollMessage,
  getContentType,
  jidNormalizedUser,
  prepareWAMessageMedia,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import webp from 'node-webpmux';
import ytSearch from 'yt-search';
import axios from 'axios';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration (Strictly Environment-Driven — No Hardcoded Personal Numbers)
// ---------------------------------------------------------------------------
const BOT_NAME = 'Bunny WA Bot';
const PORT = Number(process.env.PORT) || 8000;
const AUTH_DIR_NAME = process.env.AUTH_DIR || 'auth_info';
const AUTH_DIR = path.resolve(AUTH_DIR_NAME);
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '.';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const LOG_NUMBER_DIGITS = (process.env.LOG_NUMBER || '').replace(/\D/g, '');
const CONFIGURED_LOG_JID = LOG_NUMBER_DIGITS ? `${LOG_NUMBER_DIGITS}@s.whatsapp.net` : '';
const LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
const TIMEZONE = 'Asia/Colombo';

const GITHUB_COMMIT_API_URL =
  process.env.UPDATE_COMMIT_API_URL ||
  'https://api.github.com/repos/new-dagaya/Bunny/commits/main';
const GITHUB_UPDATE_ZIP_URL =
  process.env.UPDATE_ZIP_URL ||
  'https://github.com/new-dagaya/Bunny/archive/refs/heads/main.zip';
const LAST_COMMIT_FILE = path.resolve('last_commit.txt');
const RESTART_PENDING_FILE = path.resolve('restart_pending.json');
const RESTART_PENDING_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes recency guard for restart_pending.json
const ANTILINK_FILE = path.resolve('antilink_groups.json');
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';

const MAX_VIDEO_BYTES = 60 * 1024 * 1024; // 60 MB limit to protect 512 MB RAM
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB image safety limit
const MAX_MESSAGE_CACHE = 600; // Bounded store for Anti-Delete & Anti-Edit (trimmed for Koyeb 512 MB)
const MESSAGE_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2-hour TTL eviction for messageCache
const MAX_POLL_CACHE = 60;
const MAX_STATUS_POLL_CACHE = 40;
const STATUS_CACHE_DIR = path.join(os.tmpdir(), 'bunny_status');
const MAX_FRIEND_STATUS_SENDERS = 60;
const MAX_FRIEND_STATUS_ITEMS = 15;
const POLL_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour (keeps /tmp & caches lean on Koyeb 512 MB)
const TEMP_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
const RESOURCE_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const HIGH_USAGE_THRESHOLD_PCT = 85;
const RESTART_POLL_OPTION = '🔄 Restart Bot Now';
const STATUS_OPT_SEEN = '👁️ Seen (Mark as Viewed)';
const STATUS_OPT_SEEN_LIKE = '💚 Seen with Like';
const STATUS_OPT_DOWNLOAD = '📥 Download to Gallery';
const STATUS_OPT_DELETE = '🗑️ Delete / Revoke';
const CLEANUP_EXTS = new Set([
  '.mp4',
  '.mp3',
  '.m4a',
  '.webm',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

const WebpImage = webp?.Image || webp?.default?.Image;
const rawExecFileAsync = promisify(execFile);
const HEAVY_BINARIES = new Set(['ffmpeg', 'yt-dlp']);

// Lightweight zero-dependency semaphore to cap heavy CPU/RAM concurrency on Koyeb 512 MB
function createSemaphore(maxConcurrent) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= maxConcurrent || queue.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return {
    run: (fn) =>
      new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        next();
      }),
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
  };
}

const heavyJobSemaphore = createSemaphore(1); // Max 1 concurrent ffmpeg / yt-dlp process
const downloadSemaphore = createSemaphore(2); // Max 2 concurrent media downloads

function execFileAsync(file, args, options) {
  if (HEAVY_BINARIES.has(String(file || '').toLowerCase())) {
    return heavyJobSemaphore.run(() => rawExecFileAsync(file, args, options));
  }
  return rawExecFileAsync(file, args, options);
}

// Safely parse Baileys protobuf fileLength (number | string | Long)
function getDeclaredFileLength(mediaNode) {
  const fl = mediaNode?.fileLength;
  if (fl == null) return 0;
  if (typeof fl === 'number') return Number.isFinite(fl) ? fl : 0;
  if (typeof fl === 'string') {
    const n = Number(fl);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof fl.toNumber === 'function') {
    const n = fl.toNumber();
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof fl.low === 'number') {
    const high = typeof fl.high === 'number' ? fl.high : 0;
    return high * 0x100000000 + (fl.low >>> 0);
  }
  return 0;
}

function assertMediaWithinLimit(mediaNode, mediaType) {
  const declared = getDeclaredFileLength(mediaNode);
  if (declared <= 0) return;
  const limit = mediaType === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (declared > limit) {
    throw new Error(
      `Media (${(declared / 1024 / 1024).toFixed(1)} MB) exceeds ${(limit / 1024 / 1024).toFixed(0)} MB Koyeb safety limit.`
    );
  }
}

const logger = pino({ level: LOG_LEVEL });

const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const YT_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Referer: 'https://m.youtube.com/',
};
const MAX_GDRIVE_BYTES = 150 * 1024 * 1024; // 150 MB safety cap for Koyeb 512 MB RAM
const MAX_APK_BYTES = 100 * 1024 * 1024; // 100 MB safety cap for .apk downloads
const MAX_MEDIAFIRE_BYTES = 100 * 1024 * 1024; // 100 MB safety cap for .mediafire downloads
const MAX_DLA_BYTES = 80 * 1024 * 1024; // 80 MB safety cap for universal downloader
const MAX_MEDIA_TOOL_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for .rotate / .cut / .trim
const MAX_REVERSE_BYTES = 15 * 1024 * 1024; // 15 MB safety cap for .reverse (buffers frames in RAM)
const MAX_VIEW_ONCE_CACHE = 50; // Max 50 decrypted view-once items in bounded /tmp/bunny_vo + memory
const MAX_VO_MEMORY_BUFFER_BYTES = 512 * 1024; // Keep only tiny buffers (<= 512 KB) in RAM; larger stay in /tmp/bunny_vo
const VO_CACHE_DIR = path.join(os.tmpdir(), 'bunny_vo');
const MAX_LID_MAP = 600;
const MAX_EDIT_DEDUP = 500;
const FRIEND_STATUS_TTL_MS = 24 * 60 * 60 * 1000; // 24-hour friend status cache TTL
const MAX_STS_POLL_CACHE = 100;
const MAX_STS_ITEM_ACTION_CACHE = 300;
const MAX_ASTICKER_AUDIO_CACHE = 40;
const MAX_ASTICKER_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB max saved opus clip
const MAX_ASTICKER_VIDEO_BYTES = 20 * 1024 * 1024; // 20 MB max input video/audio
const MAX_ASTICKER_DURATION_SEC = 15; // 15s max audio-sticker duration
const ASTICKER_AUDIO_TTL_MS = 30 * 60 * 1000; // 30 minutes TTL
const STATUS_DELETE_GUARD_TTL_MS = 60 * 60 * 1000; // 1 hour TTL for processedStatusDeletes
const MAX_PROCESSED_STATUS_DELETES = 300;
const STS_OPT_LIKE = '💚 Like Status';
const STS_OPT_DELETE = '🗑️ Delete / Revoke';
const AUTO_VIEW_ONCE_ENABLED = process.env.AUTO_VIEW_ONCE !== 'false';
const READMORE_STRING = String.fromCharCode(8206).repeat(4001);

// Bounded in-memory caches
const messageCache = new Map(); // msgId -> { rawMsg, remoteJid, senderJid, senderName, text, mediaType, mimetype, ptt, timestamp }
const viewOnceCache = new Map(); // msgId -> { buffer, mimetype, mediaType, ptt, caption, sender, senderName, senderNumber, chatJid, binPath, metaPath, timestamp }
const lidToPnMap = new Map(); // normalized @lid -> normalized @s.whatsapp.net
const recentEdits = new Set(); // `${targetId}:${newText}` dedup across upsert/update
const groupNameCache = new Map();
const savedViewOnceIds = new Set();
const astickerAudioCache = new Map(); // scopeKey -> { buffer, durationSec, mimetype, timestamp }
const pollSelectionStore = new Map(); // pollMsgId -> { kind, chatJid, quotedMsg, pollMessage, options, createdAt, processed }
const statusPollStore = new Map(); // pollMsgId -> { statusKey, forwardedMsgKey, pollMsgKey, pollMessage, logJid, mediaPath, mimetype, caption, mediaType, completedActions, createdAt }
const processedStatusDeletes = new Map(); // guardKey -> timestamp (prevents duplicate delete/revoke bursts)
const friendStatusStore = new Map(); // senderJid -> { senderJid, senderName, senderNumber, items: [{ key, rawMsg, timestamp }] }
const stsPollStore = new Map(); // pollMsgId -> { chatJid, pollMessage, optionMap, completedOptions, createdAt }
const stsItemActionStore = new Map(); // miniPollMsgId -> { statusKey, statusSenderJid, statusMsgKey, headerMsgKey, pollMsgKey, pollMessage, chatJid, completedActions, createdAt }
const restartPollStore = new Map(); // pollMsgId -> { pollMessage, logJid, createdAt, processed }
const antiLinkGroups = new Set();

let activeSocket = null;
let isConnected = false;
let hasSentStartupNotification = false;
let lastResourceAlertAt = 0;
let reconnectAttempts = 0;
let reconnectTimer = null;
let cleanupTimer = null;
let resourceCheckTimer = null;
let isShuttingDown = false;
let isUpdating = false;

// Prevent unexpected rejections/exceptions from crashing the bot process
process.on('unhandledRejection', (reason) => {
  console.error('[process] Unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] Uncaught exception:', err);
});

// Load persisted per-group anti-link state
async function loadAntiLinkGroups() {
  try {
    if (!existsSync(ANTILINK_FILE)) return;
    const raw = await fs.readFile(ANTILINK_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const jid of parsed) {
        if (typeof jid === 'string' && jid.endsWith('@g.us')) antiLinkGroups.add(jid);
      }
    }
  } catch (err) {
    console.warn('[antilink] Could not load persisted groups:', err?.message || err);
  }
}

async function saveAntiLinkGroups() {
  try {
    await fs.writeFile(ANTILINK_FILE, JSON.stringify([...antiLinkGroups], null, 2), 'utf8');
  } catch (err) {
    console.error('[antilink] Failed to persist groups:', err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// Express Keep-Alive & Health Check Server (Koyeb / UptimeRobot)
// ---------------------------------------------------------------------------
const app = express();

app.get('/', (_req, res) => {
  res.status(200).send('Bot is Running!');
});

const healthHandler = (_req, res) => {
  res.status(200).json({
    status: 'alive',
    ok: true,
    bot: BOT_NAME,
    whatsapp: isConnected ? 'connected' : 'connecting',
    cachedMessages: messageCache.size,
    uptime: process.uptime(),
    uptimeSeconds: Math.floor(process.uptime()),
  });
};

app.get('/health', healthHandler);
app.get('/ping', healthHandler);

const SELF_PING_INTERVAL_MS = 14 * 60 * 1000; // 14 minutes (prevents 60m Koyeb sleep)
let selfPingTimer = null;

function resolveSelfHealthUrl() {
  const koyebDomain = (process.env.KOYEB_PUBLIC_DOMAIN || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (koyebDomain) return `https://${koyebDomain}/health`;

  const explicitUrl = (process.env.APP_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (explicitUrl) {
    const normalized = /^https?:\/\//i.test(explicitUrl) ? explicitUrl : `https://${explicitUrl}`;
    return `${normalized}/health`;
  }

  return `http://127.0.0.1:${PORT}/health`;
}

const server = app.listen(PORT, '0.0.0.0', () => {
  const selfHealthUrl = resolveSelfHealthUrl();
  console.log(`[http] ${BOT_NAME} uptime server listening on port ${PORT} | self-ping=${selfHealthUrl}`);

  if (selfPingTimer) clearInterval(selfPingTimer);
  selfPingTimer = setInterval(async () => {
    try {
      await axios.get(selfHealthUrl, { timeout: 10_000 });
    } catch {
      // Silent keep-alive failure — never crash the bot
    }
  }, SELF_PING_INTERVAL_MS);
  if (typeof selfPingTimer.unref === 'function') selfPingTimer.unref();
});

// ---------------------------------------------------------------------------
// Auto Disk Cleanup (every 6 hours — deletes /tmp media files older than 30 min)
// ---------------------------------------------------------------------------
async function cleanupDirectory(dirPath, cutoffMs, isRoot = false) {
  let deletedCount = 0;
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        if (!isRoot || entry.name.startsWith('bunny-')) {
          deletedCount += await cleanupDirectory(fullPath, cutoffMs, false);
          const remaining = await fs.readdir(fullPath).catch(() => ['keep']);
          if (remaining.length === 0) {
            await fs.rmdir(fullPath).catch(() => {});
          }
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CLEANUP_EXTS.has(ext)) continue;
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          await fs.unlink(fullPath);
          deletedCount += 1;
        }
      }
    } catch {
      // Ignore transient permission or race errors on /tmp entries
    }
  }
  return deletedCount;
}

function pruneMessageCache() {
  const cutoff = Date.now() - MESSAGE_CACHE_TTL_MS;
  for (const [key, entry] of messageCache.entries()) {
    if (!entry || entry.timestamp < cutoff) {
      messageCache.delete(key);
    }
  }
  while (messageCache.size > MAX_MESSAGE_CACHE) {
    messageCache.delete(messageCache.keys().next().value);
  }
}

async function pruneStatusCacheDir(olderThanMs = 0) {
  let deleted = 0;
  let entries;
  try {
    entries = await fs.readdir(STATUS_CACHE_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(STATUS_CACHE_DIR, entry.name);
    try {
      const stat = await fs.stat(fullPath);
      files.push({ fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore vanished file
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remaining = files.length;
  for (const file of files) {
    const overLimit = remaining > MAX_STATUS_POLL_CACHE;
    const tooOld = olderThanMs > 0 && file.mtimeMs < olderThanMs;
    if (!overLimit && !tooOld) continue;
    await fs.unlink(file.fullPath).catch(() => {});
    deleted += 1;
    remaining -= 1;
  }
  return deleted;
}

function pruneProcessedStatusDeletes() {
  const cutoff = Date.now() - STATUS_DELETE_GUARD_TTL_MS;
  for (const [k, ts] of processedStatusDeletes.entries()) {
    if (!ts || ts < cutoff) {
      processedStatusDeletes.delete(k);
    }
  }
  while (processedStatusDeletes.size > MAX_PROCESSED_STATUS_DELETES) {
    processedStatusDeletes.delete(processedStatusDeletes.keys().next().value);
  }
}

function claimStatusDeleteGuard(...keys) {
  pruneProcessedStatusDeletes();
  const validKeys = keys.filter(Boolean);
  if (validKeys.length === 0) return false;
  if (validKeys.some((k) => processedStatusDeletes.has(k))) return false;
  const now = Date.now();
  for (const k of validKeys) {
    processedStatusDeletes.set(k, now);
  }
  return true;
}

async function cleanupTmpMedia() {
  const cutoffMs = Date.now() - TEMP_MAX_AGE_MS;
  const removed = await cleanupDirectory('/tmp', cutoffMs, true);
  const voRemoved = await pruneVoCacheDir(Date.now() - 24 * 60 * 60 * 1000);
  const statusRemoved = await pruneStatusCacheDir(Date.now() - 6 * 60 * 60 * 1000);
  pruneMessageCache();
  pruneProcessedStatusDeletes();
  pruneFriendStatuses();
  if (typeof pruneAStickerAudioCache === 'function') pruneAStickerAudioCache();
  if (removed > 0 || voRemoved > 0 || statusRemoved > 0) {
    console.log(
      `[cleanup] Removed ${removed} /tmp, ${voRemoved} bunny_vo, ${statusRemoved} bunny_status stale file(s).`
    );
  }
}

cleanupTimer = setInterval(() => {
  cleanupTmpMedia().catch((err) => console.error('[cleanup] Error:', err?.message || err));
}, CLEANUP_INTERVAL_MS);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

// ---------------------------------------------------------------------------
// General Message, JID & Formatting Helpers
// ---------------------------------------------------------------------------
function normalizeWhatsAppJid(rawJid) {
  if (!rawJid || typeof rawJid !== 'string') return '';
  const trimmed = rawJid.trim();
  if (!trimmed) return '';
  // Strip Baileys multi-device ":device" suffix before normalization
  const atIndex = trimmed.indexOf('@');
  if (atIndex === -1) {
    const digits = trimmed.split(':')[0].replace(/\D/g, '');
    return digits ? `${digits}@s.whatsapp.net` : '';
  }
  const userPart = trimmed.slice(0, atIndex).split(':')[0];
  const domain = trimmed.slice(atIndex + 1).toLowerCase();
  if (domain === 'lid') {
    const lidKey = `${userPart}@lid`;
    const mapped = lidToPnMap.get(lidKey);
    if (mapped && mapped.endsWith('@s.whatsapp.net')) return mapped;
    return lidKey;
  }
  if (domain === 'c.us' || domain === 's.whatsapp.net') {
    const digits = userPart.replace(/\D/g, '');
    return digits ? `${digits}@s.whatsapp.net` : '';
  }
  return jidNormalizedUser(trimmed);
}

function getNormalizedSelfJid(sock) {
  const rawId = sock?.user?.id || '';
  const normalized = normalizeWhatsAppJid(rawId);
  if (normalized.endsWith('@s.whatsapp.net')) return normalized;
  const fallbackDigits = (sock?.user?.phoneNumber || '').replace(/\D/g, '');
  if (fallbackDigits) return `${fallbackDigits}@s.whatsapp.net`;
  return normalized || (rawId ? jidNormalizedUser(rawId) : '');
}

function getOwnerPersonalJid(sock = activeSocket) {
  const rawId = sock?.user?.id || '';
  if (rawId) {
    // Strip multi-device ":device" suffix and normalize to @s.whatsapp.net (if LID is mapped)
    const normalized = normalizeWhatsAppJid(rawId);
    if (normalized.endsWith('@s.whatsapp.net')) return normalized;
    const phoneDigits = (sock?.user?.phoneNumber || '').replace(/\D/g, '');
    if (phoneDigits) return `${phoneDigits}@s.whatsapp.net`;
    const clean = jidNormalizedUser(rawId);
    if (clean.endsWith('@s.whatsapp.net')) return clean;
  }
  if (PAIRING_PHONE) {
    return `${PAIRING_PHONE}@s.whatsapp.net`;
  }
  return rawId ? jidNormalizedUser(rawId) : '';
}

function getLogJid(sock) {
  if (CONFIGURED_LOG_JID) return CONFIGURED_LOG_JID;
  return getOwnerPersonalJid(sock);
}

function unwrapMessage(m) {
  let current = m;
  for (let i = 0; i < 12 && current && typeof current === 'object'; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else {
      break;
    }
  }
  return current;
}

function extractText(messageObj, depth = 0) {
  if (!messageObj || typeof messageObj !== 'object' || depth > 10) return '';

  const direct =
    messageObj.conversation ||
    messageObj.extendedTextMessage?.text ||
    messageObj.imageMessage?.caption ||
    messageObj.videoMessage?.caption ||
    messageObj.documentMessage?.caption;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();

  for (const wrapper of [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'editedMessage',
    'documentWithCaptionMessage',
    'deviceSentMessage',
  ]) {
    const inner = messageObj[wrapper]?.message;
    if (inner) {
      const found = extractText(inner, depth + 1);
      if (found) return found;
    }
  }

  if (messageObj.protocolMessage?.editedMessage) {
    return extractText(messageObj.protocolMessage.editedMessage, depth + 1);
  }

  return '';
}

function extractContextInfo(message) {
  const unwrapped = unwrapMessage(message);
  if (!unwrapped) return null;
  return (
    unwrapped.extendedTextMessage?.contextInfo ||
    unwrapped.imageMessage?.contextInfo ||
    unwrapped.videoMessage?.contextInfo ||
    unwrapped.audioMessage?.contextInfo ||
    unwrapped.stickerMessage?.contextInfo ||
    unwrapped.documentMessage?.contextInfo ||
    null
  );
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function formatUptime(uptimeSeconds) {
  const total = Math.max(0, Math.floor(Number(uptimeSeconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${minutes}m`, `${String(seconds).padStart(2, '0')}s`);
  return parts.join(' ');
}

function formatColomboTimestamp(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);
}

function getColomboParts(date = new Date()) {
  const dateStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  }).format(date);
  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);
  const dayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    weekday: 'long',
  }).format(date);
  return { dateStr, timeStr, dayStr };
}

function normalizePhoneNumber(rawInput) {
  const digits = String(rawInput || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 10) {
    return `94${digits.slice(1)}`;
  }
  return digits;
}

function setLidPnMapping(lid, pn) {
  if (!lid || !pn) return;
  try {
    const lidNorm = jidNormalizedUser(String(lid));
    const pnNorm = jidNormalizedUser(String(pn));
    if (!lidNorm.endsWith('@lid') || !pnNorm.endsWith('@s.whatsapp.net')) return;
    if (lidToPnMap.has(lidNorm)) lidToPnMap.delete(lidNorm);
    lidToPnMap.set(lidNorm, pnNorm);
    while (lidToPnMap.size > MAX_LID_MAP) {
      lidToPnMap.delete(lidToPnMap.keys().next().value);
    }
  } catch {
    // Ignore malformed JIDs
  }
}

function recordLidMapping(key) {
  if (!key || typeof key !== 'object') return;
  const pairs = [
    [key.participant, key.participantPn],
    [key.participant, key.participantAlt],
    [key.participant, key.senderPn],
    [key.remoteJid, key.senderPn],
    [key.remoteJid, key.remoteJidAlt],
    [key.remoteJid, key.participantPn],
  ];
  for (const [maybeLid, maybePn] of pairs) {
    if (typeof maybeLid === 'string' && typeof maybePn === 'string') {
      if (maybeLid.includes('@lid') && maybePn.includes('@s.whatsapp.net')) {
        setLidPnMapping(maybeLid, maybePn);
      } else if (maybePn.includes('@lid') && maybeLid.includes('@s.whatsapp.net')) {
        setLidPnMapping(maybePn, maybeLid);
      }
    }
  }
}

function resolveSenderNumber(jid, key = null) {
  if (key) {
    recordLidMapping(key);
    for (const candidate of [key.senderPn, key.participantPn, key.participantAlt, key.remoteJidAlt]) {
      if (typeof candidate === 'string' && candidate.includes('@s.whatsapp.net')) {
        const digits = jidNormalizedUser(candidate).replace('@s.whatsapp.net', '');
        if (/^\d+$/.test(digits)) return `+${digits}`;
      }
    }
  }
  if (!jid) return 'Unknown';
  const normalized = jidNormalizedUser(jid);
  if (normalized.endsWith('@s.whatsapp.net')) {
    return `+${normalized.replace('@s.whatsapp.net', '')}`;
  }
  if (normalized.endsWith('@lid')) {
    const mapped = lidToPnMap.get(normalized);
    if (mapped && mapped.endsWith('@s.whatsapp.net')) {
      return `+${mapped.replace('@s.whatsapp.net', '')}`;
    }
  }
  return normalized;
}

function formatJidNumber(jid) {
  return resolveSenderNumber(jid);
}

function resolveSenderJid(msg) {
  const key = msg?.key || {};
  recordLidMapping(key);
  const remoteJid = key.remoteJid || '';
  if (remoteJid.endsWith('@g.us')) {
    return key.participantPn || key.participantAlt || key.senderPn || key.participant || '';
  }
  return key.senderPn || key.participantPn || key.participantAlt || key.remoteJidAlt || remoteJid;
}

function isOwnerMessage(sock, msg) {
  if (msg.key?.fromMe) return true;
  const ownerJid = sock.user?.id ? normalizeWhatsAppJid(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderRaw = resolveSenderJid(msg);
  const senderJid = senderRaw ? normalizeWhatsAppJid(senderRaw) : '';
  const senderLid = msg.key?.participant?.includes('@lid')
    ? jidNormalizedUser(msg.key.participant)
    : msg.key?.remoteJid?.includes('@lid')
      ? jidNormalizedUser(msg.key.remoteJid)
      : '';
  if (!senderJid && !senderLid) return false;
  return Boolean(
    (ownerJid && senderJid === ownerJid) ||
      (ownerLid && (senderJid === ownerLid || senderLid === ownerLid))
  );
}

async function isGroupAdminOrOwner(sock, msg, metadata = null) {
  if (isOwnerMessage(sock, msg)) return true;
  const remoteJid = msg.key?.remoteJid || '';
  if (!remoteJid.endsWith('@g.us')) return false;
  try {
    const info = metadata || (await sock.groupMetadata(remoteJid));
    const senderRaw = resolveSenderJid(msg);
    const senderJid = senderRaw ? jidNormalizedUser(senderRaw) : '';
    const senderAlt = msg.key?.participant ? jidNormalizedUser(msg.key.participant) : '';
    return info.participants.some((p) => {
      const pid = jidNormalizedUser(p.id);
      const match = (senderJid && pid === senderJid) || (senderAlt && pid === senderAlt);
      return match && (p.admin === 'admin' || p.admin === 'superadmin');
    });
  } catch {
    return false;
  }
}

async function getChatLabel(sock, remoteJid) {
  if (!remoteJid) return 'Unknown Chat';
  if (!remoteJid.endsWith('@g.us')) return 'Private Chat';
  if (groupNameCache.has(remoteJid)) return groupNameCache.get(remoteJid);
  try {
    const metadata = await sock.groupMetadata(remoteJid);
    const subject = metadata?.subject?.trim() || 'Group Chat';
    if (groupNameCache.size >= 200) {
      groupNameCache.delete(groupNameCache.keys().next().value);
    }
    groupNameCache.set(remoteJid, subject);
    return subject;
  } catch {
    return 'Group Chat';
  }
}

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isYouTubeUrl(value) {
  return /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)[\w-]{6,}/i.test(
    String(value || '').trim()
  );
}

async function fetchMediaWithLimit(
  url,
  maxBytes = MAX_VIDEO_BYTES,
  timeoutMs = 60_000,
  extraHeaders = {}
) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': MOBILE_USER_AGENT, ...extraHeaders },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) return null;
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > maxBytes) return null;
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: (res.headers.get('content-type') || '').toLowerCase(),
    };
  } catch {
    return null;
  }
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// 1. Self-Update Command (.update — Owner Only, Alerts to LOG_JID)
// ---------------------------------------------------------------------------
async function extractZipArchive(zipPath, destDir) {
  try {
    await execFileAsync('unzip', ['-oq', zipPath, '-d', destDir], { timeout: 60_000 });
    return;
  } catch {
    // Fall back to Python's stdlib zipfile module
  }
  await execFileAsync('python3', ['-m', 'zipfile', '-e', zipPath, destDir], {
    timeout: 60_000,
  });
}

async function copyUpdatedFiles(sourceDir, targetDir) {
  const authBaseName = path.basename(AUTH_DIR);
  await fs.cp(sourceDir, targetDir, {
    recursive: true,
    force: true,
    filter: (src) => {
      const rel = path.relative(sourceDir, src);
      if (!rel) return true;
      const topSegment = rel.split(path.sep)[0];
      if (
        topSegment === 'auth_info' ||
        topSegment === authBaseName ||
        topSegment === AUTH_DIR_NAME ||
        topSegment === 'node_modules' ||
        topSegment === '.env' ||
        topSegment === '.git' ||
        topSegment === 'last_commit.txt' ||
        topSegment === 'restart_pending.json' ||
        topSegment === 'antilink_groups.json'
      ) {
        return false;
      }
      return true;
    },
  });
}

async function handleUpdateCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const logJid = getLogJid(sock) || chatJid;

  if (!isOwnerMessage(sock, msg)) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only the bot owner can run the update command.' },
      { quoted: msg }
    );
    return;
  }

  if (isUpdating) {
    await sock.sendMessage(
      chatJid,
      { text: 'An update is already in progress. Please wait...' },
      { quoted: msg }
    );
    return;
  }

  isUpdating = true;
  let tempDir = null;
  let previousSha = null;
  let wroteCommitMarkers = false;

  try {
    const commitRes = await fetch(GITHUB_COMMIT_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Bunny-WA-Bot',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!commitRes.ok) {
      throw new Error(`GitHub commit check failed (HTTP ${commitRes.status}).`);
    }

    const data = await commitRes.json();
    const latestSha = String(data?.sha || '').trim();
    const commitMessage = String(data?.commit?.message || 'No commit message').trim();

    if (!latestSha) {
      throw new Error('Could not read latest commit SHA from GitHub.');
    }

    if (existsSync(LAST_COMMIT_FILE)) {
      previousSha = (await fs.readFile(LAST_COMMIT_FILE, 'utf8')).trim();
    }

    if (previousSha && previousSha === latestSha) {
      isUpdating = false;
      await sock.sendMessage(
        chatJid,
        { text: '✅ *Already Up to Date!* No new updates found on GitHub.' },
        { quoted: msg }
      );
      return;
    }

    await sock.sendMessage(
      chatJid,
      {
        text: `🔄 *New Update Found!* Downloading and restarting...\n\nCommit: ${commitMessage}`,
      },
      { quoted: msg }
    );

    await fs.writeFile(LAST_COMMIT_FILE, latestSha, 'utf8');
    await fs.writeFile(RESTART_PENDING_FILE, JSON.stringify({ logJid, sha: latestSha }), 'utf8');
    wroteCommitMarkers = true;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-update-'));
    const zipPath = path.join(tempDir, 'main.zip');
    const extractDir = path.join(tempDir, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });

    const res = await fetch(GITHUB_UPDATE_ZIP_URL, {
      headers: { 'User-Agent': MOBILE_USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`GitHub download failed (HTTP ${res.status}).`);

    const zipBytes = Buffer.from(await res.arrayBuffer());
    if (zipBytes.length === 0) throw new Error('Downloaded update archive was empty.');

    await fs.writeFile(zipPath, zipBytes);
    await extractZipArchive(zipPath, extractDir);

    const extractedEntries = await fs.readdir(extractDir);
    const repoRootName =
      extractedEntries.find((entry) => entry === 'Bunny-main') || extractedEntries[0];
    if (!repoRootName) {
      throw new Error('Extracted archive did not contain repository files.');
    }

    const botSubDir = path.join(extractDir, repoRootName, 'bot');
    const sourceDir = existsSync(botSubDir)
      ? botSubDir
      : path.join(extractDir, repoRootName);

    await copyUpdatedFiles(sourceDir, process.cwd());
    await execFileAsync('npm', ['install', '--legacy-peer-deps'], {
      cwd: process.cwd(),
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });

    console.log('[update] Update complete. Exiting for automatic restart...');
    setTimeout(() => {
      try {
        activeSocket?.end?.(undefined);
      } catch {
        // Ignore close errors
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    }, 800);
  } catch (err) {
    isUpdating = false;
    if (wroteCommitMarkers) {
      await fs.rm(RESTART_PENDING_FILE, { force: true }).catch(() => {});
      if (previousSha) {
        await fs.writeFile(LAST_COMMIT_FILE, previousSha, 'utf8').catch(() => {});
      } else {
        await fs.rm(LAST_COMMIT_FILE, { force: true }).catch(() => {});
      }
    }
    console.error('[update] Failed:', err?.message || err);
    await sock
      .sendMessage(
        chatJid,
        { text: `❌ Update failed: ${err?.message || 'Unknown error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Decorated System Monitor (.sys / .status) & Auto High-Usage Alert Poll
// ---------------------------------------------------------------------------
function buildProgressBar(percent, blocks = 10) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round((clamped / 100) * blocks);
  return '█'.repeat(filled) + '░'.repeat(blocks - filled);
}

async function getTmpDiskStats() {
  try {
    const { stdout } = await execFileAsync('df', ['-h', '/tmp'], { timeout: 5000 });
    const lines = stdout.trim().split('\n');
    if (lines.length >= 2) {
      const cols = lines[1].trim().split(/\s+/);
      if (cols.length >= 5) {
        const pct = Math.max(0, Math.min(100, parseInt(cols[4], 10) || 0));
        return { total: cols[1], used: cols[2], avail: cols[3], percent: pct, ok: true };
      }
    }
  } catch {
    // df unavailable
  }
  return { total: 'N/A', used: 'N/A', avail: 'N/A', percent: 0, ok: false };
}

async function purgeAllTmpFiles() {
  try {
    const entries = await fs.readdir('/tmp', { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join('/tmp', entry.name);
      try {
        if (entry.isDirectory() && entry.name.startsWith('bunny-')) {
          await fs.rm(fullPath, { recursive: true, force: true });
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (CLEANUP_EXTS.has(ext) || entry.name.startsWith('bunny-')) {
            await fs.unlink(fullPath);
          }
        }
      } catch {
        // Skip locked/system files in /tmp
      }
    }
  } catch (err) {
    console.warn('[cleanup] Could not purge /tmp:', err?.message || err);
  }
}

async function checkResourceUsageAndAlert() {
  if (!activeSocket || !isConnected || isShuttingDown) return;
  const sock = activeSocket;
  const logJid = getLogJid(sock);
  if (!logJid) return;

  const rssBytes = process.memoryUsage().rss;
  const ramPct = Math.round((rssBytes / (512 * 1024 * 1024)) * 100);
  const ramUsedMb = (rssBytes / 1024 / 1024).toFixed(1);
  const disk = await getTmpDiskStats();

  const isRamHigh = ramPct > HIGH_USAGE_THRESHOLD_PCT;
  const isDiskHigh = disk.ok && disk.percent > HIGH_USAGE_THRESHOLD_PCT;
  if (!isRamHigh && !isDiskHigh) return;

  if (Date.now() - lastResourceAlertAt < ALERT_COOLDOWN_MS) return;
  lastResourceAlertAt = Date.now();

  try {
    const warning = [
      '⚠️ *High Resource Usage Detected!*',
      `🧠 *RAM:* ${ramUsedMb} / 512 MB (${ramPct}%)`,
      `💾 *Disk (/tmp):* ${disk.used} / ${disk.total} (${disk.percent}%)`,
    ].join('\n');

    await sock.sendMessage(logJid, { text: warning });
    const pollMsg = await sock.sendMessage(logJid, {
      poll: {
        name: '⚠️ High Storage/RAM Alert! Tap below to clean & restart:',
        values: [RESTART_POLL_OPTION],
        selectableCount: 1,
      },
    });

    if (pollMsg?.key?.id) {
      while (restartPollStore.size >= 20) {
        restartPollStore.delete(restartPollStore.keys().next().value);
      }
      restartPollStore.set(pollMsg.key.id, {
        pollMessage: pollMsg.message,
        logJid,
        createdAt: Date.now(),
        processed: false,
      });
    }
  } catch (err) {
    console.error('[monitor] Failed to send high-usage alert:', err?.message || err);
  }
}

resourceCheckTimer = setInterval(() => {
  checkResourceUsageAndAlert().catch((err) => console.error('[monitor] Error:', err?.message || err));
}, RESOURCE_CHECK_INTERVAL_MS);
if (typeof resourceCheckTimer.unref === 'function') resourceCheckTimer.unref();

async function handleSysCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!isOwnerMessage(sock, msg)) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only the bot owner can view system diagnostics.' },
      { quoted: msg }
    );
    return;
  }

  const rssBytes = process.memoryUsage().rss;
  const rssMb = (rssBytes / 1024 / 1024).toFixed(1);
  const ramPercent = Math.min(100, Math.round((rssBytes / (512 * 1024 * 1024)) * 100));
  const disk = await getTmpDiskStats();
  const logJid = getLogJid(sock) || 'Not connected';

  const report = [
    '╭━━〔 🤖 *BUNNY WA BOT — SYSTEM* 〕━━╮',
    '┃',
    `┃ ⏱️ *Uptime:* ${formatUptime(process.uptime())}`,
    '┃',
    `┃ 🧠 *RAM Usage:* ${rssMb} MB / 512 MB`,
    `┃ 📊 [${buildProgressBar(ramPercent)}] ${ramPercent}%`,
    '┃',
    `┃ 💾 *Disk (/tmp):* ${disk.used} / ${disk.total}`,
    `┃ 📊 [${buildProgressBar(disk.percent)}] ${disk.percent}%`,
    '┃',
    `┃ 📩 *Log JID:* ${logJid}`,
    `┃ 🗂️ *Msg Cache:* ${messageCache.size} / ${MAX_MESSAGE_CACHE}`,
    `┃ 🛡️ *Anti-Link Groups:* ${antiLinkGroups.size}`,
    `┃ 🕒 *Time:* ${formatColomboTimestamp(new Date())}`,
    '┃',
    '╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
  ].join('\n');

  await sock.sendMessage(chatJid, { text: report }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// 3. Session Export Command (.session — Owner Only, Private Chat)
// ---------------------------------------------------------------------------
async function restoreSessionFromEnv() {
  const sessionBase64 = (process.env.SESSION_BASE64 || '').trim();
  if (!sessionBase64) return;

  const credsPath = path.join(AUTH_DIR, 'creds.json');
  if (existsSync(credsPath)) return;

  try {
    await fs.mkdir(AUTH_DIR, { recursive: true });
    const decoded = Buffer.from(sessionBase64, 'base64');
    if (decoded.length === 0) {
      console.warn('[auth] SESSION_BASE64 decoded to empty data; skipping restore.');
      return;
    }
    JSON.parse(decoded.toString('utf8'));
    await fs.writeFile(credsPath, decoded);
    console.log(`[auth] Restored ${path.relative(process.cwd(), credsPath)} from SESSION_BASE64.`);
  } catch (err) {
    console.error('[auth] Failed to restore SESSION_BASE64:', err?.message || err);
  }
}

async function handleSessionCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!isOwnerMessage(sock, msg)) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only the bot owner can run the session command.' },
      { quoted: msg }
    );
    return;
  }

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const credsPath = path.join(AUTH_DIR, 'creds.json');
  try {
    const rawCreds = await fs.readFile(credsPath);
    const base64 = rawCreds.toString('base64');

    await sock.sendMessage(ownerJid, {
      text: '*SESSION_BASE64*\nCopy the message below and paste it into your Koyeb `SESSION_BASE64` environment variable for permanent login across restarts (keep it private!).',
    });
    await sock.sendMessage(ownerJid, { text: base64 });

    if (jidNormalizedUser(chatJid) !== ownerJid) {
      await sock.sendMessage(
        chatJid,
        { text: 'Sent your `SESSION_BASE64` string to your private chat.' },
        { quoted: msg }
      );
    }
  } catch (err) {
    console.error('[session] Failed to export creds.json:', err?.message || err);
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not read session credentials: ${err?.message || 'Unknown error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 4. Local yt-dlp Helper & Facebook / Instagram / TikTok Downloaders
// ---------------------------------------------------------------------------
function isValidMediaBuffer(buffer, minBytes = 10 * 1024, contentType = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < minBytes || buffer.length > MAX_VIDEO_BYTES) {
    return false;
  }
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
    return false;
  }
  const head = buffer.subarray(0, 64).toString('utf8').trimStart();
  if (
    head.startsWith('<!DOCTYPE') ||
    head.startsWith('<html') ||
    head.startsWith('{') ||
    head.startsWith('[')
  ) {
    return false;
  }
  return true;
}

async function downloadVideoWithYtDlp(url, extraArgs = []) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-ytdlp-'));
  const outPath = path.join(tempDir, 'video.mp4');
  try {
    await execFileAsync(
      'yt-dlp',
      [
        '--force-ipv4',
        ...extraArgs,
        '-f',
        'best[ext=mp4]/best',
        '--max-filesize',
        '60M',
        '--no-playlist',
        '-o',
        outPath,
        url,
      ],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
    );

    const files = await fs.readdir(tempDir);
    const targetFile = files.find((f) => /\.mp4$/i.test(f)) || files[0];
    if (!targetFile) throw new Error('yt-dlp produced no output file.');
    const stat = await fs.stat(path.join(tempDir, targetFile));
    if (stat.size > MAX_VIDEO_BYTES) {
      throw new Error(`yt-dlp output (${(stat.size / 1024 / 1024).toFixed(1)} MB) exceeds 60 MB limit.`);
    }
    const buffer = await fs.readFile(path.join(tempDir, targetFile));
    if (!isValidMediaBuffer(buffer, 10 * 1024)) {
      throw new Error('yt-dlp output failed media validation.');
    }
    return buffer;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function extractFacebookVideoUrl(payload) {
  const candidates = [];
  const data = payload?.data ?? payload?.result ?? payload;

  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item === 'string' && isHttpUrl(item)) {
        candidates.push({ url: item, score: 1 });
      } else if (item && typeof item === 'object') {
        const u = item.url || item.download || item.download_url || item.link;
        if (isHttpUrl(u)) {
          const resLabel = String(item.resolution || item.quality || '').toLowerCase();
          candidates.push({ url: u, score: /hd|1080|720/.test(resLabel) ? 3 : 2 });
        }
      }
    }
  } else if (data && typeof data === 'object') {
    for (const [key, score] of [
      ['hd', 4],
      ['hd_url', 4],
      ['HD', 4],
      ['url', 3],
      ['sd', 2],
      ['sd_url', 2],
      ['SD', 2],
      ['download', 2],
      ['video', 2],
    ]) {
      const u = data[key];
      if (isHttpUrl(u)) candidates.push({ url: u, score });
    }
    if (Array.isArray(data.url)) {
      for (const item of data.url) {
        if (isHttpUrl(item?.url)) candidates.push({ url: item.url, score: 3 });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url || null;
}

// 4-Step Facebook Downloader: redirect resolve -> siputzx -> vreden -> agatz -> yt-dlp
async function handleFacebookCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/(facebook\.com|fb\.watch|fb\.gg)/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}fb <public Facebook video/reel/share URL>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  // Resolve redirects for story.php, share/, fb.watch, and reel/ links
  let resolvedUrl = trimmedUrl;
  try {
    const redirectRes = await axios.get(trimmedUrl, {
      maxRedirects: 5,
      validateStatus: () => true,
      timeout: 15_000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      responseType: 'stream',
    });
    resolvedUrl = redirectRes.request?.res?.responseUrl || trimmedUrl;
    redirectRes.data?.destroy?.();
  } catch (err) {
    console.warn('[fb] Redirect resolution skipped:', err?.message || err);
  }

  const fbApis = [
    `https://api.siputzx.my.id/api/d/fbdl?url=${encodeURIComponent(resolvedUrl)}`,
    `https://api.vreden.my.id/api/fbdl?url=${encodeURIComponent(resolvedUrl)}`,
    `https://api.agatz.xyz/api/facebook?url=${encodeURIComponent(resolvedUrl)}`,
  ];

  // Steps 1–3: API fallback chain
  for (const endpoint of fbApis) {
    try {
      const res = await fetch(endpoint, {
        headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const videoUrl = extractFacebookVideoUrl(json);
      if (!videoUrl) throw new Error('No MP4 URL in response.');

      const media = await fetchMediaWithLimit(videoUrl, MAX_VIDEO_BYTES, 60_000);
      if (!media || !isValidMediaBuffer(media.buffer, 20 * 1024, media.contentType)) {
        throw new Error('Downloaded video failed validation (> 20 KB MP4).');
      }

      await sock.sendMessage(
        chatJid,
        { video: media.buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
        { quoted: msg }
      );
      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
      return;
    } catch (err) {
      console.warn(`[fb] API failed (${endpoint.split('?')[0]}):`, err?.message || err);
    }
  }

  // Step 4: yt-dlp CLI fallback with desktop User-Agent
  try {
    const buffer = await downloadVideoWithYtDlp(resolvedUrl, [
      '--user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    ]);
    if (!isValidMediaBuffer(buffer, 20 * 1024)) {
      throw new Error('yt-dlp FB output smaller than 20 KB.');
    }
    await sock.sendMessage(
      chatJid,
      { video: buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[fb] All 4 steps failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not download that Facebook video. Make sure it is public and try again.' },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

const IG_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const IG_FETCH_HEADERS = {
  'User-Agent': IG_BROWSER_UA,
  Referer: 'https://www.instagram.com/',
};

function cleanInstagramUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    // Drop tracking query params (?igsh=..., ?dmpr=..., ?utm_source=..., etc.) and hash
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0].split('#')[0];
  }
}

function isLikelyInstagramMediaUrl(url) {
  if (!isHttpUrl(url)) return false;
  // Exclude Instagram webpage links themselves
  if (/^https?:\/\/(?:www\.)?(?:instagram\.com|instagr\.am)\/(?:p|reel|reels|tv|stories|share)\//i.test(url)) {
    return false;
  }
  return true;
}

function extractInstagramUrlsDeep(node, results = [], seen = new Set(), depth = 0, hintType = '') {
  if (node == null || depth > 8 || results.length >= 20) return results;

  if (typeof node === 'string') {
    const candidate = node.trim();
    const isDirectMediaExt = /\.(?:mp4|jpg|jpeg|webp)(?:[?#]|$)/i.test(candidate);
    if (isDirectMediaExt && isLikelyInstagramMediaUrl(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      results.push({ url: candidate, hintType });
    }
    return results;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      extractInstagramUrlsDeep(item, results, seen, depth + 1, hintType);
    }
    return results;
  }

  if (typeof node === 'object') {
    const localHint = String(
      node.type || node.mediaType || node.media_type || node.mimetype || node.mimeType || hintType || ''
    ).toLowerCase();

    // Prioritize explicit media URL keys first (handles signed CDN URLs without .mp4/.jpg suffix)
    for (const key of ['video_url', 'video', 'download_url', 'downloadUrl', 'image_url', 'url', 'link']) {
      const val = node[key];
      if (typeof val === 'string' && isLikelyInstagramMediaUrl(val.trim()) && !seen.has(val.trim())) {
        const cleanVal = val.trim();
        // Skip thumbnail/avatar keys handled separately; accept explicit media fields
        seen.add(cleanVal);
        results.push({ url: cleanVal, hintType: localHint });
      }
    }

    for (const [key, val] of Object.entries(node)) {
      if (/^(thumbnail|thumb|avatar|profile_pic|cover|icon)$/i.test(key)) continue;
      if (val && (typeof val === 'object' || typeof val === 'string')) {
        extractInstagramUrlsDeep(val, results, seen, depth + 1, localHint);
      }
    }
  }

  return results;
}

function normalizeInstagramMediaList(payload, preferredRoot = null) {
  const roots = [preferredRoot, payload].filter((r) => r != null);
  const items = [];
  const seen = new Set();
  for (const root of roots) {
    extractInstagramUrlsDeep(root, items, seen, 0, '');
    if (items.length > 0) break;
  }
  return items;
}

async function sendInstagramMediaItems(sock, chatJid, msg, items) {
  let sentCount = 0;
  for (const item of items.slice(0, 10)) {
    const media = await fetchMediaWithLimit(item.url, MAX_VIDEO_BYTES, 60_000, IG_FETCH_HEADERS);
    if (!media || !isValidMediaBuffer(media.buffer, 10 * 1024, media.contentType)) continue;

    if (sentCount > 0) {
      await new Promise((r) => setTimeout(r, 1500));
    }

    const isVideo =
      item.hintType.includes('video') ||
      media.contentType.includes('video') ||
      /\.mp4(?:[?#]|$)/i.test(item.url);

    const caption = sentCount === 0 ? 'Downloaded via Bunny Bot' : undefined;
    if (isVideo) {
      await sock.sendMessage(
        chatJid,
        { video: media.buffer, mimetype: 'video/mp4', caption },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(
        chatJid,
        {
          image: media.buffer,
          mimetype: media.contentType.startsWith('image/') ? media.contentType : 'image/jpeg',
          caption,
        },
        { quoted: msg }
      );
    }
    sentCount += 1;
  }
  return sentCount;
}

// 6-Source Instagram Multi-API Fallback Chain + yt-dlp Fallback
async function handleInstagramCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/(instagram\.com|instagr\.am)/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}ig <Instagram post/reel URL>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  // Follow /share/ redirects first, then strip tracking query parameters
  let resolvedUrl = trimmedUrl;
  if (/\/share\//i.test(trimmedUrl)) {
    try {
      const redirectRes = await axios.get(trimmedUrl, {
        maxRedirects: 5,
        validateStatus: () => true,
        timeout: 15_000,
        headers: { 'User-Agent': IG_BROWSER_UA },
        responseType: 'stream',
      });
      resolvedUrl = redirectRes.request?.res?.responseUrl || trimmedUrl;
      redirectRes.data?.destroy?.();
    } catch (err) {
      console.warn('[ig] /share/ redirect resolve skipped:', err?.message || err);
    }
  }
  const cleanUrl = cleanInstagramUrl(resolvedUrl);

  const igSources = [
    {
      name: 'siputzx',
      url: `https://api.siputzx.my.id/api/d/igdl?url=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.data ?? data,
      timeoutMs: 15_000,
    },
    {
      name: 'eliteprotech',
      url: `https://api.eliteprotech.site/download/instagram?url=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.result ?? data?.url ?? data?.data ?? data,
      timeoutMs: 15_000,
    },
    {
      name: 'nexoracle',
      url: `https://api.nexoracle.com/downloader/insta?apikey=free&url=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.result ?? data,
      timeoutMs: 15_000,
    },
    {
      name: 'ryzendesu',
      url: `https://api.ryzendesu.vip/api/downloader/igdl?url=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.data ?? data,
      timeoutMs: 15_000,
    },
    {
      name: 'akuari',
      url: `https://api.akuari.my.id/downloader/igdl?link=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.respon ?? data,
      timeoutMs: 15_000,
    },
    // Timeout-guarded fallback endpoint (btch-downloader-api-green.vercel.app)
    {
      name: 'btch-fallback',
      url: `https://btch-downloader-api-green.vercel.app/api/download/instagram?url=${encodeURIComponent(cleanUrl)}`,
      pick: (data) => data?.normalized?.media ?? data?.result ?? data,
      timeoutMs: 12_000,
    },
  ];

  // Steps 1–6: Sequential API fallback chain (each timeout-guarded)
  for (let i = 0; i < igSources.length; i += 1) {
    const source = igSources[i];
    try {
      const res = await fetch(source.url, {
        headers: { Accept: 'application/json', 'User-Agent': IG_BROWSER_UA },
        signal: AbortSignal.timeout(source.timeoutMs || 15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const preferred = source.pick(json);
      const items = normalizeInstagramMediaList(json, preferred);
      if (items.length === 0) throw new Error('No direct media URLs extracted.');
      const sent = await sendInstagramMediaItems(sock, chatJid, msg, items);
      if (sent === 0) throw new Error('All extracted media URLs failed download/validation.');
      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
      return;
    } catch (err) {
      console.warn(`[ig] Source ${i + 1} (${source.name}) failed:`, err?.message || err);
    }
  }

  // Step 7: Final yt-dlp fallback into /tmp (cleaned up in finally)
  try {
    const buffer = await downloadVideoWithYtDlp(cleanUrl, ['--user-agent', IG_BROWSER_UA]);
    await sock.sendMessage(
      chatJid,
      { video: buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[ig] All 7 Instagram sources failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not download that Instagram post/reel. Make sure it is public and try again.' },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

async function handleTikTokCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/tiktok\.com/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}tiktok <public TikTok URL>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const apiUrl = new URL(TIKTOK_API_URL);
    apiUrl.searchParams.set('url', trimmedUrl);
    apiUrl.searchParams.set('hd', '1');

    const res = await fetch(apiUrl.toString(), {
      headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`TikTok API HTTP ${res.status}`);

    const payload = await res.json();
    const data = payload?.data;
    if (payload?.code !== 0 || !data) {
      throw new Error(payload?.msg || 'TikTok video could not be retrieved.');
    }

    let videoLink = data.hdplay || data.play || data.wmplay;
    if (!videoLink || typeof videoLink !== 'string') throw new Error('No downloadable MP4 link.');
    if (videoLink.startsWith('/')) videoLink = `https://www.tikwm.com${videoLink}`;

    const media = await fetchMediaWithLimit(videoLink, MAX_VIDEO_BYTES, 60_000);
    if (!media) throw new Error('Failed to download TikTok MP4 (empty or > 60 MB).');

    const title = data.title?.trim() || 'TikTok Video';
    const authorName = data.author?.nickname || data.author?.unique_id || 'Unknown';
    const duration = data.duration ? formatDuration(data.duration) : null;
    const captionLines = [`*${title}*`, `Author: ${authorName}`];
    if (duration) captionLines.push(`Duration: ${duration}`);

    await sock.sendMessage(
      chatJid,
      { video: media.buffer, mimetype: 'video/mp4', caption: captionLines.join('\n') },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tiktok] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not download that TikTok video. Make sure the link is public and valid.' },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 5. YouTube Downloader (.song/.yta/.play 10-Source, .vdo/.ytv 5-Source)
// ---------------------------------------------------------------------------
function normalizeYouTubeSearchResults(payload) {
  const candidates =
    payload?.results ||
    payload?.result ||
    payload?.data?.videos ||
    payload?.data?.results ||
    payload?.data ||
    payload?.videos ||
    [];
  if (!Array.isArray(candidates)) return [];
  const items = [];
  for (const v of candidates) {
    const url = String(
      v?.url || v?.link || (v?.videoId || v?.id ? `https://www.youtube.com/watch?v=${v.videoId || v.id}` : '')
    ).trim();
    if (!isHttpUrl(url)) continue;
    const rawDuration = v?.timestamp || v?.duration || v?.lengthText || '';
    const timestamp =
      typeof rawDuration === 'number'
        ? formatDuration(rawDuration)
        : String(rawDuration?.timestamp || rawDuration || '').trim();
    items.push({
      title: String(v?.title || v?.name || 'Untitled').trim(),
      url,
      timestamp,
      views: String(v?.views ?? v?.viewCount ?? v?.view_count ?? '').trim(),
      author: String(v?.author?.name || v?.author || v?.channel || '').trim(),
    });
    if (items.length >= 5) break;
  }
  return items;
}

async function searchYouTubeTop5(query) {
  // Primary: eliteprotech ytsearch API
  try {
    const res = await fetch(
      `https://api.eliteprotech.site/search/ytsearch?q=${encodeURIComponent(query)}`,
      { headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT }, signal: AbortSignal.timeout(15_000) }
    );
    if (res.ok) {
      const items = normalizeYouTubeSearchResults(await res.json());
      if (items.length > 0) return items;
    }
  } catch (err) {
    console.warn('[yt-search] eliteprotech failed:', err?.message || err);
  }

  // Fallback 1: siputzx youtube search API
  try {
    const res = await fetch(
      `https://api.siputzx.my.id/api/s/youtube?query=${encodeURIComponent(query)}`,
      { headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT }, signal: AbortSignal.timeout(15_000) }
    );
    if (res.ok) {
      const items = normalizeYouTubeSearchResults(await res.json());
      if (items.length > 0) return items;
    }
  } catch (err) {
    console.warn('[yt-search] siputzx failed:', err?.message || err);
  }

  // Fallback 2: yt-search package
  try {
    const res = await ytSearch(query);
    const videos = (res?.videos || []).slice(0, 5).map((v) => ({
      title: String(v.title || 'Untitled').trim(),
      url: String(v.url || '').trim(),
      timestamp: String(v.timestamp || (v.seconds ? formatDuration(v.seconds) : '')).trim(),
      author: String(v.author?.name || '').trim(),
    }));
    if (videos.length > 0) return videos.filter((v) => isHttpUrl(v.url));
  } catch (err) {
    console.warn('[yt-search] yt-search failed, falling back to yt-dlp:', err?.message || err);
  }

  // Fallback 3: yt-dlp ytsearch5 JSON lines
  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      '--force-ipv4',
      '--js-runtimes',
      'node',
      '--user-agent',
      DESKTOP_USER_AGENT,
      `ytsearch5:${query}`,
      '--dump-json',
      '--flat-playlist',
      '--no-warnings',
    ],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }
  );

  const results = [];
  for (const line of stdout.trim().split('\n')) {
    if (!line.trim()) continue;
    try {
      const info = JSON.parse(line);
      const url =
        info.webpage_url || info.url || (info.id ? `https://www.youtube.com/watch?v=${info.id}` : '');
      if (!isHttpUrl(url)) continue;
      results.push({
        title: String(info.title || 'Untitled').trim(),
        url,
        timestamp: info.duration ? formatDuration(info.duration) : '',
        author: String(info.uploader || info.channel || '').trim(),
      });
    } catch {
      // Skip malformed line
    }
    if (results.length >= 5) break;
  }
  return results;
}

function extractYouTubeFallbackUrl(payload, kind) {
  const data = payload?.normalized ?? payload?.data ?? payload?.result ?? payload;
  const media = Array.isArray(data?.media)
    ? data.media
    : Array.isArray(data)
      ? data
      : [];

  if (media.length > 0) {
    const preferred = media.find((item) => {
      const t = String(item?.type || item?.format || item?.mimeType || '').toLowerCase();
      return kind === 'audio' ? /audio|mp3|m4a/.test(t) : /video|mp4/.test(t);
    });
    const candidate = preferred?.url || media[0]?.url;
    if (isHttpUrl(candidate)) return candidate;
  }

  if (kind === 'audio') {
    for (const k of ['audio', 'mp3', 'downloadUrl', 'download_url', 'download', 'url', 'link']) {
      if (isHttpUrl(data?.[k])) return data[k];
    }
  } else {
    for (const k of ['video', 'mp4', 'hd', 'sd', 'downloadUrl', 'download_url', 'download', 'url', 'link']) {
      if (isHttpUrl(data?.[k])) return data[k];
    }
  }
  return null;
}

function findUrlDeep(obj, visited = new Set(), depth = 0) {
  if (!obj || depth > 5) return null;
  if (typeof obj === 'string') {
    return isHttpUrl(obj) && !/youtube\.com|youtu\.be|googlevideo\.com\/videoplayback\?expire=0/i.test(obj)
      ? obj
      : null;
  }
  if (typeof obj !== 'object' || visited.has(obj)) return null;
  visited.add(obj);
  for (const key of ['downloadUrl', 'download_url', 'dl', 'url', 'link', 'audio', 'video', 'mp3', 'mp4']) {
    const found = findUrlDeep(obj[key], visited, depth + 1);
    if (found) return found;
  }
  for (const key of ['download', 'result', 'data', 'normalized']) {
    const found = findUrlDeep(obj[key], visited, depth + 1);
    if (found) return found;
  }
  return null;
}

function isNonHtmlValidBuffer(buffer, minBytes, contentType = '') {
  if (!isValidMediaBuffer(buffer, minBytes, contentType)) return false;
  const firstChar = buffer.subarray(0, 32).toString('utf8').trimStart();
  if (firstChar.startsWith('<')) return false;
  return true;
}

async function resolveYouTubeTitle(ytUrl) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(ytUrl)}&format=json`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const info = await res.json();
      if (info?.title) return String(info.title).trim();
    }
  } catch {
    // Ignore oEmbed failures
  }
  return '';
}

function extractSaavnAudioUrl(payload) {
  const results = payload?.data?.results || payload?.results || [];
  if (!Array.isArray(results) || results.length === 0) return { url: null, title: '' };
  const first = results[0];
  const dlList = Array.isArray(first?.downloadUrl) ? first.downloadUrl : [];
  const preferred =
    dlList.find((d) => String(d?.quality || '').includes('320')) ||
    dlList.find((d) => String(d?.quality || '').includes('160')) ||
    dlList[dlList.length - 1];
  const url = typeof preferred === 'string' ? preferred : preferred?.url || preferred?.link || null;
  const title = String(first?.name || first?.title || '').trim();
  return { url: isHttpUrl(url) ? url : null, title };
}

async function fetchAndValidateYtMedia(mediaUrl, minBytes) {
  const media = await fetchMediaWithLimit(mediaUrl, MAX_VIDEO_BYTES, 60_000, YT_FETCH_HEADERS);
  if (!media || !isNonHtmlValidBuffer(media.buffer, minBytes, media.contentType)) {
    throw new Error(`Media failed validation (> ${Math.round(minBytes / 1024)} KB, non-HTML).`);
  }
  return media;
}

async function downloadAndSendYouTube(
  sock,
  chatJid,
  quotedMsg,
  targetUrl,
  kind,
  displayTitle = ''
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-yt-'));
  try {
    let buffer = null;
    let fileTitle = displayTitle;
    let audioMime = 'audio/mpeg';
    let audioExt = 'mp3';
    let lastErr = null;
    const minBytes = kind === 'audio' ? 15 * 1024 : 30 * 1024;

    if (kind === 'audio') {
      const apiEndpoints = [
        `https://api.eliteprotech.site/download/ytmp3?url=${encodeURIComponent(targetUrl)}`,
        `https://knightbotapi.stream/api/download/ytaudio?apikey=knight&format=128kbps&url=${encodeURIComponent(targetUrl)}`,
        `https://api.siputzx.my.id/api/d/ytmp3?url=${encodeURIComponent(targetUrl)}`,
        `https://api.nexoracle.com/downloader/ytmp3?apikey=free&url=${encodeURIComponent(targetUrl)}`,
        `https://api.ryzendesu.vip/api/downloader/ytmp3?url=${encodeURIComponent(targetUrl)}`,
        `https://api.akuari.my.id/downloader/youtube?link=${encodeURIComponent(targetUrl)}`,
        `https://btch-downloader-api-green.vercel.app/api/download/youtube?url=${encodeURIComponent(targetUrl)}`,
      ];

      // Sources 1–7: URL-based YouTube MP3 APIs
      for (let i = 0; i < apiEndpoints.length && !buffer; i++) {
        const endpoint = apiEndpoints[i];
        try {
          const res = await fetch(endpoint, {
            headers: { Accept: 'application/json', ...YT_FETCH_HEADERS },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          const mediaUrl = extractYouTubeFallbackUrl(json, 'audio') || findUrlDeep(json);
          if (!mediaUrl) throw new Error('No audio URL in API response.');
          const media = await fetchAndValidateYtMedia(mediaUrl, minBytes);
          buffer = media.buffer;
          if (!fileTitle) {
            fileTitle = String(
              json?.normalized?.title ||
                json?.result?.metadata?.title ||
                json?.data?.title ||
                json?.result?.title ||
                json?.title ||
                ''
            ).trim();
          }
        } catch (err) {
          lastErr = err;
          console.warn(`[yt-audio] Source ${i + 1} failed (${endpoint.split('?')[0]}):`, err?.message || err);
        }
      }

      // Sources 8–9: Title/Query-based audio APIs (sayan-nexuswork & JioSaavn 320kbps)
      if (!buffer) {
        let songTitleOrQuery = fileTitle || (await resolveYouTubeTitle(targetUrl)) || targetUrl;
        if (songTitleOrQuery && !fileTitle && songTitleOrQuery !== targetUrl) {
          fileTitle = songTitleOrQuery;
        }

        // Source 8: sayan-nexuswork
        try {
          const endpoint = `https://api.sayan-nexuswork.workers.dev/play?query=${encodeURIComponent(songTitleOrQuery)}`;
          const res = await fetch(endpoint, {
            headers: { Accept: 'application/json', ...YT_FETCH_HEADERS },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.startsWith('audio/')) {
            const directBuf = Buffer.from(await res.arrayBuffer());
            if (!isNonHtmlValidBuffer(directBuf, minBytes, ct)) throw new Error('Invalid direct audio stream.');
            buffer = directBuf;
          } else {
            const json = await res.json();
            const mediaUrl = extractYouTubeFallbackUrl(json, 'audio') || findUrlDeep(json);
            if (!mediaUrl) throw new Error('No audio URL from sayan-nexuswork.');
            const media = await fetchAndValidateYtMedia(mediaUrl, minBytes);
            buffer = media.buffer;
          }
        } catch (err) {
          lastErr = err;
          console.warn('[yt-audio] Source 8 failed (sayan-nexuswork):', err?.message || err);
        }

        // Source 9: JioSaavn 320kbps MP4/M4A
        if (!buffer) {
          try {
            const endpoint = `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(songTitleOrQuery)}`;
            const res = await fetch(endpoint, {
              headers: { Accept: 'application/json', ...YT_FETCH_HEADERS },
              signal: AbortSignal.timeout(25_000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            const { url: saavnUrl, title: saavnTitle } = extractSaavnAudioUrl(json);
            if (!saavnUrl) throw new Error('No JioSaavn downloadUrl found.');
            const media = await fetchAndValidateYtMedia(saavnUrl, minBytes);
            buffer = media.buffer;
            audioMime = media.contentType.includes('mpeg') ? 'audio/mpeg' : 'audio/mp4';
            audioExt = audioMime === 'audio/mpeg' ? 'mp3' : 'm4a';
            if (!fileTitle && saavnTitle) fileTitle = saavnTitle;
          } catch (err) {
            lastErr = err;
            console.warn('[yt-audio] Source 9 failed (saavn.sumit.co):', err?.message || err);
          }
        }
      }

      // Source 10: Local yt-dlp fallback
      if (!buffer) {
        try {
          const outTemplate = path.join(tempDir, 'media.%(ext)s');
          await execFileAsync(
            'yt-dlp',
            [
              '--force-ipv4',
              '--no-playlist',
              '--js-runtimes',
              'node',
              '--user-agent',
              DESKTOP_USER_AGENT,
              '-x',
              '--audio-format',
              'mp3',
              '--max-filesize',
              '60M',
              '-o',
              outTemplate,
              targetUrl,
            ],
            { timeout: 150_000, maxBuffer: 8 * 1024 * 1024 }
          );
          const files = await fs.readdir(tempDir);
          const targetFile = files.find((f) => /\.(mp3|m4a|opus|webm)$/i.test(f)) || files[0];
          if (!targetFile) throw new Error('yt-dlp produced no audio file.');
          const data = await fs.readFile(path.join(tempDir, targetFile));
          if (!isNonHtmlValidBuffer(data, minBytes)) {
            throw new Error('yt-dlp audio failed validation (> 15 KB).');
          }
          buffer = data;
          audioMime = 'audio/mpeg';
          audioExt = 'mp3';
        } catch (err) {
          lastErr = err;
          console.warn('[yt-audio] Source 10 failed (yt-dlp):', err?.message || err);
        }
      }
    } else {
      // Video: 5-source sequential chain
      const videoEndpoints = [
        `https://knightbotapi.stream/api/download/ytmp4?apikey=knight&format=480p&url=${encodeURIComponent(targetUrl)}`,
        `https://btch-downloader-api-green.vercel.app/api/download/youtube?url=${encodeURIComponent(targetUrl)}`,
        `https://api.nexoracle.com/downloader/ytmp4?apikey=free&url=${encodeURIComponent(targetUrl)}`,
        `https://api.eliteprotech.site/download/ytmp4?url=${encodeURIComponent(targetUrl)}`,
      ];

      for (let i = 0; i < videoEndpoints.length && !buffer; i++) {
        const endpoint = videoEndpoints[i];
        try {
          const res = await fetch(endpoint, {
            headers: { Accept: 'application/json', ...YT_FETCH_HEADERS },
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          const mediaUrl = extractYouTubeFallbackUrl(json, 'video') || findUrlDeep(json);
          if (!mediaUrl) throw new Error('No MP4 URL in API response.');
          const media = await fetchAndValidateYtMedia(mediaUrl, minBytes);
          buffer = media.buffer;
          if (!fileTitle) {
            fileTitle = String(
              json?.normalized?.title ||
                json?.result?.metadata?.title ||
                json?.data?.title ||
                json?.result?.title ||
                json?.title ||
                ''
            ).trim();
          }
        } catch (err) {
          lastErr = err;
          console.warn(`[yt-video] Source ${i + 1} failed (${endpoint.split('?')[0]}):`, err?.message || err);
        }
      }

      // Source 5: Local yt-dlp fallback
      if (!buffer) {
        try {
          const outPath = path.join(tempDir, 'media.mp4');
          await execFileAsync(
            'yt-dlp',
            [
              '--force-ipv4',
              '--no-playlist',
              '--js-runtimes',
              'node',
              '--user-agent',
              DESKTOP_USER_AGENT,
              '-f',
              'best[height<=480][ext=mp4]/best[ext=mp4]',
              '--max-filesize',
              '60M',
              '-o',
              outPath,
              targetUrl,
            ],
            { timeout: 150_000, maxBuffer: 8 * 1024 * 1024 }
          );
          const files = await fs.readdir(tempDir);
          const targetFile = files.find((f) => /\.mp4$/i.test(f)) || files[0];
          if (!targetFile) throw new Error('yt-dlp produced no video file.');
          const data = await fs.readFile(path.join(tempDir, targetFile));
          if (!isNonHtmlValidBuffer(data, minBytes)) {
            throw new Error('yt-dlp video failed validation (> 30 KB).');
          }
          buffer = data;
        } catch (err) {
          lastErr = err;
          console.warn('[yt-video] Source 5 failed (yt-dlp):', err?.message || err);
        }
      }
    }

    if (!buffer) {
      throw lastErr || new Error(`All YouTube ${kind} download sources failed.`);
    }

    if (kind === 'audio') {
      await sock.sendMessage(
        chatJid,
        {
          audio: buffer,
          mimetype: audioMime,
          fileName: `${(fileTitle || 'audio').replace(/[^\w\s-]/g, '').slice(0, 60) || 'audio'}.${audioExt}`,
        },
        { quoted: quotedMsg }
      );
    } else {
      await sock.sendMessage(
        chatJid,
        {
          video: buffer,
          mimetype: 'video/mp4',
          caption: fileTitle ? `*${fileTitle}*\nDownloaded via Bunny Bot` : 'Downloaded via Bunny Bot',
        },
        { quoted: quotedMsg }
      );
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function pruneExpiredPolls() {
  const now = Date.now();
  for (const [id, entry] of pollSelectionStore.entries()) {
    if (now - entry.createdAt > POLL_TTL_MS) pollSelectionStore.delete(id);
  }
  while (pollSelectionStore.size > MAX_POLL_CACHE) {
    pollSelectionStore.delete(pollSelectionStore.keys().next().value);
  }
}

async function handleYouTubeCommand(sock, msg, rawArgs, kind) {
  const chatJid = msg.key.remoteJid;
  const query = (rawArgs || '').trim();

  if (!query) {
    const cmd = kind === 'audio' ? `${COMMAND_PREFIX}song` : `${COMMAND_PREFIX}ytv`;
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${cmd} <song/video name or YouTube URL>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  // Direct URL: download immediately
  if (isYouTubeUrl(query)) {
    try {
      await downloadAndSendYouTube(sock, chatJid, msg, query, kind);
      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    } catch (err) {
      console.error(`[yt] Direct ${kind} failed:`, err?.message || err);
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock
        .sendMessage(
          chatJid,
          { text: `Could not download that YouTube ${kind === 'audio' ? 'audio' : 'video'}: ${err?.message || 'Error'}` },
          { quoted: msg }
        )
        .catch(() => {});
    }
    return;
  }

  // Search query: send top 5 results as a native WhatsApp Poll
  try {
    const top5 = await searchYouTubeTop5(query);
    if (top5.length === 0) {
      throw new Error('No matching YouTube results found.');
    }

    const pollName = kind === 'audio' ? '🎵 Select Song (1-5):' : '🎬 Select Video (1-5):';
    const values = top5.map((item, idx) => {
      const suffix = item.timestamp ? ` (${item.timestamp})` : '';
      const full = `${idx + 1}. ${item.title}${suffix}`;
      return full.length > 98 ? `${full.slice(0, 95)}...` : full;
    });

    const sent = await sock.sendMessage(
      chatJid,
      { poll: { name: pollName, values, selectableCount: 1 } },
      { quoted: msg }
    );

    if (sent?.key?.id) {
      pruneExpiredPolls();
      pollSelectionStore.set(sent.key.id, {
        kind,
        chatJid,
        quotedMsg: msg,
        pollMessage: sent.message,
        options: top5.map((item, idx) => ({ ...item, label: values[idx] })),
        createdAt: Date.now(),
        processed: false,
      });
    }

    await sock.sendMessage(chatJid, { react: { text: '🗳️', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error(`[yt] Search failed (${kind}):`, err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not search YouTube right now: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

async function handlePollVoteUpdate(sock, key, pollUpdates) {
  // 1. High Storage/RAM Alert "Restart Bot Now" Poll
  const restartEntry = restartPollStore.get(key?.id);
  if (restartEntry && !restartEntry.processed) {
    try {
      const aggregated = getAggregateVotesInPollMessage({
        message: restartEntry.pollMessage,
        pollUpdates,
      });
      const restartVote = aggregated.find(
        (entry) => entry.name === RESTART_POLL_OPTION && Array.isArray(entry.voters) && entry.voters.length > 0
      );
      if (restartVote) {
        restartEntry.processed = true;
        restartPollStore.delete(key.id);
        await purgeAllTmpFiles();
        await sock
          .sendMessage(restartEntry.logJid, {
            text: '🔄 Cleaning disk & restarting Bunny WA Bot...',
          })
          .catch(() => {});
        setTimeout(() => {
          try {
            activeSocket?.end?.(undefined);
          } catch {
            // Ignore close errors
          }
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 2000).unref();
        }, 600);
      }
    } catch (err) {
      console.error('[monitor] Restart poll error:', err?.message || err);
    }
    return;
  }

  // 2. Interactive Multi-Action Poll for Auto-Saved Statuses (4 silent options)
  const statusEntry = statusPollStore.get(key?.id);
  if (statusEntry) {
    try {
      const aggregated = getAggregateVotesInPollMessage({
        message: statusEntry.pollMessage,
        pollUpdates,
      });

      for (const vote of aggregated) {
        if (!Array.isArray(vote.voters) || vote.voters.length === 0) continue;
        if (statusEntry.completedActions.has(vote.name)) continue;
        statusEntry.completedActions.add(vote.name);

        if (vote.name === STATUS_OPT_SEEN) {
          await sock.readMessages([statusEntry.statusKey]);
        } else if (vote.name === STATUS_OPT_SEEN_LIKE) {
          await sock.readMessages([statusEntry.statusKey]);
          const rawSender =
            statusEntry.statusSenderJid ||
            statusEntry.statusKey?.participantAlt ||
            statusEntry.statusKey?.participant ||
            '';
          const statusSenderJid = rawSender ? jidNormalizedUser(rawSender) : '';
          const myJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
          const statusJidList = [...new Set([statusSenderJid, myJid].filter(Boolean))];
          await sock.sendMessage(
            'status@broadcast',
            { react: { text: '💚', key: statusEntry.statusKey } },
            { statusJidList }
          );
        } else if (vote.name === STATUS_OPT_DOWNLOAD) {
          let payload = null;
          if (statusEntry.mediaPath && existsSync(statusEntry.mediaPath)) {
            payload = { url: statusEntry.mediaPath };
          } else if (statusEntry.mediaType === 'image' || statusEntry.mediaType === 'video') {
            // Re-download on demand if temp file was pruned (avoids pinning buffers in RAM)
            const redl = await downloadSemaphore
              .run(() =>
                downloadMediaMessage(
                  { key: statusEntry.statusKey, message: statusEntry.statusMessageRef },
                  'buffer',
                  {},
                  { logger, reuploadRequest: sock.updateMediaMessage }
                )
              )
              .catch(() => null);
            if (redl?.length) payload = redl;
          }

          if (statusEntry.mediaType === 'image' && payload) {
            await sock.sendMessage(statusEntry.logJid, {
              image: payload,
              mimetype: statusEntry.mimetype || 'image/jpeg',
              fileName: `status-${Date.now()}.jpg`,
              viewOnce: false,
              caption: statusEntry.caption || undefined,
            });
          } else if (statusEntry.mediaType === 'video' && payload) {
            await sock.sendMessage(statusEntry.logJid, {
              video: payload,
              mimetype: statusEntry.mimetype || 'video/mp4',
              fileName: `status-${Date.now()}.mp4`,
              viewOnce: false,
              caption: statusEntry.caption || undefined,
            });
          } else if (statusEntry.caption) {
            await sock.sendMessage(statusEntry.logJid, { text: statusEntry.caption });
          }
        } else if (vote.name === STATUS_OPT_DELETE) {
          // Guard synchronously before any await so concurrent/repeated poll updates cannot trigger duplicate revokes.
          // Note: Baileys `{ delete: key }` sends a WhatsApp revoke protocol message (not a silent local-only delete).
          const targetKey = statusEntry.forwardedMsgKey || null;
          const allowed = claimStatusDeleteGuard(
            `status-poll:${key.id}`,
            targetKey?.id ? `status-msg:${targetKey.id}` : ''
          );
          statusPollStore.delete(key.id);
          if (allowed && targetKey) {
            await sock.sendMessage(statusEntry.logJid, { delete: targetKey }).catch(() => {});
          }
          if (statusEntry.mediaPath) {
            await fs.unlink(statusEntry.mediaPath).catch(() => {});
          }
          break;
        }
      }
    } catch (err) {
      console.error('[status-poll] Action error:', err?.message || err);
    }
    return;
  }

  // 2b. Interactive .sts Friends Status Multi-Select Poll
  const stsEntry = stsPollStore.get(key?.id);
  if (stsEntry) {
    try {
      const aggregated = getAggregateVotesInPollMessage({
        message: stsEntry.pollMessage,
        pollUpdates,
      });

      pruneFriendStatuses();
      for (const vote of aggregated) {
        if (!Array.isArray(vote.voters) || vote.voters.length === 0) continue;
        if (stsEntry.completedOptions.has(vote.name)) continue;

        const target = stsEntry.optionMap.get(vote.name);
        if (!target) continue;
        stsEntry.completedOptions.add(vote.name);

        const friend = friendStatusStore.get(target.senderJid);
        if (!friend || friend.items.length === 0) continue;

        // 1. Mark all cached statuses from this friend as Seen at once
        const keysToRead = friend.items.map((item) => item.key).filter(Boolean);
        if (keysToRead.length > 0) {
          await sock.readMessages(keysToRead).catch((err) => {
            console.error('[sts] Failed to mark statuses seen:', err?.message || err);
          });
        }

        // 2. Send each cached status to the same chat where .sts was run, with Like/Delete mini-poll
        const total = friend.items.length;
        for (let idx = 0; idx < total; idx++) {
          const item = friend.items[idx];
          const content = unwrapMessage(item.rawMsg?.message);
          if (!content) continue;

          const baseCaption = `From: ${friend.senderName} (${friend.senderNumber}) [${idx + 1}/${total}]`;
          const isImage = Boolean(content.imageMessage);
          const isVideo = Boolean(content.videoMessage);
          const isAudio = Boolean(content.audioMessage);
          const statusText = !isImage && !isVideo && !isAudio ? extractText(content) : '';
          let sentStatusMsg = null;
          let headerMsgKey = null;

          try {
            if (isImage || isVideo || isAudio) {
              let buffer = null;
              try {
                buffer = await downloadMediaMessage(
                  item.rawMsg,
                  'buffer',
                  {},
                  { logger, reuploadRequest: sock.updateMediaMessage }
                );
              } catch {
                buffer = await downloadMediaMessage(
                  { key: item.key, message: content },
                  'buffer',
                  {},
                  { logger, reuploadRequest: sock.updateMediaMessage }
                );
              }
              if (!buffer || buffer.length === 0) continue;

              if (isImage) {
                const mediaCap = content.imageMessage?.caption?.trim() || '';
                const caption = mediaCap ? `${baseCaption}\n\n${mediaCap}` : baseCaption;
                sentStatusMsg = await sock.sendMessage(target.chatJid, {
                  image: buffer,
                  mimetype: content.imageMessage?.mimetype || 'image/jpeg',
                  caption,
                });
              } else if (isVideo) {
                const mediaCap = content.videoMessage?.caption?.trim() || '';
                const caption = mediaCap ? `${baseCaption}\n\n${mediaCap}` : baseCaption;
                sentStatusMsg = await sock.sendMessage(target.chatJid, {
                  video: buffer,
                  mimetype: content.videoMessage?.mimetype || 'video/mp4',
                  caption,
                });
              } else if (isAudio) {
                const headerMsg = await sock.sendMessage(target.chatJid, { text: baseCaption });
                headerMsgKey = headerMsg?.key || null;
                sentStatusMsg = await sock.sendMessage(
                  target.chatJid,
                  {
                    audio: buffer,
                    mimetype: content.audioMessage?.mimetype || 'audio/ogg; codecs=opus',
                    ptt: Boolean(content.audioMessage?.ptt),
                  },
                  headerMsg ? { quoted: headerMsg } : undefined
                );
              }
            } else if (statusText) {
              sentStatusMsg = await sock.sendMessage(target.chatJid, {
                text: `${baseCaption}\n\n${statusText}`,
              });
            }

            if (!sentStatusMsg?.key) continue;

            const miniPollSent = await sock.sendMessage(target.chatJid, {
              poll: {
                name: `${friend.senderName} [${idx + 1}/${total}]`,
                values: [STS_OPT_LIKE, STS_OPT_DELETE],
                selectableCount: 2,
              },
            });

            if (miniPollSent?.key?.id) {
              while (stsItemActionStore.size >= MAX_STS_ITEM_ACTION_CACHE) {
                stsItemActionStore.delete(stsItemActionStore.keys().next().value);
              }
              stsItemActionStore.set(miniPollSent.key.id, {
                statusKey: item.key,
                statusSenderJid: friend.senderJid,
                statusMsgKey: sentStatusMsg.key,
                headerMsgKey,
                pollMsgKey: miniPollSent.key,
                pollMessage: miniPollSent.message,
                chatJid: target.chatJid,
                completedActions: new Set(),
                createdAt: Date.now(),
              });
            }
          } catch (itemErr) {
            console.error('[sts] Failed sending status item:', itemErr?.message || itemErr);
          }
        }
      }
    } catch (err) {
      console.error('[sts-poll] Selection error:', err?.message || err);
    }
    return;
  }

  // 2c. Per-Status Mini-Poll (Like / Delete) — silent execution
  const stsActionEntry = stsItemActionStore.get(key?.id);
  if (stsActionEntry) {
    try {
      const aggregated = getAggregateVotesInPollMessage({
        message: stsActionEntry.pollMessage,
        pollUpdates,
      });

      for (const vote of aggregated) {
        if (!Array.isArray(vote.voters) || vote.voters.length === 0) continue;
        if (stsActionEntry.completedActions.has(vote.name)) continue;
        stsActionEntry.completedActions.add(vote.name);

        if (vote.name === STS_OPT_LIKE) {
          const myJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
          const statusJidList = [...new Set([stsActionEntry.statusSenderJid, myJid].filter(Boolean))];
          await sock.sendMessage(
            'status@broadcast',
            { react: { text: '💚', key: stsActionEntry.statusKey } },
            { statusJidList }
          );
        } else if (vote.name === STS_OPT_DELETE) {
          // Guard synchronously before any await and revoke ONLY the target status message key (never the header/poll or sender's status).
          const targetKey = stsActionEntry.statusMsgKey || null;
          const allowed = claimStatusDeleteGuard(
            `sts-poll:${key.id}`,
            targetKey?.id ? `sts-msg:${targetKey.id}` : ''
          );
          stsItemActionStore.delete(key.id);
          if (allowed && targetKey) {
            await sock.sendMessage(stsActionEntry.chatJid, { delete: targetKey }).catch(() => {});
          }
          break;
        }
      }
    } catch (err) {
      console.error('[sts-action] Poll action error:', err?.message || err);
    }
    return;
  }

  // 3. YouTube Top-5 Search Selection Poll
  const pollEntry = pollSelectionStore.get(key?.id);
  if (!pollEntry || pollEntry.processed) return;

  try {
    const aggregated = getAggregateVotesInPollMessage({
      message: pollEntry.pollMessage,
      pollUpdates,
    });

    const chosen = aggregated.find((entry) => Array.isArray(entry.voters) && entry.voters.length > 0);
    if (!chosen) return;

    const selectedOption = pollEntry.options.find((opt) => opt.label === chosen.name);
    if (!selectedOption) return;

    pollEntry.processed = true;
    pollSelectionStore.delete(key.id);

    await sock.sendMessage(pollEntry.chatJid, {
      text: `⏳ Downloading *${selectedOption.title}*...`,
    });

    await downloadAndSendYouTube(
      sock,
      pollEntry.chatJid,
      pollEntry.quotedMsg,
      selectedOption.url,
      pollEntry.kind,
      selectedOption.title
    );
  } catch (err) {
    pollEntry.processed = false;
    console.error('[poll] Selection download failed:', err?.message || err);
    await sock
      .sendMessage(pollEntry.chatJid, {
        text: `Failed to download selected ${pollEntry.kind === 'audio' ? 'song' : 'video'}: ${err?.message || 'Error'}`,
      })
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 6. Auto Status Saver with Interactive Multi-Action Poll (Seen/Download/Delete)
// ---------------------------------------------------------------------------
function pruneFriendStatuses() {
  const cutoff = Date.now() - FRIEND_STATUS_TTL_MS;
  for (const [senderJid, entry] of friendStatusStore.entries()) {
    entry.items = entry.items.filter((item) => item && item.timestamp >= cutoff);
    if (entry.items.length > MAX_FRIEND_STATUS_ITEMS) {
      entry.items = entry.items.slice(-MAX_FRIEND_STATUS_ITEMS);
    }
    if (entry.items.length === 0) {
      friendStatusStore.delete(senderJid);
    }
  }
  while (friendStatusStore.size > MAX_FRIEND_STATUS_SENDERS) {
    friendStatusStore.delete(friendStatusStore.keys().next().value);
  }
}

function recordFriendStatus(msg, senderJid, senderName, senderNumber) {
  if (!senderJid || !msg?.key?.id) return;
  pruneFriendStatuses();

  const existing = friendStatusStore.get(senderJid);
  if (existing) {
    if (msg.pushName?.trim()) {
      existing.senderName = msg.pushName.trim();
    }
    if (senderNumber && senderNumber !== 'Unknown') {
      existing.senderNumber = senderNumber;
    }
    if (!existing.items.some((item) => item.key?.id === msg.key.id)) {
      existing.items.push({ key: msg.key, rawMsg: msg, timestamp: Date.now() });
      if (existing.items.length > MAX_FRIEND_STATUS_ITEMS) {
        existing.items = existing.items.slice(-MAX_FRIEND_STATUS_ITEMS);
      }
    }
    // Move sender to newest position for fair LRU eviction
    friendStatusStore.delete(senderJid);
    friendStatusStore.set(senderJid, existing);
    return;
  }

  friendStatusStore.set(senderJid, {
    senderJid,
    senderName,
    senderNumber,
    items: [{ key: msg.key, rawMsg: msg, timestamp: Date.now() }],
  });
  pruneFriendStatuses();
}

async function handleStsCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!isOwnerMessage(sock, msg)) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only the bot owner can use the .sts command.' },
      { quoted: msg }
    );
    return;
  }

  pruneFriendStatuses();
  if (friendStatusStore.size === 0) {
    await sock.sendMessage(
      chatJid,
      { text: '📭 No active friend statuses cached yet.' },
      { quoted: msg }
    );
    return;
  }

  const friends = Array.from(friendStatusStore.values())
    .map((friend) => ({
      friend,
      latestTs: Math.max(...friend.items.map((item) => item.timestamp || 0), 0),
    }))
    .sort((a, b) => b.latestTs - a.latestTs)
    .slice(0, 12)
    .map((entry) => entry.friend);

  const options = [];
  const optionMap = new Map();
  for (let index = 0; index < friends.length; index++) {
    const friend = friends[index];
    const label = `${index + 1}. ${friend.senderName} (${friend.items.length})`;
    options.push(label);
    optionMap.set(label, { senderJid: friend.senderJid, chatJid });
  }

  const pollSent = await sock.sendMessage(
    chatJid,
    {
      poll: {
        name: '📱 Active Friend Statuses (Tap to View)',
        values: options,
        selectableCount: options.length,
      },
    },
    { quoted: msg }
  );

  if (pollSent?.key?.id) {
    while (stsPollStore.size >= MAX_STS_POLL_CACHE) {
      stsPollStore.delete(stsPollStore.keys().next().value);
    }
    stsPollStore.set(pollSent.key.id, {
      chatJid,
      pollMessage: pollSent.message,
      optionMap,
      completedOptions: new Set(),
      createdAt: Date.now(),
    });
  }
}

async function handleStatusBroadcast(sock, msg) {
  if (msg.key.fromMe) return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';

  recordLidMapping(msg.key);
  const rawParticipant =
    msg.key.participantPn || msg.key.participantAlt || msg.key.senderPn || msg.key.participant || '';
  const senderJid = rawParticipant ? jidNormalizedUser(rawParticipant) : '';
  if (senderJid && ((ownerJid && senderJid === ownerJid) || (ownerLid && senderJid === ownerLid))) {
    return;
  }

  const content = unwrapMessage(msg.message);
  if (!content || content.protocolMessage) return;

  const isImage = Boolean(content.imageMessage);
  const isVideo = Boolean(content.videoMessage);
  const isAudio = Boolean(content.audioMessage);
  const statusText = !isImage && !isVideo && !isAudio ? extractText(content) : '';
  if (!isImage && !isVideo && !isAudio && !statusText) return;

  const senderNumber = resolveSenderNumber(senderJid, msg.key);
  const senderName = msg.pushName?.trim() || senderNumber;

  // Record every incoming non-protocol friend status into the 24-hour cache for .sts
  recordFriendStatus(msg, senderJid, senderName, senderNumber);

  const logJid = getLogJid(sock);
  if (!logJid) return;
  if (!isImage && !isVideo && !statusText) return;

  const mediaContent = isImage ? content.imageMessage : isVideo ? content.videoMessage : null;
  const originalCaption = mediaContent?.caption?.trim() || statusText;

  const captionLines = [
    '*Saved Status Update*',
    `From: ${senderName}`,
    `Number: ${senderNumber}`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);
  const fullCaption = captionLines.join('\n');

  try {
    let buffer = null;
    let mimetype = '';
    let mediaType = 'text';
    let forwardedMsg = null;

    if (isImage || isVideo) {
      assertMediaWithinLimit(mediaContent, isImage ? 'image' : 'video');
      buffer = await downloadSemaphore.run(() =>
        downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger, reuploadRequest: sock.updateMediaMessage }
        )
      );
      if (!buffer || buffer.length === 0) return;

      mediaType = isImage ? 'image' : 'video';
      mimetype = mediaContent?.mimetype || (isImage ? 'image/jpeg' : 'video/mp4');

      forwardedMsg = await sock.sendMessage(
        logJid,
        isImage
          ? { image: buffer, caption: fullCaption, mimetype }
          : { video: buffer, caption: fullCaption, mimetype },
        { quoted: msg }
      );
    } else {
      forwardedMsg = await sock.sendMessage(logJid, { text: fullCaption }, { quoted: msg });
    }

    // Do NOT mark as read automatically; send interactive 4-option Poll (silent actions)
    const pollSent = await sock.sendMessage(logJid, {
      poll: {
        name: `Status from ${senderName}`,
        values: [STATUS_OPT_SEEN, STATUS_OPT_SEEN_LIKE, STATUS_OPT_DOWNLOAD, STATUS_OPT_DELETE],
        selectableCount: 4,
      },
    });

    if (pollSent?.key?.id) {
      // Save status media to bounded /tmp/bunny_status disk cache instead of pinning Buffers in RAM
      let mediaPath = '';
      if (buffer && buffer.length > 0 && (isImage || isVideo)) {
        try {
          await fs.mkdir(STATUS_CACHE_DIR, { recursive: true });
          const safePollId = sanitizeVoId(pollSent.key.id);
          if (safePollId) {
            mediaPath = path.join(STATUS_CACHE_DIR, `${safePollId}.${isImage ? 'jpg' : 'mp4'}`);
            await fs.writeFile(mediaPath, buffer);
          }
        } catch (diskErr) {
          console.warn('[status] Temp media write failed:', diskErr?.message || diskErr);
          mediaPath = '';
        }
      }

      while (statusPollStore.size >= MAX_STATUS_POLL_CACHE) {
        const oldestKey = statusPollStore.keys().next().value;
        const oldest = statusPollStore.get(oldestKey);
        statusPollStore.delete(oldestKey);
        if (oldest?.mediaPath) fs.unlink(oldest.mediaPath).catch(() => {});
      }
      statusPollStore.set(pollSent.key.id, {
        statusKey: msg.key,
        statusSenderJid: senderJid,
        statusMessageRef: content,
        forwardedMsgKey: forwardedMsg?.key || null,
        pollMsgKey: pollSent.key,
        pollMessage: pollSent.message,
        logJid,
        mediaPath,
        mimetype,
        caption: originalCaption || '',
        mediaType,
        completedActions: new Set(),
        createdAt: Date.now(),
      });
      await pruneStatusCacheDir().catch(() => {});
    }

    console.log(`[status] Saved ${mediaType} status from ${senderName} (${senderNumber}) with action poll.`);
  } catch (err) {
    console.error(`[status] Failed from ${senderNumber}:`, err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 7. Profile Picture Downloader (.dp / .pp) & Full DP Setter (.fulldp / .fullpp)
// ---------------------------------------------------------------------------
async function handleProfilePicCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);

  let targetJid = '';
  let displayLabel = '';

  if (contextInfo?.mentionedJid?.length) {
    targetJid = jidNormalizedUser(contextInfo.mentionedJid[0]);
    displayLabel = formatJidNumber(targetJid);
  } else if (contextInfo?.participant && !rawArgs.trim()) {
    targetJid = jidNormalizedUser(contextInfo.participant);
    displayLabel = formatJidNumber(targetJid);
  } else if (rawArgs.trim()) {
    const normalized = normalizePhoneNumber(rawArgs);
    if (!normalized || normalized.length < 9 || normalized.length > 15) {
      await sock.sendMessage(
        chatJid,
        { text: `Usage: ${COMMAND_PREFIX}dp <phone number | reply | @mention>` },
        { quoted: msg }
      );
      return;
    }
    targetJid = `${normalized}@s.whatsapp.net`;
    displayLabel = `+${normalized}`;
  } else {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}dp <phone number>, or reply to / mention a user.` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
    if (!ppUrl) throw new Error('No profile picture URL returned.');
    const media = await fetchMediaWithLimit(ppUrl, MAX_IMAGE_BYTES, 10_000);
    await sock.sendMessage(
      chatJid,
      { image: media ? media.buffer : { url: ppUrl }, caption: displayLabel },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    const isHidden =
      err?.data === 404 ||
      err?.data === 401 ||
      err?.output?.statusCode === 404 ||
      err?.output?.statusCode === 401 ||
      /not-authorized|item-not-found|404|401|no profile/i.test(String(err?.message || err));
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: isHidden
            ? `No profile picture found for ${displayLabel} (hidden or not set).`
            : `Could not fetch profile picture for ${displayLabel}.`,
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

const FULLDP_FILTER =
  '[0:v]scale=640:640:force_original_aspect_ratio=increase,crop=640:640,boxblur=20:5[bg];[0:v]scale=640:640:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2';

async function handleFullDpCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!sock.user?.id) return;

  const myJid = getNormalizedSelfJid(sock);
  if (!myJid) {
    await sock.sendMessage(
      chatJid,
      { text: 'Could not determine bot account JID for updating profile picture.' },
      { quoted: msg }
    );
    return;
  }

  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const cachedRaw = contextInfo?.stanzaId ? messageCache.get(contextInfo.stanzaId)?.rawMsg : null;
  const cachedInner = cachedRaw?.message ? unwrapMessage(cachedRaw.message) : null;
  const imageNode = quotedUnwrapped?.imageMessage || cachedInner?.imageMessage;

  if (!imageNode) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to an image with ${COMMAND_PREFIX}fulldp (or ${COMMAND_PREFIX}fullpp).` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    let imageBuffer = null;
    try {
      const stream = await downloadContentFromMessage(imageNode, 'image');
      imageBuffer = await streamToBuffer(stream);
    } catch {
      const quotedKey = {
        remoteJid: cachedRaw?.key?.remoteJid || contextInfo?.remoteJid || chatJid,
        id: contextInfo?.stanzaId || msg.key.id,
        participant: cachedRaw?.key?.participant || contextInfo?.participant || undefined,
      };
      imageBuffer = await downloadMediaMessage(
        { key: quotedKey, message: { imageMessage: imageNode } },
        'buffer',
        {},
        { logger, reuploadRequest: sock.updateMediaMessage }
      );
    }
    if (!imageBuffer || imageBuffer.length === 0) {
      throw new Error('Downloaded image buffer is empty.');
    }
    if (imageBuffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)} MB limit.`);
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-fulldp-'));
    const inPath = path.join(tempDir, 'input.img');
    const outPath = path.join(tempDir, 'output.jpg');
    await fs.writeFile(inPath, imageBuffer);

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        inPath,
        '-filter_complex',
        FULLDP_FILTER,
        '-frames:v',
        '1',
        '-pix_fmt',
        'yuvj420p',
        '-q:v',
        '2',
        '-threads',
        '1',
        outPath,
      ],
      { timeout: 30_000 }
    );

    const imgBuffer = await fs.readFile(outPath);

    // Direct Baileys binary IQ upload using normalized @s.whatsapp.net target JID (bypasses sharp/jimp)
    try {
      await sock.query({
        tag: 'iq',
        attrs: {
          to: 's.whatsapp.net',
          target: myJid,
          type: 'set',
          xmlns: 'w:profile:picture',
        },
        content: [
          {
            tag: 'picture',
            attrs: { type: 'image' },
            content: imgBuffer,
          },
        ],
      });
    } catch (iqErr) {
      console.warn('[fulldp] Primary IQ upload failed, retrying direct to normalized JID:', iqErr?.message || iqErr);
      await sock.query({
        tag: 'iq',
        attrs: {
          to: myJid,
          type: 'set',
          xmlns: 'w:profile:picture',
        },
        content: [
          {
            tag: 'picture',
            attrs: { type: 'image' },
            content: imgBuffer,
          },
        ],
      });
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    await sock.sendMessage(
      chatJid,
      { text: 'Profile picture updated with the full uncropped 640x640 image.' },
      { quoted: msg }
    );
  } catch (err) {
    console.error('[fulldp] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not update profile picture: ${err?.message || String(err)}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// 8. Auto View-Once Saver & Manual .vv Command
// ---------------------------------------------------------------------------
const VIEW_ONCE_ONLY_WRAPPERS = new Set([
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
]);
const UNWRAP_VIEW_ONCE_CONTAINERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'deviceSentMessage',
];

function sanitizeVoId(msgId) {
  return String(msgId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
}

function getViewOnceDiskPaths(msgId) {
  const safeId = sanitizeVoId(msgId);
  if (!safeId) return { binPath: '', metaPath: '' };
  const base = path.join(VO_CACHE_DIR, safeId);
  return { binPath: `${base}.bin`, metaPath: `${base}.json` };
}

async function pruneVoCacheDir(olderThanMs = 0) {
  let deleted = 0;
  let entries;
  try {
    entries = await fs.readdir(VO_CACHE_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }

  const pairs = new Map(); // safeId -> { binPath, metaPath, mtimeMs }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (ext !== '.bin' && ext !== '.json') continue;
    const safeId = path.basename(entry.name, ext);
    const fullPath = path.join(VO_CACHE_DIR, entry.name);
    let mtimeMs = 0;
    try {
      const stat = await fs.stat(fullPath);
      mtimeMs = stat.mtimeMs;
    } catch {
      continue;
    }
    const rec = pairs.get(safeId) || { binPath: '', metaPath: '', mtimeMs: 0 };
    if (ext === '.bin') rec.binPath = fullPath;
    if (ext === '.json') rec.metaPath = fullPath;
    rec.mtimeMs = Math.max(rec.mtimeMs, mtimeMs);
    pairs.set(safeId, rec);
  }

  const sorted = Array.from(pairs.entries()).sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  let remainingPairs = sorted.length;
  for (let i = 0; i < sorted.length; i += 1) {
    const [, rec] = sorted[i];
    const overLimit = remainingPairs > MAX_VIEW_ONCE_CACHE;
    const tooOld = olderThanMs > 0 && rec.mtimeMs < olderThanMs;
    if (!overLimit && !tooOld) continue;
    if (rec.binPath) {
      await fs.unlink(rec.binPath).catch(() => {});
      deleted += 1;
    }
    if (rec.metaPath) {
      await fs.unlink(rec.metaPath).catch(() => {});
      deleted += 1;
    }
    remainingPairs -= 1;
  }
  return deleted;
}

function extractViewOnceNode(rawMsg, wasViewOnceWrapped = false, depth = 0) {
  if (!rawMsg || typeof rawMsg !== 'object' || depth > 12) return null;

  for (const wrapper of UNWRAP_VIEW_ONCE_CONTAINERS) {
    const inner = rawMsg[wrapper]?.message;
    if (inner && typeof inner === 'object') {
      const nextWrapped = wasViewOnceWrapped || VIEW_ONCE_ONLY_WRAPPERS.has(wrapper);
      const found = extractViewOnceNode(inner, nextWrapped, depth + 1);
      if (found) return found;
    }
  }

  if (rawMsg.imageMessage && (wasViewOnceWrapped || rawMsg.imageMessage.viewOnce === true)) {
    return { mediaType: 'image', node: rawMsg.imageMessage };
  }
  if (rawMsg.videoMessage && (wasViewOnceWrapped || rawMsg.videoMessage.viewOnce === true)) {
    return { mediaType: 'video', node: rawMsg.videoMessage };
  }
  if (rawMsg.audioMessage && (wasViewOnceWrapped || rawMsg.audioMessage.viewOnce === true)) {
    return { mediaType: 'audio', node: rawMsg.audioMessage };
  }
  return null;
}

function isViewOnceMsg(rawMsg) {
  return Boolean(extractViewOnceNode(rawMsg));
}

function extractViewOnceMedia(msgContent) {
  const vo = extractViewOnceNode(msgContent);
  if (!vo) return null;
  return { mediaType: vo.mediaType, mediaContent: vo.node };
}

async function sendMediaBufferUnlocked(
  sock,
  targetJid,
  mediaType,
  buffer,
  mimetype,
  ptt,
  captionText,
  quotedMsg = undefined
) {
  if (!buffer || buffer.length === 0) return false;
  const opts = quotedMsg ? { quoted: quotedMsg } : undefined;
  let tempPath = null;

  try {
    // Write large media (>2 MB) to a transient temp file so Baileys streams it, then clean up immediately
    let payloadMedia = buffer;
    if (buffer.length > MAX_VO_MEMORY_BUFFER_BYTES) {
      const ext = mediaType === 'image' ? 'jpg' : mediaType === 'video' ? 'mp4' : 'ogg';
      tempPath = path.join(
        os.tmpdir(),
        `bunny-vosend-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`
      );
      await fs.writeFile(tempPath, buffer);
      payloadMedia = { url: tempPath };
    }

    if (mediaType === 'image') {
      await sock.sendMessage(
        targetJid,
        {
          image: payloadMedia,
          caption: captionText || undefined,
          mimetype: mimetype || 'image/jpeg',
          viewOnce: false,
        },
        opts
      );
    } else if (mediaType === 'video') {
      await sock.sendMessage(
        targetJid,
        {
          video: payloadMedia,
          caption: captionText || undefined,
          mimetype: mimetype || 'video/mp4',
          viewOnce: false,
        },
        opts
      );
    } else {
      if (captionText) await sock.sendMessage(targetJid, { text: captionText }, opts);
      await sock.sendMessage(targetJid, {
        audio: payloadMedia,
        mimetype: mimetype || 'audio/ogg; codecs=opus',
        ptt: Boolean(ptt),
      });
    }
    return true;
  } finally {
    if (tempPath) {
      await fs.unlink(tempPath).catch(() => {});
    }
  }
}

function cacheViewOnceRawRef(msgId, meta, rawMsg) {
  if (!msgId || !rawMsg) return;
  const existing = viewOnceCache.get(msgId);
  const { binPath, metaPath } = getViewOnceDiskPaths(msgId);
  const merged = {
    buffer: existing?.buffer || null,
    rawMsg,
    mimetype: meta.mimetype || existing?.mimetype || '',
    mediaType: meta.mediaType || existing?.mediaType || null,
    ptt: Boolean(meta.ptt ?? existing?.ptt),
    caption: meta.caption || existing?.caption || '',
    sender: meta.sender || existing?.sender || 'Unknown',
    senderName: meta.senderName || existing?.senderName || 'Unknown Contact',
    senderNumber: meta.senderNumber || existing?.senderNumber || 'Unknown',
    senderJid: normalizeWhatsAppJid(meta.senderJid || existing?.senderJid || ''),
    chatJid: normalizeWhatsAppJid(meta.chatJid || existing?.chatJid || ''),
    timestamp: existing?.timestamp || Date.now(),
    binPath: existing?.binPath || binPath,
    metaPath: existing?.metaPath || metaPath,
  };
  if (viewOnceCache.has(msgId)) viewOnceCache.delete(msgId);
  viewOnceCache.set(msgId, merged);
  console.log(
    `[VO] cache-raw key=${msgId} type=${merged.mediaType} chat=${merged.chatJid} hasBuf=${Boolean(merged.buffer?.length)} memSize=${viewOnceCache.size}`
  );

  while (viewOnceCache.size > MAX_VIEW_ONCE_CACHE) {
    const oldestKey = viewOnceCache.keys().next().value;
    const oldestEntry = viewOnceCache.get(oldestKey);
    viewOnceCache.delete(oldestKey);
    if (oldestEntry?.binPath) fs.unlink(oldestEntry.binPath).catch(() => {});
    if (oldestEntry?.metaPath) fs.unlink(oldestEntry.metaPath).catch(() => {});
  }
}

async function saveViewOnceEntry(msgId, entry, buffer) {
  const existing = viewOnceCache.get(msgId);
  const { binPath, metaPath } = getViewOnceDiskPaths(msgId);
  await fs.mkdir(VO_CACHE_DIR, { recursive: true }).catch(() => {});

  const metadata = {
    mimetype: entry.mimetype || existing?.mimetype || '',
    mediaType: entry.mediaType || existing?.mediaType || null,
    ptt: Boolean(entry.ptt ?? existing?.ptt),
    caption: entry.caption || existing?.caption || '',
    sender: entry.sender || existing?.sender || entry.senderNumber || 'Unknown',
    senderName: entry.senderName || existing?.senderName || 'Unknown Contact',
    senderNumber: entry.senderNumber || existing?.senderNumber || 'Unknown',
    senderJid: normalizeWhatsAppJid(entry.senderJid || existing?.senderJid || ''),
    chatJid: normalizeWhatsAppJid(entry.chatJid || existing?.chatJid || ''),
    timestamp: Date.now(),
  };

  if (binPath && buffer?.length) {
    await fs.writeFile(binPath, buffer).catch((err) => {
      console.warn('[view-once] Disk buffer write failed:', err?.message || err);
    });
  }
  if (metaPath) {
    await fs.writeFile(metaPath, JSON.stringify(metadata), 'utf8').catch((err) => {
      console.warn('[view-once] Disk metadata write failed:', err?.message || err);
    });
  }

  // Keep only small buffers (<= 2 MB) in RAM; larger media are read from bounded /tmp/vo_cache on demand
  const memBuffer = buffer && buffer.length <= MAX_VO_MEMORY_BUFFER_BYTES ? buffer : null;
  if (viewOnceCache.has(msgId)) viewOnceCache.delete(msgId);
  viewOnceCache.set(msgId, {
    buffer: memBuffer,
    rawMsg: entry.rawMsg || existing?.rawMsg || null,
    ...metadata,
    binPath,
    metaPath,
  });

  // Evict oldest entries beyond MAX_VIEW_ONCE_CACHE (100) from both memory and /tmp/bunny_vo
  console.log(
    `[VO] cache-save key=${msgId} type=${metadata.mediaType} bytes=${buffer?.length || 0} memBuf=${Boolean(memBuffer)} disk=${binPath} memSize=${viewOnceCache.size}`
  );
  while (viewOnceCache.size > MAX_VIEW_ONCE_CACHE) {
    const oldestKey = viewOnceCache.keys().next().value;
    const oldestEntry = viewOnceCache.get(oldestKey);
    viewOnceCache.delete(oldestKey);
    if (oldestEntry?.binPath) fs.unlink(oldestEntry.binPath).catch(() => {});
    if (oldestEntry?.metaPath) fs.unlink(oldestEntry.metaPath).catch(() => {});
  }
  await pruneVoCacheDir().catch(() => {});
}

async function handleViewOnceMessage(sock, msg) {
  if (!msg?.key?.id || !msg?.message) return;
  const vo = extractViewOnceNode(msg.message);
  if (!vo || !vo.node) return;

  const remoteJid = msg.key.remoteJid || '';
  const msgId = msg.key.id;
  const mediaType = vo.mediaType;
  const mediaNode = vo.node;

  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderJid = normalizeWhatsAppJid(resolveSenderJid(msg));
  const senderNumber = resolveSenderNumber(senderJid, msg.key);
  const sender = `${senderName} (${senderNumber})`;
  const mimetype =
    mediaNode.mimetype ||
    (mediaType === 'image'
      ? 'image/jpeg'
      : mediaType === 'video'
        ? 'video/mp4'
        : 'audio/ogg; codecs=opus');
  const ptt = Boolean(mediaNode.ptt);
  const originalCaption = mediaNode.caption?.trim() || '';

  // Immediately cache FULL raw message (mediaKey, directPath, url) BEFORE WhatsApp strips quotedMessage or download runs
  cacheViewOnceRawRef(
    msgId,
    {
      mimetype,
      mediaType,
      ptt,
      caption: originalCaption,
      sender,
      senderName,
      senderNumber,
      senderJid,
      chatJid: normalizeWhatsAppJid(remoteJid),
    },
    msg
  );

  // Reuse already-downloaded buffer if present in cache/disk
  let buffer = viewOnceCache.get(msgId)?.buffer || null;
  if (!buffer || buffer.length === 0) {
    const { binPath } = getViewOnceDiskPaths(msgId);
    if (binPath && existsSync(binPath)) {
      buffer = await fs.readFile(binPath).catch(() => null);
    }
  }

  // Download stream directly via downloadContentFromMessage + streamToBuffer (bounded by downloadSemaphore & size caps)
  // Fallbacks: (1) original wrapped msg, (2) unwrapped direct media node (handles both viewOnceMessageV2 & viewOnce: true)
  if (!buffer || buffer.length === 0) {
    try {
      assertMediaWithinLimit(mediaNode, mediaType);
      buffer = await downloadSemaphore.run(async () => {
        try {
          const stream = await downloadContentFromMessage(mediaNode, mediaType);
          return await streamToBuffer(stream);
        } catch (streamErr) {
          console.warn(
            `[view-once] downloadContentFromMessage failed for ${msgId}, retrying downloadMediaMessage:`,
            streamErr?.message || streamErr
          );
          try {
            return await downloadMediaMessage(
              msg,
              'buffer',
              {},
              { logger, reuploadRequest: sock.updateMediaMessage }
            );
          } catch (wrappedErr) {
            console.warn(
              `[view-once] Wrapped downloadMediaMessage failed for ${msgId}, retrying unwrapped node:`,
              wrappedErr?.message || wrappedErr
            );
            const mediaKeyName = `${mediaType}Message`;
            return await downloadMediaMessage(
              { key: msg.key, message: { [mediaKeyName]: mediaNode } },
              'buffer',
              {},
              { logger, reuploadRequest: sock.updateMediaMessage }
            );
          }
        }
      });
      if (buffer && buffer.length > 0) {
        await saveViewOnceEntry(
          msgId,
          {
            rawMsg: msg,
            mimetype,
            mediaType,
            ptt,
            caption: originalCaption,
            sender,
            senderName,
            senderNumber,
            senderJid,
            chatJid: normalizeWhatsAppJid(remoteJid),
          },
          buffer
        );
      }
    } catch (err) {
      console.error(`[view-once] Media download failed for ${msgId}:`, err?.message || err);
      return;
    }
  }

  if (!buffer || buffer.length === 0) return;

  // Auto View-Once forward strictly to owner's personal WhatsApp JID (keeps it out of LOG_NUMBER status spam)
  if (!AUTO_VIEW_ONCE_ENABLED) {
    console.log(`[VO] auto-send skipped key=${msgId} reason=AUTO_VIEW_ONCE_disabled`);
    return;
  }
  const logJid = getOwnerPersonalJid(sock);
  if (!logJid) {
    console.log(`[VO] auto-send skipped key=${msgId} reason=no_ownerPersonalJid`);
    return;
  }

  if (savedViewOnceIds.has(msgId)) {
    console.log(`[VO] auto-send skipped key=${msgId} reason=duplicate`);
    return;
  }
  savedViewOnceIds.add(msgId);
  if (savedViewOnceIds.size > 500) {
    savedViewOnceIds.delete(savedViewOnceIds.values().next().value);
  }

  const chatLabel = await getChatLabel(sock, remoteJid);
  const captionLines = [
    '*Saved View-Once Media*',
    `From: ${sender}`,
    `Chat: ${chatLabel}`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);

  try {
    const ok = await sendMediaBufferUnlocked(
      sock,
      logJid,
      mediaType,
      buffer,
      mimetype,
      ptt,
      captionLines.join('\n')
    );
    if (!ok) savedViewOnceIds.delete(msgId);
    console.log(`[VO] auto-send result key=${msgId} to=${logJid} type=${mediaType} ok=${ok}`);
    if (ok) console.log(`[view-once] Auto-saved ${mediaType} from ${sender}`);
  } catch (err) {
    savedViewOnceIds.delete(msgId);
    console.error(`[VO] auto-send error key=${msgId} to=${logJid}:`, err?.message || err);
    console.error(`[view-once] Auto-forward failed from ${senderNumber}:`, err?.message || err);
  }
}

async function resolveViewOnceById(sock, targetId, quotedRaw = null, fallbackKey = null, fallbackChatJid = '') {
  let mediaType = null;
  let mimetype = '';
  let ptt = false;
  let caption = '';
  let buffer = null;

  // 1. Check in-memory viewOnceCache first, then /tmp/bunny_vo/<id>.bin + .json sidecar
  if (targetId) {
    const cached = viewOnceCache.get(targetId);
    if (cached?.buffer && cached.buffer.length > 0) {
      console.log(`[VO] lookup key=${targetId} hit=memory bytes=${cached.buffer.length} type=${cached.mediaType}`);
      return {
        buffer: cached.buffer,
        mediaType: cached.mediaType,
        mimetype: cached.mimetype,
        ptt: Boolean(cached.ptt),
        caption: cached.caption || '',
      };
    }

    const { binPath, metaPath } = getViewOnceDiskPaths(targetId);
    if (binPath && existsSync(binPath)) {
      buffer = await fs.readFile(binPath).catch(() => null);
    }
    if (metaPath && existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
        mediaType = meta.mediaType || null;
        mimetype = meta.mimetype || '';
        ptt = Boolean(meta.ptt);
        caption = meta.caption || '';
      } catch {
        // Ignore malformed sidecar
      }
    }
    if (buffer && buffer.length > 0 && !mediaType && quotedRaw) {
      const innerQuote = unwrapMessage(quotedRaw);
      const qt = getContentType(innerQuote);
      if (qt === 'imageMessage' || innerQuote?.imageMessage) {
        mediaType = 'image';
        mimetype = mimetype || innerQuote.imageMessage?.mimetype || 'image/jpeg';
        caption = caption || innerQuote.imageMessage?.caption?.trim() || '';
      } else if (qt === 'videoMessage' || innerQuote?.videoMessage) {
        mediaType = 'video';
        mimetype = mimetype || innerQuote.videoMessage?.mimetype || 'video/mp4';
        caption = caption || innerQuote.videoMessage?.caption?.trim() || '';
      } else if (qt === 'audioMessage' || innerQuote?.audioMessage) {
        mediaType = 'audio';
        mimetype = mimetype || innerQuote.audioMessage?.mimetype || 'audio/ogg; codecs=opus';
        ptt = Boolean(innerQuote.audioMessage?.ptt);
      }
    }
    if (buffer && buffer.length > 0 && mediaType) {
      console.log(`[VO] lookup key=${targetId} hit=disk path=${binPath} bytes=${buffer.length} type=${mediaType}`);
      return { buffer, mediaType, mimetype, ptt, caption };
    }
    console.log(
      `[VO] lookup key=${targetId} hit=none memHas=${Boolean(cached)} diskHas=${Boolean(buffer?.length)} path=${binPath}`
    );
  }

  // 2. Fallback: extract image/video/audio from viewOnceCache rawMsg, messageCache rawMsg, or quotedMessage
  const voRaw = targetId ? viewOnceCache.get(targetId)?.rawMsg : null;
  const cachedRaw = voRaw || (targetId ? messageCache.get(targetId)?.rawMsg : null);
  const innerCached = cachedRaw?.message ? unwrapMessage(cachedRaw.message) : null;
  const innerQuote = quotedRaw ? unwrapMessage(quotedRaw) : null;

  const pickMediaNode = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    if (obj.imageMessage) return { mediaType: 'image', node: obj.imageMessage, msgKey: 'imageMessage' };
    if (obj.videoMessage) return { mediaType: 'video', node: obj.videoMessage, msgKey: 'videoMessage' };
    if (obj.audioMessage) return { mediaType: 'audio', node: obj.audioMessage, msgKey: 'audioMessage' };
    return null;
  };

  const hasMediaLocator = (entry) =>
    Boolean(entry?.node?.url || entry?.node?.directPath || entry?.node?.mediaKey);

  const cachedMedia = pickMediaNode(innerCached);
  const quotedMedia = pickMediaNode(innerQuote);
  const picked =
    (cachedMedia && hasMediaLocator(cachedMedia) ? cachedMedia : null) ||
    (quotedMedia && hasMediaLocator(quotedMedia) ? quotedMedia : null) ||
    cachedMedia ||
    quotedMedia;

  if (!picked || !picked.node) return null;

  const mediaNode = picked.node;
  const targetType = picked.mediaType;
  const msgKey = picked.msgKey;

  try {
    const stream = await downloadContentFromMessage(mediaNode, targetType);
    buffer = await streamToBuffer(stream);
  } catch (streamErr) {
    console.warn(
      '[vv] downloadContentFromMessage failed, retrying downloadMediaMessage reupload:',
      streamErr?.message || streamErr
    );
    const reuploadObj = {
      key: {
        remoteJid: cachedRaw?.key?.remoteJid || fallbackKey?.remoteJid || fallbackChatJid,
        id: targetId || fallbackKey?.id,
        participant: cachedRaw?.key?.participant || fallbackKey?.participant || undefined,
      },
      message: {
        [msgKey]: mediaNode,
      },
    };
    buffer = await downloadMediaMessage(
      reuploadObj,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
  }

  if (!buffer || buffer.length === 0) throw new Error('Downloaded media buffer is empty.');

  mediaType = targetType;
  mimetype =
    mediaNode.mimetype ||
    (mediaType === 'image'
      ? 'image/jpeg'
      : mediaType === 'video'
        ? 'video/mp4'
        : 'audio/ogg; codecs=opus');
  ptt = Boolean(mediaNode.ptt);
  caption = mediaNode.caption?.trim() || '';

  if (targetId) {
    await saveViewOnceEntry(
      targetId,
      {
        rawMsg: cachedRaw || null,
        mimetype,
        mediaType,
        ptt,
        caption,
        sender: 'Unknown',
        senderName: 'Unknown Contact',
        senderNumber: 'Unknown',
        chatJid: fallbackChatJid,
      },
      buffer
    );
  }

  return { buffer, mediaType, mimetype, ptt, caption };
}

async function handleManualViewOnceCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo =
    msg.message?.extendedTextMessage?.contextInfo || extractContextInfo(msg.message);
  const stanzaId = contextInfo?.stanzaId;
  const quotedRaw = contextInfo?.quotedMessage;

  let resolved = null;
  try {
    resolved = await resolveViewOnceById(
      sock,
      stanzaId,
      quotedRaw,
      {
        remoteJid: contextInfo?.remoteJid || chatJid,
        id: stanzaId || msg.key.id,
        participant: contextInfo?.participant || undefined,
      },
      chatJid
    );
  } catch (err) {
    console.error('[vv] Fallback View-Once download failed:', err?.message || err);
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not unlock View-Once media: ${err?.message || 'Expired or unavailable'}` },
        { quoted: msg }
      )
      .catch(() => {});
    return;
  }

  if (!resolved) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please reply to a View-Once photo, video, or audio with ${COMMAND_PREFIX}vv (if sent before restart, it may not be cached).`,
      },
      { quoted: msg }
    );
    return;
  }

  try {
    await sendMediaBufferUnlocked(
      sock,
      chatJid,
      resolved.mediaType,
      resolved.buffer,
      resolved.mimetype,
      resolved.ptt,
      resolved.caption || 'Unlocked View-Once Media',
      msg
    );
  } catch (err) {
    console.error('[vv] Send failed:', err?.message || err);
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not send View-Once media: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

async function handleViewOnceReaction(sock, reactions) {
  if (!Array.isArray(reactions)) return;
  for (const item of reactions) {
    try {
      const targetKey = item?.key;
      const reaction = item?.reaction;
      if (!targetKey?.id || !targetKey?.remoteJid) continue;
      if (reaction?.text !== '🫣') continue;

      // Owner-only shortcut
      const authorKey = reaction?.key;
      const isOwner = Boolean(authorKey && isOwnerMessage(sock, { key: authorKey }));
      console.log(
        `[VO] react 🫣 key=${targetKey.id} chat=${targetKey.remoteJid} fromMe=${Boolean(authorKey?.fromMe)} isOwner=${isOwner} memHas=${viewOnceCache.has(targetKey.id)}`
      );
      if (!isOwner) continue;

      const chatJid = targetKey.remoteJid;
      const targetJid =
        process.env.VO_REACT_TO_LOG === 'true' ? getOwnerPersonalJid(sock) || chatJid : chatJid;

      let resolved = null;
      try {
        resolved = await resolveViewOnceById(sock, targetKey.id, null, targetKey, chatJid);
      } catch (err) {
        console.error(`[VO] react lookup/unlock failed key=${targetKey.id}:`, err?.message || err);
        console.error('[vo-react] Unlock failed:', err?.message || err);
        await sock
          .sendMessage(targetJid, {
            text: `Could not unlock View-Once media: ${err?.message || 'Expired or unavailable'}`,
          })
          .catch(() => {});
        continue;
      }

      if (!resolved) {
        await sock
          .sendMessage(targetJid, {
            text: 'Could not unlock that message — it was not found in the cache (it may have been sent before a restart or is not media).',
          })
          .catch(() => {});
        continue;
      }

      await sendMediaBufferUnlocked(
        sock,
        targetJid,
        resolved.mediaType,
        resolved.buffer,
        resolved.mimetype,
        resolved.ptt,
        resolved.caption || 'Unlocked View-Once Media'
      );
      console.log(`[vo-react] Unlocked ${resolved.mediaType} (${targetKey.id}) via 🫣 reaction.`);
    } catch (err) {
      console.error('[vo-react] Error:', err?.message || err);
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Anti-Delete & Anti-Edit Message Logger (Bounded 2,000 Map -> LOG_JID)
// ---------------------------------------------------------------------------
function cacheIncomingMessage(msg) {
  if (!msg?.key?.id || !msg?.key?.remoteJid) return;
  if (msg.key.remoteJid === 'status@broadcast') return;

  const unwrapped = unwrapMessage(msg.message);
  if (!unwrapped || unwrapped.protocolMessage || unwrapped.reactionMessage) return;

  let mediaType = null;
  let mediaContent = null;
  if (unwrapped.imageMessage) {
    mediaType = 'image';
    mediaContent = unwrapped.imageMessage;
  } else if (unwrapped.videoMessage) {
    mediaType = 'video';
    mediaContent = unwrapped.videoMessage;
  } else if (unwrapped.audioMessage) {
    mediaType = 'audio';
    mediaContent = unwrapped.audioMessage;
  } else if (unwrapped.stickerMessage) {
    mediaType = 'sticker';
    mediaContent = unwrapped.stickerMessage;
  }

  const text = extractText(unwrapped);
  if (!text && !mediaType) return;

  const id = msg.key.id;
  if (messageCache.has(id)) messageCache.delete(id);

  messageCache.set(id, {
    rawMsg: msg,
    remoteJid: msg.key.remoteJid,
    chatJid: msg.key.remoteJid,
    senderJid: resolveSenderJid(msg),
    pushName: msg.pushName?.trim() || 'Unknown Contact',
    senderName: msg.pushName?.trim() || 'Unknown Contact',
    text,
    mediaType,
    mimetype: mediaContent?.mimetype || null,
    ptt: Boolean(mediaContent?.ptt),
    timestamp: Date.now(),
  });

  pruneMessageCache();
}

async function recoverDeletedMessage(sock, targetKey) {
  if (!targetKey?.id || targetKey.fromMe) return;
  if (targetKey.remoteJid === 'status@broadcast') return;

  // Route Anti-Delete alerts strictly to owner's personal JID (separate from LOG_NUMBER statuses)
  const logJid = getOwnerPersonalJid(sock);
  if (!logJid) return;

  const cached = messageCache.get(targetKey.id);
  if (!cached) return;
  messageCache.delete(targetKey.id);

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderNormalized = cached.senderJid ? jidNormalizedUser(cached.senderJid) : '';
  if (
    senderNormalized &&
    ((ownerJid && senderNormalized === ownerJid) || (ownerLid && senderNormalized === ownerLid))
  ) {
    return;
  }

  const chatLabel = await getChatLabel(sock, cached.remoteJid || targetKey.remoteJid);
  const deletedAt = formatColomboTimestamp(new Date());
  const senderNumber = resolveSenderNumber(cached.senderJid, cached.rawMsg?.key || targetKey);

  const header = [
    '*Deleted Message Detected*',
    `From: ${cached.senderName} (${senderNumber})`,
    `Chat: ${chatLabel}`,
    `Deleted At: ${deletedAt}`,
  ].join('\n');

  try {
    if (cached.mediaType) {
      const buffer = await downloadMediaMessage(
        cached.rawMsg,
        'buffer',
        {},
        { logger, reuploadRequest: sock.updateMediaMessage }
      );
      if (buffer && buffer.length > 0) {
        if (cached.mediaType === 'image') {
          await sock.sendMessage(logJid, {
            image: buffer,
            caption: cached.text ? `${header}\n\n${cached.text}` : header,
            mimetype: cached.mimetype || 'image/jpeg',
          });
        } else if (cached.mediaType === 'video') {
          await sock.sendMessage(logJid, {
            video: buffer,
            caption: cached.text ? `${header}\n\n${cached.text}` : header,
            mimetype: cached.mimetype || 'video/mp4',
          });
        } else if (cached.mediaType === 'audio') {
          await sock.sendMessage(logJid, { text: header });
          await sock.sendMessage(logJid, {
            audio: buffer,
            mimetype: cached.mimetype || 'audio/ogg; codecs=opus',
            ptt: cached.ptt,
          });
        } else if (cached.mediaType === 'sticker') {
          await sock.sendMessage(logJid, { text: header });
          await sock.sendMessage(logJid, {
            sticker: buffer,
            mimetype: cached.mimetype || 'image/webp',
          });
        }
        return;
      }
    }

    const body = cached.text
      ? `${header}\n\n${cached.text}`
      : `${header}\n\n[Deleted ${cached.mediaType || 'message'} could not be downloaded]`;
    await sock.sendMessage(logJid, { text: body });
  } catch (err) {
    console.error('[anti-delete] Failed:', err?.message || err);
    await sock
      .sendMessage(logJid, {
        text: cached.text
          ? `${header}\n\n${cached.text}`
          : `${header}\n\n[Deleted ${cached.mediaType || 'media'} could not be downloaded]`,
      })
      .catch(() => {});
  }
}

function extractEditPayload(rawMessage, fallbackKey) {
  if (!rawMessage || typeof rawMessage !== 'object') return null;

  const proto =
    rawMessage.protocolMessage ||
    rawMessage.editedMessage?.message?.protocolMessage ||
    rawMessage.ephemeralMessage?.message?.protocolMessage;

  if (
    proto &&
    (proto.type === 14 || proto.type === 'MESSAGE_EDIT' || proto.editedMessage)
  ) {
    const unwrappedEdited = unwrapMessage(proto.editedMessage);
    const newText = (
      unwrappedEdited?.conversation ||
      unwrappedEdited?.extendedTextMessage?.text ||
      unwrappedEdited?.imageMessage?.caption ||
      unwrappedEdited?.videoMessage?.caption ||
      extractText(proto.editedMessage) ||
      ''
    ).trim();
    const targetId = proto.key?.id || fallbackKey?.id;
    if (targetId && newText) {
      return {
        targetId,
        newText,
        remoteJid: proto.key?.remoteJid || fallbackKey?.remoteJid,
        targetKey: proto.key || fallbackKey,
      };
    }
  }

  return null;
}

async function reportEditedMessage(
  sock,
  targetId,
  newText,
  targetKey,
  msgKey,
  rawMessage,
  pushName
) {
  if (!targetId || !newText) return false;

  const cached = messageCache.get(targetId);
  const originalText = cached?.text || '(Original text not in cache)';
  if (cached && cached.text === newText) return false;

  // Deduplicate across messages.upsert & messages.update using recentEdits Set
  const signature = `${targetId}:${newText}`;
  if (recentEdits.has(signature)) return false;
  recentEdits.add(signature);
  while (recentEdits.size > MAX_EDIT_DEDUP) {
    recentEdits.delete(recentEdits.values().next().value);
  }

  // Route Anti-Edit alerts strictly to owner's personal JID (separate from LOG_NUMBER statuses)
  const logJid = getOwnerPersonalJid(sock);
  if (!logJid) return false;

  const effectiveKey = targetKey || msgKey;
  const senderJid = cached?.senderJid || resolveSenderJid({ key: effectiveKey });

  // Update messageCache with new text so consecutive edits are also tracked
  if (cached) {
    cached.text = newText;
    cached.timestamp = Date.now();
  } else {
    messageCache.set(targetId, {
      rawMsg: { key: effectiveKey, message: rawMessage },
      remoteJid: effectiveKey?.remoteJid || msgKey?.remoteJid,
      chatJid: effectiveKey?.remoteJid || msgKey?.remoteJid,
      senderJid,
      pushName: pushName?.trim() || (effectiveKey?.fromMe ? 'You' : 'Unknown Contact'),
      senderName: pushName?.trim() || (effectiveKey?.fromMe ? 'You' : 'Unknown Contact'),
      text: newText,
      mediaType: null,
      mimetype: null,
      ptt: false,
      timestamp: Date.now(),
    });
  }

  const senderName =
    cached?.pushName || pushName?.trim() || (effectiveKey?.fromMe ? 'You' : 'Unknown Contact');
  const senderNumber = resolveSenderNumber(senderJid, effectiveKey);
  const chatLabel = await getChatLabel(
    sock,
    cached?.chatJid || effectiveKey?.remoteJid || msgKey?.remoteJid
  );

  const report = [
    '✏️ *Message Edited!*',
    `👤 *From:* ${senderName} (${senderNumber})`,
    `💬 *Chat:* ${chatLabel}`,
    '',
    '📜 *Original Message:*',
    originalText,
    '',
    '🆕 *Edited Message:*',
    newText,
  ].join('\n');

  await sock.sendMessage(logJid, { text: report }).catch((err) => {
    console.error('[anti-edit] Failed:', err?.message || err);
  });
  return true;
}

async function handleEditedMessage(sock, rawMessage, msgKey, pushName) {
  if (!msgKey || !rawMessage) return false;
  const edit = extractEditPayload(rawMessage, msgKey);
  if (!edit) return false;
  return reportEditedMessage(
    sock,
    edit.targetId,
    edit.newText,
    edit.targetKey,
    msgKey,
    rawMessage,
    pushName
  );
}

// ---------------------------------------------------------------------------
// 10. Sticker, Media & Utility Plugins (.sticker, .take, .toimg, .mp3, .save, .jid)
// ---------------------------------------------------------------------------
async function applyStickerExif(webpBuffer, packName = 'Bunny Bot', authorName = 'Bunny WA Bot') {
  if (!WebpImage) return webpBuffer;
  try {
    const img = new WebpImage();
    await img.load(webpBuffer);
    const jsonPayload = {
      'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
      'sticker-pack-name': String(packName || 'Bunny Bot').trim(),
      'sticker-pack-publisher': String(authorName || 'Bunny WA Bot').trim(),
      emojis: ['✨'],
    };
    const exifHeader = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]);
    const jsonBuf = Buffer.from(JSON.stringify(jsonPayload), 'utf8');
    const exif = Buffer.concat([exifHeader, jsonBuf]);
    exif.writeUIntLE(jsonBuf.length, 14, 4);
    img.exif = exif;
    return await img.save(null);
  } catch (err) {
    console.warn('[sticker] EXIF write failed, returning raw WebP:', err?.message || err);
    return webpBuffer;
  }
}

async function downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped) {
  const quotedKey = {
    remoteJid: contextInfo.remoteJid || msg.key.remoteJid,
    id: contextInfo.stanzaId,
    participant: contextInfo.participant || undefined,
  };
  if (quotedUnwrapped?.imageMessage) assertMediaWithinLimit(quotedUnwrapped.imageMessage, 'image');
  if (quotedUnwrapped?.videoMessage) assertMediaWithinLimit(quotedUnwrapped.videoMessage, 'video');
  if (quotedUnwrapped?.audioMessage) assertMediaWithinLimit(quotedUnwrapped.audioMessage, 'audio');
  return downloadSemaphore.run(() =>
    downloadMediaMessage(
      { key: quotedKey, message: quotedUnwrapped },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    )
  );
}

async function handleStickerCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const isImage = Boolean(quotedUnwrapped?.imageMessage);
  const isVideo = Boolean(quotedUnwrapped?.videoMessage);

  if (!isImage && !isVideo) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to an image or short video/GIF (<10s) with ${COMMAND_PREFIX}sticker.` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const mediaBuffer = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!mediaBuffer?.length) throw new Error('Could not download replied media.');

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-sticker-'));
    const inPath = path.join(tempDir, isImage ? 'input.img' : 'input.mp4');
    const outPath = path.join(tempDir, 'output.webp');
    await fs.writeFile(inPath, mediaBuffer);

    const vf =
      'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000';
    const args = isImage
      ? ['-y', '-i', inPath, '-vf', vf, '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '75', '-an', outPath]
      : [
          '-y',
          '-i',
          inPath,
          '-t',
          '10',
          '-vf',
          `fps=15,${vf}`,
          '-vcodec',
          'libwebp',
          '-loop',
          '0',
          '-preset',
          'default',
          '-an',
          '-vsync',
          '0',
          '-q:v',
          '60',
          outPath,
        ];

    await execFileAsync('ffmpeg', args, { timeout: 45_000 });
    const rawWebp = await fs.readFile(outPath);
    const stickerBuffer = await applyStickerExif(rawWebp, 'Bunny Bot', 'Bunny WA Bot');

    await sock.sendMessage(chatJid, { sticker: stickerBuffer }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[sticker] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Could not create sticker: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleTakeStickerCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);

  if (!quotedUnwrapped?.stickerMessage) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to a sticker with ${COMMAND_PREFIX}take <packname>.` },
      { quoted: msg }
    );
    return;
  }

  const input = (rawArgs || '').trim();
  const [packRaw, authorRaw] = input.split('|');
  const packName = (packRaw || 'Bunny Bot').trim();
  const authorName = (authorRaw || 'Bunny WA Bot').trim();

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const rawWebp = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!rawWebp?.length) throw new Error('Could not download replied sticker.');
    const repacked = await applyStickerExif(rawWebp, packName, authorName);
    await sock.sendMessage(chatJid, { sticker: repacked }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[take] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Could not repack sticker: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  }
}

async function handleToImgCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);

  if (!quotedUnwrapped?.stickerMessage) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to a non-animated sticker with ${COMMAND_PREFIX}toimg.` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const stickerBuf = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!stickerBuf?.length) throw new Error('Could not download sticker.');

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-toimg-'));
    const inPath = path.join(tempDir, 'input.webp');
    const outPath = path.join(tempDir, 'output.png');
    await fs.writeFile(inPath, stickerBuf);

    await execFileAsync('ffmpeg', ['-y', '-i', inPath, '-frames:v', '1', outPath], { timeout: 25_000 });
    const imgBuf = await fs.readFile(outPath);
    await sock.sendMessage(chatJid, { image: imgBuf, mimetype: 'image/png' }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[toimg] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Could not convert sticker to image: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleToMp3Command(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const isVideo = Boolean(quotedUnwrapped?.videoMessage);
  const isAudio = Boolean(quotedUnwrapped?.audioMessage);

  if (!isVideo && !isAudio) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to a video or voice note with ${COMMAND_PREFIX}mp3.` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const mediaBuf = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!mediaBuf?.length) throw new Error('Could not download replied media.');

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-mp3-'));
    const inPath = path.join(tempDir, isVideo ? 'input.mp4' : 'input.ogg');
    const outPath = path.join(tempDir, 'output.mp3');
    await fs.writeFile(inPath, mediaBuf);

    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', inPath, '-vn', '-acodec', 'libmp3lame', '-q:a', '2', outPath],
      { timeout: 60_000 }
    );
    const mp3Buf = await fs.readFile(outPath);
    await sock.sendMessage(
      chatJid,
      { audio: mp3Buf, mimetype: 'audio/mpeg', fileName: 'audio.mp3' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[mp3] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Could not extract MP3 audio: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleSaveStatusCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);

  if (!quotedUnwrapped) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to a WhatsApp Status with ${COMMAND_PREFIX}save.` },
      { quoted: msg }
    );
    return;
  }

  try {
    if (quotedUnwrapped.imageMessage) {
      const buf = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
      await sock.sendMessage(
        chatJid,
        {
          image: buf,
          caption: quotedUnwrapped.imageMessage.caption || undefined,
          mimetype: quotedUnwrapped.imageMessage.mimetype || 'image/jpeg',
        },
        { quoted: msg }
      );
    } else if (quotedUnwrapped.videoMessage) {
      const buf = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
      await sock.sendMessage(
        chatJid,
        {
          video: buf,
          caption: quotedUnwrapped.videoMessage.caption || undefined,
          mimetype: quotedUnwrapped.videoMessage.mimetype || 'video/mp4',
        },
        { quoted: msg }
      );
    } else {
      const text = extractText(quotedUnwrapped);
      if (!text) throw new Error('Replied status contains no supported media or text.');
      await sock.sendMessage(chatJid, { text }, { quoted: msg });
    }
  } catch (err) {
    console.error('[save] Failed:', err?.message || err);
    await sock
      .sendMessage(chatJid, { text: `Could not save that status: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  }
}

async function handleVideoNoteCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  if (!quotedUnwrapped?.videoMessage) return false;

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const videoBuffer = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!videoBuffer?.length) throw new Error('Downloaded video buffer is empty.');
    await sock.sendMessage(
      chatJid,
      {
        video: videoBuffer,
        ptv: true,
        mimetype: quotedUnwrapped.videoMessage.mimetype || 'video/mp4',
        contextInfo: { isForwarded: false, forwardingScore: 0 },
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[ptv] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
  }
  return true;
}

async function handleJidCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const target =
    contextInfo?.mentionedJid?.[0] ||
    contextInfo?.participant ||
    chatJid;
  await sock.sendMessage(chatJid, { text: target }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// 10b. Adapted Lavanter Media, Profile & MediaFire Tools (Low-RAM + Cleanup)
// ---------------------------------------------------------------------------
function parseMediaTimeSeconds(token) {
  if (!token || typeof token !== 'string') return NaN;
  const cleaned = token.trim();
  if (/^\d+(\.\d+)?$/.test(cleaned)) {
    const val = Number(cleaned);
    return Number.isFinite(val) && val >= 0 ? val : NaN;
  }
  const parts = cleaned.split(':');
  if (parts.length < 2 || parts.length > 3) return NaN;
  let total = 0;
  for (const part of parts) {
    if (!/^\d+(\.\d+)?$/.test(part)) return NaN;
    total = total * 60 + Number(part);
  }
  return Number.isFinite(total) && total >= 0 ? total : NaN;
}

function formatMediaTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

async function resolveQuotedToolMedia(sock, msg, allowedTypes) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const cachedRaw = contextInfo?.stanzaId ? messageCache.get(contextInfo.stanzaId)?.rawMsg : null;
  const cachedInner = cachedRaw?.message ? unwrapMessage(cachedRaw.message) : null;

  const pick = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    for (const type of allowedTypes) {
      const node = obj[`${type}Message`];
      if (node) return { mediaType: type, node };
    }
    return null;
  };

  const picked = pick(quotedUnwrapped) || pick(cachedInner);
  if (!picked) return null;

  assertMediaWithinLimit(picked.node, picked.mediaType);

  let buffer = null;
  buffer = await downloadSemaphore.run(async () => {
    try {
      const stream = await downloadContentFromMessage(picked.node, picked.mediaType);
      return await streamToBuffer(stream);
    } catch {
      const quotedKey = {
        remoteJid: cachedRaw?.key?.remoteJid || contextInfo?.remoteJid || chatJid,
        id: contextInfo?.stanzaId || msg.key.id,
        participant: cachedRaw?.key?.participant || contextInfo?.participant || undefined,
      };
      return await downloadMediaMessage(
        { key: quotedKey, message: { [`${picked.mediaType}Message`]: picked.node } },
        'buffer',
        {},
        { logger, reuploadRequest: sock.updateMediaMessage }
      );
    }
  });

  if (!buffer || buffer.length === 0) {
    throw new Error('Could not download the replied media.');
  }
  return { ...picked, buffer };
}

async function handleRotateCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const dirArg = (rawArgs || 'right').trim().toLowerCase().split(/\s+/)[0];

  const filterMap = {
    left: { filter: 'transpose=2', label: 'left (90° CCW)' },
    ccw: { filter: 'transpose=2', label: 'left (90° CCW)' },
    '270': { filter: 'transpose=2', label: 'left (90° CCW)' },
    right: { filter: 'transpose=1', label: 'right (90° CW)' },
    cw: { filter: 'transpose=1', label: 'right (90° CW)' },
    '90': { filter: 'transpose=1', label: 'right (90° CW)' },
    flip: { filter: 'hflip', label: 'horizontal flip' },
    hflip: { filter: 'hflip', label: 'horizontal flip' },
    mirror: { filter: 'hflip', label: 'horizontal flip' },
    vflip: { filter: 'vflip', label: 'vertical flip' },
    '180': { filter: 'transpose=1,transpose=1', label: '180°' },
  };

  const chosen = filterMap[dirArg];
  if (!chosen) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Usage: reply to an image or video with ${COMMAND_PREFIX}rotate left | right | flip | vflip | 180`,
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const media = await resolveQuotedToolMedia(sock, msg, ['image', 'video']);
    if (!media) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        { text: `Please reply to an image or video with ${COMMAND_PREFIX}rotate [left|right|flip].` },
        { quoted: msg }
      );
      return;
    }

    if (media.buffer.length > MAX_MEDIA_TOOL_BYTES) {
      throw new Error(`Media exceeds ${(MAX_MEDIA_TOOL_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb safety limit.`);
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-rotate-'));
    const isImage = media.mediaType === 'image';
    const inPath = path.join(tempDir, isImage ? 'input.img' : 'input.mp4');
    const outPath = path.join(tempDir, isImage ? 'output.jpg' : 'output.mp4');
    await fs.writeFile(inPath, media.buffer);

    if (isImage) {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', inPath, '-vf', chosen.filter, '-q:v', '2', '-threads', '1', outPath],
        { timeout: 30_000 }
      );
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        { image: outBuf, mimetype: 'image/jpeg', caption: `🔄 Rotated: ${chosen.label}` },
        { quoted: msg }
      );
    } else {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          inPath,
          '-vf',
          chosen.filter,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '28',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'copy',
          '-movflags',
          '+faststart',
          '-threads',
          '1',
          outPath,
        ],
        { timeout: 90_000 }
      );
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        { video: outBuf, mimetype: 'video/mp4', caption: `🔄 Rotated: ${chosen.label}` },
        { quoted: msg }
      );
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[rotate] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Rotate failed: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleTrimCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const parts = (rawArgs || '').trim().split(/\s+/).filter(Boolean);

  let startSec = 0;
  let durationSec = NaN;
  if (parts.length === 1) {
    durationSec = parseMediaTimeSeconds(parts[0]);
  } else if (parts.length >= 2) {
    startSec = parseMediaTimeSeconds(parts[0]);
    const endSec = parseMediaTimeSeconds(parts[1]);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
      durationSec = endSec - startSec;
    }
  }

  if (!Number.isFinite(startSec) || !Number.isFinite(durationSec) || durationSec <= 0) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Usage: reply to a video/audio with:\n• ${COMMAND_PREFIX}trim 0:10 0:25\n• ${COMMAND_PREFIX}cut 5 20\n• ${COMMAND_PREFIX}trim 15 (first 15s)`,
      },
      { quoted: msg }
    );
    return;
  }

  if (durationSec > 300) {
    await sock.sendMessage(
      chatJid,
      { text: 'Maximum trim length is 5 minutes (300s) to protect Koyeb RAM.' },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const media = await resolveQuotedToolMedia(sock, msg, ['video', 'audio']);
    if (!media) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        { text: `Please reply to a video or audio with ${COMMAND_PREFIX}trim <start> <end>.` },
        { quoted: msg }
      );
      return;
    }

    if (media.buffer.length > MAX_MEDIA_TOOL_BYTES) {
      throw new Error(`Media exceeds ${(MAX_MEDIA_TOOL_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb safety limit.`);
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-trim-'));
    const isVideo = media.mediaType === 'video';
    const inPath = path.join(tempDir, isVideo ? 'input.mp4' : 'input.audio');
    const outPath = path.join(tempDir, isVideo ? 'output.mp4' : 'output.mp3');
    await fs.writeFile(inPath, media.buffer);

    const startArg = String(startSec);
    const durArg = String(durationSec);

    if (isVideo) {
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            startArg,
            '-i',
            inPath,
            '-t',
            durArg,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            outPath,
          ],
          { timeout: 45_000 }
        );
      } catch {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            startArg,
            '-i',
            inPath,
            '-t',
            durArg,
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '28',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            '-threads',
            '1',
            outPath,
          ],
          { timeout: 90_000 }
        );
      }
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        {
          video: outBuf,
          mimetype: 'video/mp4',
          caption: `✂️ Trimmed ${formatMediaTime(startSec)} → ${formatMediaTime(startSec + durationSec)}`,
        },
        { quoted: msg }
      );
    } else {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-ss', startArg, '-i', inPath, '-t', durArg, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', outPath],
        { timeout: 45_000 }
      );
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        { audio: outBuf, mimetype: 'audio/mpeg', ptt: false },
        { quoted: msg }
      );
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[trim] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Trim failed: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleReverseCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const media = await resolveQuotedToolMedia(sock, msg, ['video', 'audio']);
    if (!media) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        { text: `Please reply to a short video or audio (<15 MB) with ${COMMAND_PREFIX}reverse.` },
        { quoted: msg }
      );
      return;
    }

    if (media.buffer.length > MAX_REVERSE_BYTES) {
      throw new Error(`Media exceeds ${(MAX_REVERSE_BYTES / 1024 / 1024).toFixed(0)} MB limit for reverse (protects Koyeb RAM).`);
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-rev-'));
    const isVideo = media.mediaType === 'video';
    const inPath = path.join(tempDir, isVideo ? 'input.mp4' : 'input.audio');
    const outPath = path.join(tempDir, isVideo ? 'output.mp4' : 'output.mp3');
    await fs.writeFile(inPath, media.buffer);

    if (isVideo) {
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            inPath,
            '-vf',
            'reverse',
            '-af',
            'areverse',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '28',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            '-threads',
            '1',
            outPath,
          ],
          { timeout: 90_000 }
        );
      } catch {
        // Fallback for silent videos without an audio track
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            inPath,
            '-vf',
            'reverse',
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '28',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
            '-threads',
            '1',
            outPath,
          ],
          { timeout: 90_000 }
        );
      }
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        { video: outBuf, mimetype: 'video/mp4', caption: '⏪ Reversed video' },
        { quoted: msg }
      );
    } else {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', inPath, '-af', 'areverse', '-c:a', 'libmp3lame', '-q:a', '4', outPath],
        { timeout: 45_000 }
      );
      const outBuf = await fs.readFile(outPath);
      await sock.sendMessage(
        chatJid,
        { audio: outBuf, mimetype: 'audio/mpeg', ptt: false },
        { quoted: msg }
      );
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[reverse] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `Reverse failed: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleWhoisCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  let targetJid = '';

  if (contextInfo?.mentionedJid?.length) {
    targetJid = contextInfo.mentionedJid[0];
  } else if (contextInfo?.participant) {
    targetJid = contextInfo.participant;
  } else if (rawArgs && rawArgs.trim()) {
    const digits = rawArgs.replace(/\D/g, '');
    if (digits.length >= 7) {
      targetJid = `${digits}@s.whatsapp.net`;
    }
  } else if (chatJid && !chatJid.endsWith('@g.us')) {
    targetJid = chatJid;
  } else {
    targetJid = resolveSenderJid(msg);
  }

  targetJid = normalizeWhatsAppJid(targetJid);
  if (!targetJid) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}whois @user | reply | <number>` },
      { quoted: msg }
    );
    return;
  }

  const phone = resolveSenderNumber(targetJid, contextInfo?.stanzaId ? messageCache.get(contextInfo.stanzaId)?.rawMsg?.key : null);
  let aboutText = 'Unavailable / Private';
  let setAtText = '';
  let ppUrl = null;
  let onWa = null;

  try {
    const statusRes = await sock.fetchStatus(targetJid);
    const statusObj = Array.isArray(statusRes) ? statusRes[0] : statusRes;
    const rawStatus = statusObj?.status?.status || statusObj?.status;
    if (typeof rawStatus === 'string' && rawStatus.trim()) {
      aboutText = rawStatus.trim();
    }
    const rawSetAt = statusObj?.status?.setAt || statusObj?.setAt;
    if (rawSetAt) {
      const dateObj = rawSetAt instanceof Date ? rawSetAt : new Date(rawSetAt);
      if (!Number.isNaN(dateObj.getTime())) {
        setAtText = formatColomboTimestamp(dateObj);
      }
    }
  } catch {
    // Privacy settings may block bio lookup
  }

  try {
    ppUrl = await sock.profilePictureUrl(targetJid, 'image');
  } catch {
    try {
      ppUrl = await sock.profilePictureUrl(targetJid, 'preview');
    } catch {
      ppUrl = null;
    }
  }

  if (targetJid.endsWith('@s.whatsapp.net')) {
    try {
      const check = await sock.onWhatsApp(targetJid);
      if (Array.isArray(check) && check[0]) onWa = check[0].exists;
    } catch {
      onWa = null;
    }
  }

  const lines = [
    '*👤 WhatsApp Profile Info*',
    `• *Number:* ${phone}`,
    `• *JID:* ${targetJid}`,
  ];
  if (onWa !== null) lines.push(`• *Registered:* ${onWa ? 'Yes ✅' : 'No ❌'}`);
  lines.push(`• *About:* ${aboutText}`);
  if (setAtText) lines.push(`• *About Updated:* ${setAtText}`);
  const caption = lines.join('\n');

  if (ppUrl) {
    try {
      const res = await axios.get(ppUrl, {
        responseType: 'arraybuffer',
        timeout: 15_000,
        maxContentLength: MAX_IMAGE_BYTES,
      });
      await sock.sendMessage(
        chatJid,
        { image: Buffer.from(res.data), mimetype: 'image/jpeg', caption },
        { quoted: msg }
      );
      return;
    } catch {
      // Fall back to text-only card
    }
  }

  await sock.sendMessage(chatJid, { text: caption }, { quoted: msg });
}

async function handleGjidCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;

  // Non-owners only see the current group's JID so private group lists aren't leaked
  if (!isOwnerMessage(sock, msg)) {
    if (!chatJid.endsWith('@g.us')) {
      await sock.sendMessage(
        chatJid,
        { text: 'Only the bot owner can list all group JIDs.' },
        { quoted: msg }
      );
      return;
    }
    await sock.sendMessage(chatJid, { text: `📌 *Group JID:*\n${chatJid}` }, { quoted: msg });
    return;
  }

  try {
    const groupsObj = await sock.groupFetchAllParticipating();
    const groups = Object.values(groupsObj || {}).sort((a, b) =>
      String(a.subject || '').localeCompare(String(b.subject || ''))
    );
    if (groups.length === 0) {
      await sock.sendMessage(chatJid, { text: 'Not participating in any groups yet.' }, { quoted: msg });
      return;
    }

    const lines = [`*👥 Joined Groups (${groups.length})*`, ''];
    groups.forEach((g, idx) => {
      const count = Array.isArray(g.participants) ? g.participants.length : 0;
      lines.push(`${idx + 1}. *${g.subject || 'Unnamed Group'}* (${count} members)`);
      lines.push(`   \`${g.id}\``);
    });

    const fullText = lines.join('\n');
    if (fullText.length <= 3800) {
      await sock.sendMessage(chatJid, { text: fullText }, { quoted: msg });
    } else {
      let chunk = '';
      for (const line of lines) {
        if ((chunk + '\n' + line).length > 3500) {
          await sock.sendMessage(chatJid, { text: chunk }, { quoted: msg });
          chunk = line;
        } else {
          chunk = chunk ? `${chunk}\n${line}` : line;
        }
      }
      if (chunk) await sock.sendMessage(chatJid, { text: chunk }, { quoted: msg });
    }
  } catch (err) {
    console.error('[gjid] Failed:', err?.message || err);
    await sock.sendMessage(
      chatJid,
      { text: `Could not fetch groups: ${err?.message || 'Error'}` },
      { quoted: msg }
    );
  }
}

function isAllowedMediaFireHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'mediafire.com' ||
    host.endsWith('.mediafire.com') ||
    host === 'mediafire.bz' ||
    host.endsWith('.mediafire.bz')
  );
}

function extractMediaFireDirectUrl(html) {
  if (!html || typeof html !== 'string') return null;

  // 1. Direct href on id="downloadButton"
  const btnMatch = html.match(/id=["']downloadButton["'][^>]*href=["'](https?:\/\/[^"']+)["']/i);
  if (btnMatch?.[1]) return btnMatch[1];

  const revBtnMatch = html.match(/href=["'](https?:\/\/[^"']+)["'][^>]*id=["']downloadButton["']/i);
  if (revBtnMatch?.[1]) return revBtnMatch[1];

  // 2. Scrambled base64 attribute sometimes used by MediaFire
  const scrambledMatch = html.match(/data-scrambled-url=["']([A-Za-z0-9+/=]+)["']/i);
  if (scrambledMatch?.[1]) {
    try {
      const decoded = Buffer.from(scrambledMatch[1], 'base64').toString('utf8').trim();
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      // Ignore malformed base64
    }
  }

  // 3. Fallback direct download subdomain match
  const directMatch = html.match(/https?:\/\/download\d*\.mediafire\.com\/[^\s"'<>]+/i);
  return directMatch?.[0] || null;
}

async function handleMediaFireCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const inputUrl = (rawArgs || '').trim().split(/\s+/)[0];

  if (!inputUrl) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}mediafire <MediaFire URL>` },
      { quoted: msg }
    );
    return;
  }

  let parsedInput;
  try {
    parsedInput = new URL(inputUrl);
  } catch {
    await sock.sendMessage(chatJid, { text: 'Invalid URL provided.' }, { quoted: msg });
    return;
  }

  if (
    !['http:', 'https:'].includes(parsedInput.protocol) ||
    !isAllowedMediaFireHost(parsedInput.hostname)
  ) {
    await sock.sendMessage(
      chatJid,
      { text: 'Please provide a valid mediafire.com URL.' },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const pageRes = await axios.get(parsedInput.href, {
      timeout: 20_000,
      maxRedirects: 5,
      headers: { 'User-Agent': DESKTOP_USER_AGENT },
    });

    const directUrlRaw = extractMediaFireDirectUrl(
      typeof pageRes.data === 'string' ? pageRes.data : ''
    );
    if (!directUrlRaw) {
      throw new Error('Could not find a direct download link on that MediaFire page.');
    }

    const parsedDirect = new URL(directUrlRaw);
    if (
      !['http:', 'https:'].includes(parsedDirect.protocol) ||
      !isAllowedMediaFireHost(parsedDirect.hostname)
    ) {
      throw new Error('Extracted MediaFire link failed host safety validation.');
    }

    const streamRes = await axios.get(parsedDirect.href, {
      responseType: 'stream',
      timeout: 90_000,
      maxRedirects: 5,
      headers: {
        'User-Agent': DESKTOP_USER_AGENT,
        Referer: parsedInput.href,
      },
    });

    const contentLength = Number(streamRes.headers?.['content-length'] || 0);
    if (contentLength > MAX_MEDIAFIRE_BYTES) {
      streamRes.data.destroy();
      throw new Error(`File exceeds ${(MAX_MEDIAFIRE_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb safety cap.`);
    }

    let fileName = decodeURIComponent(path.basename(parsedDirect.pathname) || 'mediafire-file');
    const disp = String(streamRes.headers?.['content-disposition'] || '');
    const dispMatch =
      disp.match(/filename\*=UTF-8''([^;]+)/i) || disp.match(/filename=["']?([^"';]+)["']?/i);
    if (dispMatch?.[1]) {
      try {
        fileName = decodeURIComponent(dispMatch[1].trim());
      } catch {
        fileName = dispMatch[1].trim();
      }
    }
    fileName = fileName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'mediafire-file';

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-mf-'));
    const outPath = path.join(tempDir, fileName);

    let totalBytes = 0;
    streamRes.data.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_MEDIAFIRE_BYTES) {
        streamRes.data.destroy(
          new Error(`File exceeds ${(MAX_MEDIAFIRE_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb safety cap.`)
        );
      }
    });

    await pipeline(streamRes.data, createWriteStream(outPath));
    const stat = await fs.stat(outPath);
    if (stat.size === 0) throw new Error('Downloaded MediaFire file is empty.');

    const mimetype =
      streamRes.headers?.['content-type']?.split(';')[0]?.trim() || 'application/octet-stream';
    const sizeMb = (stat.size / 1024 / 1024).toFixed(2);
    await sock.sendMessage(
      chatJid,
      {
        document: { url: outPath },
        mimetype,
        fileName,
        caption: `📦 *${fileName}*\nSize: ${sizeMb} MB`,
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[mediafire] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `MediaFire download failed: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 11. Group Plugins (.tagall / .hidetag, .antilink on/off)
// ---------------------------------------------------------------------------
async function handleTagCommand(sock, msg, rawArgs, isHidden) {
  const chatJid = msg.key.remoteJid;
  if (!chatJid.endsWith('@g.us')) {
    await sock.sendMessage(chatJid, { text: 'This command only works in group chats.' }, { quoted: msg });
    return;
  }

  let metadata;
  try {
    metadata = await sock.groupMetadata(chatJid);
  } catch (err) {
    await sock.sendMessage(chatJid, { text: 'Could not load group participants.' }, { quoted: msg });
    return;
  }

  if (!(await isGroupAdminOrOwner(sock, msg, metadata))) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only group admins or the bot owner can use this command.' },
      { quoted: msg }
    );
    return;
  }

  const mentions = metadata.participants.map((p) => p.id);
  const messageText = (rawArgs || '').trim();

  if (isHidden) {
    await sock.sendMessage(
      chatJid,
      { text: messageText || '📢 Attention everyone!', mentions },
      { quoted: msg }
    );
  } else {
    const lines = [messageText || '📢 *Tagging Everyone*'];
    lines.push('');
    for (const jid of mentions) {
      lines.push(`@${jid.split('@')[0].split(':')[0]}`);
    }
    await sock.sendMessage(chatJid, { text: lines.join('\n'), mentions }, { quoted: msg });
  }
}

async function handleAntiLinkCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  if (!chatJid.endsWith('@g.us')) {
    await sock.sendMessage(chatJid, { text: 'This command only works in group chats.' }, { quoted: msg });
    return;
  }

  if (!(await isGroupAdminOrOwner(sock, msg))) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only group admins or the bot owner can toggle anti-link.' },
      { quoted: msg }
    );
    return;
  }

  const mode = (rawArgs || '').trim().toLowerCase();
  if (mode === 'on') {
    antiLinkGroups.add(chatJid);
    await saveAntiLinkGroups();
    await sock.sendMessage(
      chatJid,
      { text: '🛡️ *Anti-Link Enabled!* Messages containing http:// or https:// links from non-admins will be deleted.' },
      { quoted: msg }
    );
  } else if (mode === 'off') {
    antiLinkGroups.delete(chatJid);
    await saveAntiLinkGroups();
    await sock.sendMessage(
      chatJid,
      { text: 'Anti-Link has been *disabled* for this group.' },
      { quoted: msg }
    );
  } else {
    const status = antiLinkGroups.has(chatJid) ? 'ON' : 'OFF';
    await sock.sendMessage(
      chatJid,
      { text: `Anti-Link is currently *${status}*.\nUsage: ${COMMAND_PREFIX}antilink on | off` },
      { quoted: msg }
    );
  }
}

async function enforceAntiLink(sock, msg, text) {
  const remoteJid = msg.key?.remoteJid;
  if (!remoteJid || !remoteJid.endsWith('@g.us') || !antiLinkGroups.has(remoteJid)) return false;
  if (msg.key.fromMe || !/https?:\/\/\S+/i.test(text || '')) return false;
  if (await isGroupAdminOrOwner(sock, msg)) return false;

  try {
    await sock.sendMessage(remoteJid, { delete: msg.key });
    const senderJid = resolveSenderJid(msg);
    const num = senderJid ? senderJid.split('@')[0].split(':')[0] : '';
    await sock.sendMessage(remoteJid, {
      text: num
        ? `⚠️ Links are not allowed in this group, @${num}.`
        : '⚠️ Links are not allowed in this group.',
      mentions: senderJid ? [senderJid] : [],
    });
    return true;
  } catch (err) {
    console.warn('[antilink] Could not delete link message (bot may not be admin):', err?.message || err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 12. Ping & Stylish Text-Only Custom Menu (.ping, .menu / .sm)
// ---------------------------------------------------------------------------
async function handlePingCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const start = Date.now();
  const sent = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg });
  const latency = Date.now() - start;
  const reply = `Pong! ⚡ ${latency}ms\nUptime: ${formatUptime(process.uptime())}`;
  try {
    await sock.sendMessage(chatJid, { text: reply, edit: sent.key });
  } catch {
    await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
  }
}

// ---------------------------------------------------------------------------
// 11. New Plugins (.gdrive/.gdirect, .cc/.circle, .readmore, .dla)
// ---------------------------------------------------------------------------
function parseContentDispositionFilename(headerValue, fallbackName) {
  if (!headerValue || typeof headerValue !== 'string') return fallbackName;
  const utf8Match = headerValue.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      // Fall through to plain filename match
    }
  }
  const plainMatch = headerValue.match(/filename\s*=\s*["']?([^"';]+)["']?/i);
  if (plainMatch?.[1]) return plainMatch[1].trim();
  return fallbackName;
}

async function handleGDriveCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedText = extractText(unwrapMessage(contextInfo?.quotedMessage));
  const sourceText = `${rawArgs || ''} ${quotedText || ''}`.trim();

  const idMatch = sourceText.match(/[-\w]{25,}/);
  if (!idMatch) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}gdrive <Google Drive link or reply to a link>` },
      { quoted: msg }
    );
    return;
  }

  const fileId = idMatch[0];
  const dlUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  let tempDir = null;
  try {
    let fileName = `gdrive-${fileId.slice(0, 8)}`;
    let contentType = 'application/octet-stream';
    let expectedSize = 0;

    try {
      const headRes = await axios.head(dlUrl, {
        maxRedirects: 5,
        timeout: 20_000,
        validateStatus: (s) => s >= 200 && s < 400,
        headers: { 'User-Agent': DESKTOP_USER_AGENT },
      });
      expectedSize = Number(headRes.headers['content-length'] || 0);
      contentType = String(headRes.headers['content-type'] || contentType).split(';')[0].trim();
      fileName = parseContentDispositionFilename(headRes.headers['content-disposition'], fileName);
    } catch {
      // Proceed to GET stream; some Drive files reject HEAD
    }

    if (expectedSize > MAX_GDRIVE_BYTES) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `File is too large (${(expectedSize / 1024 / 1024).toFixed(1)} MB). Safety limit is 150 MB to protect Koyeb RAM.`,
        },
        { quoted: msg }
      );
      return;
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-gdrive-'));
    const outPath = path.join(tempDir, 'download.bin');

    const getRes = await axios.get(dlUrl, {
      responseType: 'stream',
      maxRedirects: 5,
      timeout: 180_000,
      headers: { 'User-Agent': DESKTOP_USER_AGENT },
    });

    const getSize = Number(getRes.headers['content-length'] || 0);
    if (getSize > MAX_GDRIVE_BYTES) {
      getRes.data.destroy();
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `File is too large (${(getSize / 1024 / 1024).toFixed(1)} MB). Safety limit is 150 MB to protect Koyeb RAM.`,
        },
        { quoted: msg }
      );
      return;
    }

    contentType = String(getRes.headers['content-type'] || contentType).split(';')[0].trim();
    if (contentType.toLowerCase().includes('text/html')) {
      getRes.data.destroy();
      throw new Error('Google Drive returned an HTML page (file may be private or require permission).');
    }
    fileName = parseContentDispositionFilename(getRes.headers['content-disposition'], fileName);

    let downloadedBytes = 0;
    getRes.data.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      if (downloadedBytes > MAX_GDRIVE_BYTES) {
        getRes.data.destroy(new Error('File exceeded the 150 MB safety limit.'));
      }
    });

    await pipeline(getRes.data, createWriteStream(outPath));
    if (downloadedBytes === 0) throw new Error('Downloaded file is empty.');

    const safeFileName = fileName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || `gdrive-${fileId.slice(0, 8)}`;
    await sock.sendMessage(
      chatJid,
      {
        document: { url: outPath },
        fileName: safeFileName,
        mimetype: contentType || 'application/octet-stream',
        caption: `*${safeFileName}* (${(downloadedBytes / 1024 / 1024).toFixed(2)} MB)\nDownloaded via Bunny Bot`,
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[gdrive] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not download Google Drive file: ${err?.message || 'Unknown error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleCircleStickerCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const isImage = Boolean(quotedUnwrapped?.imageMessage);
  const isVideo = Boolean(quotedUnwrapped?.videoMessage);

  if (!isImage && !isVideo) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to an image or short video (<10s) with ${COMMAND_PREFIX}cc (or ${COMMAND_PREFIX}circle).` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const mediaBuffer = await downloadQuotedMedia(sock, msg, contextInfo, quotedUnwrapped);
    if (!mediaBuffer?.length) throw new Error('Could not download replied media.');

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-circle-'));
    const inPath = path.join(tempDir, isImage ? 'input.img' : 'input.mp4');
    const outPath = path.join(tempDir, 'circle.webp');
    await fs.writeFile(inPath, mediaBuffer);

    const circleVf =
      "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-W/2,Y-H/2),min(W,H)/2-1),255,0)'";
    const args = isImage
      ? ['-y', '-i', inPath, '-vf', circleVf, '-vcodec', 'libwebp', '-lossless', '0', '-q:v', '75', '-an', outPath]
      : [
          '-y',
          '-i',
          inPath,
          '-t',
          '10',
          '-vf',
          `fps=15,${circleVf}`,
          '-vcodec',
          'libwebp',
          '-loop',
          '0',
          '-preset',
          'default',
          '-an',
          '-vsync',
          '0',
          '-q:v',
          '60',
          outPath,
        ];

    await execFileAsync('ffmpeg', args, { timeout: 60_000 });
    const rawWebp = await fs.readFile(outPath);
    const stickerBuffer = await applyStickerExif(rawWebp, 'Bunny Bot', 'Bunny WA Bot');

    await sock.sendMessage(chatJid, { sticker: stickerBuffer }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[circle-sticker] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not create circular sticker: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 10c. Audio Sticker (.asticker — adapted safely for Koyeb 512 MB + Baileys v7)
// Modes: video -> animated WebP + opus audio | audio/PTT -> save | sticker -> attach saved audio
// ---------------------------------------------------------------------------
function pruneAStickerAudioCache() {
  const cutoff = Date.now() - ASTICKER_AUDIO_TTL_MS;
  for (const [key, entry] of astickerAudioCache.entries()) {
    if (!entry || entry.timestamp < cutoff) {
      astickerAudioCache.delete(key);
    }
  }
  while (astickerAudioCache.size > MAX_ASTICKER_AUDIO_CACHE) {
    astickerAudioCache.delete(astickerAudioCache.keys().next().value);
  }
}

function getAStickerScopeKeys(sock, msg) {
  const chatJid = normalizeWhatsAppJid(msg.key?.remoteJid || '') || (msg.key?.remoteJid || '');
  const senderJid = normalizeWhatsAppJid(resolveSenderJid(msg)) || 'unknown';
  const keys = [`${senderJid}::${chatJid}`, `${senderJid}::*`];
  if (isOwnerMessage(sock, msg)) {
    const ownerJid = getNormalizedSelfJid(sock);
    if (ownerJid && ownerJid !== senderJid) {
      keys.push(`${ownerJid}::${chatJid}`, `${ownerJid}::*`);
    }
    keys.push('owner::*');
  }
  return [...new Set(keys)];
}

function saveAStickerAudio(sock, msg, buffer, durationSec) {
  pruneAStickerAudioCache();
  const entry = {
    buffer,
    durationSec: Math.max(1, Math.min(MAX_ASTICKER_DURATION_SEC, Math.round(durationSec || 1))),
    mimetype: 'audio/ogg; codecs=opus',
    timestamp: Date.now(),
  };
  const keys = getAStickerScopeKeys(sock, msg);
  for (const key of keys) {
    if (astickerAudioCache.has(key)) astickerAudioCache.delete(key);
    astickerAudioCache.set(key, entry);
  }
  pruneAStickerAudioCache();
}

function getSavedAStickerAudio(sock, msg) {
  pruneAStickerAudioCache();
  const keys = getAStickerScopeKeys(sock, msg);
  for (const key of keys) {
    const entry = astickerAudioCache.get(key);
    if (entry?.buffer?.length) return entry;
  }
  return null;
}

async function probeHasAudioStream(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_type',
        '-of',
        'csv=p=0',
        filePath,
      ],
      { timeout: 15_000 }
    );
    return stdout.trim().toLowerCase().includes('audio');
  } catch {
    return false;
  }
}

async function probeMediaDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'csv=p=0',
        filePath,
      ],
      { timeout: 15_000 }
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

async function convertToOpusOgg(inPath, outPath, maxSeconds = MAX_ASTICKER_DURATION_SEC) {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      inPath,
      '-t',
      String(maxSeconds),
      '-vn',
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-application',
      'audio',
      '-threads',
      '1',
      outPath,
    ],
    { timeout: 45_000 }
  );
}

async function sendAudioStickerSafe(sock, chatJid, stickerBuffer, audioBuffer, durationSec, quotedMsg) {
  const userJid = getNormalizedSelfJid(sock) || undefined;
  const safeDuration = Math.max(1, Math.min(MAX_ASTICKER_DURATION_SEC, Math.round(durationSec || 1)));

  // Primary: safe sock.relayMessage wrapper using prepareWAMessageMedia + generateWAMessageFromContent
  // (replaces legacy message.client.queue.push; falls back cleanly if client/schema rejects it)
  try {
    if (typeof sock.relayMessage !== 'function' || typeof sock.waUploadToServer !== 'function') {
      throw new Error('relayMessage/waUploadToServer unavailable');
    }

    const [stickerMedia, audioMedia] = await Promise.all([
      prepareWAMessageMedia(
        { sticker: stickerBuffer },
        { upload: sock.waUploadToServer }
      ),
      prepareWAMessageMedia(
        { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
        { upload: sock.waUploadToServer }
      ),
    ]);

    if (!stickerMedia?.stickerMessage || !audioMedia?.audioMessage) {
      throw new Error('Failed to prepare sticker/audio media payloads');
    }

    const quotedContextInfo = quotedMsg?.key?.id
      ? {
          stanzaId: quotedMsg.key.id,
          participant: quotedMsg.key.participant || quotedMsg.key.remoteJid,
          quotedMessage: quotedMsg.message,
        }
      : undefined;

    const stickerWaMsg = generateWAMessageFromContent(
      chatJid,
      {
        stickerMessage: {
          ...stickerMedia.stickerMessage,
          isAnimated: true,
          stickerSentTs: Date.now(),
          ...(quotedContextInfo ? { contextInfo: quotedContextInfo } : {}),
        },
      },
      { userJid }
    );
    await sock.relayMessage(chatJid, stickerWaMsg.message, { messageId: stickerWaMsg.key.id });

    const audioWaMsg = generateWAMessageFromContent(
      chatJid,
      {
        audioMessage: {
          ...audioMedia.audioMessage,
          ptt: true,
          mimetype: 'audio/ogg; codecs=opus',
          seconds: safeDuration,
          contextInfo: {
            stanzaId: stickerWaMsg.key.id,
            participant: userJid || stickerWaMsg.key.remoteJid,
            quotedMessage: stickerWaMsg.message,
          },
        },
      },
      { userJid }
    );
    await sock.relayMessage(chatJid, audioWaMsg.message, { messageId: audioWaMsg.key.id });
    return;
  } catch (relayErr) {
    console.warn(
      '[asticker] relayMessage wrapper failed, falling back to normal sticker + audio note:',
      relayErr?.message || relayErr
    );
  }

  // Fallback: standard animated sticker + quoted PTT audio note via sock.sendMessage
  const sentSticker = await sock.sendMessage(
    chatJid,
    { sticker: stickerBuffer },
    quotedMsg ? { quoted: quotedMsg } : undefined
  );
  await sock.sendMessage(
    chatJid,
    {
      audio: audioBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      seconds: safeDuration,
    },
    sentSticker ? { quoted: sentSticker } : undefined
  );
}

async function handleAudioStickerCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const subArg = (rawArgs || '').trim().toLowerCase();

  if (subArg === 'clear' || subArg === 'reset') {
    const keys = getAStickerScopeKeys(sock, msg);
    for (const key of keys) astickerAudioCache.delete(key);
    await sock.sendMessage(
      chatJid,
      { text: '🧹 Cleared your saved `.asticker` audio clip.' },
      { quoted: msg }
    );
    return;
  }

  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  const cachedRaw = contextInfo?.stanzaId ? messageCache.get(contextInfo.stanzaId)?.rawMsg : null;
  const cachedInner = cachedRaw?.message ? unwrapMessage(cachedRaw.message) : null;
  const targetObj = quotedUnwrapped || cachedInner;

  const isVideo = Boolean(targetObj?.videoMessage || cachedInner?.videoMessage);
  const isAudio = Boolean(targetObj?.audioMessage || cachedInner?.audioMessage);
  const isSticker = Boolean(targetObj?.stickerMessage || cachedInner?.stickerMessage);

  if (!isVideo && !isAudio && !isSticker) {
    await sock.sendMessage(
      chatJid,
      {
        text: [
          `*${COMMAND_PREFIX}asticker Usage:*`,
          `1. Reply to a *video* (≤15s with audio) → animated sticker + audio`,
          `2. Reply to an *audio / voice note* → save sound to cache`,
          `3. Reply to a *sticker* → send sticker with your saved sound`,
          `• ${COMMAND_PREFIX}asticker clear → remove saved sound`,
        ].join('\n'),
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-asticker-'));

    // Mode 1: Video -> animated WebP sticker + 48k mono libopus audio (max 15s)
    if (isVideo) {
      const media = await resolveQuotedToolMedia(sock, msg, ['video']);
      if (!media) throw new Error('Could not download replied video.');
      if (media.buffer.length > MAX_ASTICKER_VIDEO_BYTES) {
        throw new Error(`Video exceeds ${(MAX_ASTICKER_VIDEO_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb limit.`);
      }

      const inPath = path.join(tempDir, 'input.mp4');
      const webpOutPath = path.join(tempDir, 'output.webp');
      const audioOutPath = path.join(tempDir, 'output.ogg');
      await fs.writeFile(inPath, media.buffer);

      const hasAudio = await probeHasAudioStream(inPath);
      if (!hasAudio) {
        throw new Error('This video has no audio track. Reply to a video with sound, or save an audio first.');
      }

      const rawDur = await probeMediaDurationSec(inPath);
      const durationSec = Math.min(
        MAX_ASTICKER_DURATION_SEC,
        rawDur > 0 ? rawDur : Number(media.node?.seconds) || MAX_ASTICKER_DURATION_SEC
      );

      const vf =
        'fps=12,scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000';
      await Promise.all([
        execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            inPath,
            '-t',
            String(MAX_ASTICKER_DURATION_SEC),
            '-vf',
            vf,
            '-vcodec',
            'libwebp',
            '-loop',
            '0',
            '-preset',
            'default',
            '-an',
            '-vsync',
            '0',
            '-q:v',
            '50',
            '-threads',
            '1',
            webpOutPath,
          ],
          { timeout: 60_000 }
        ),
        convertToOpusOgg(inPath, audioOutPath, MAX_ASTICKER_DURATION_SEC),
      ]);

      const [rawWebp, audioBuf] = await Promise.all([
        fs.readFile(webpOutPath),
        fs.readFile(audioOutPath),
      ]);
      const stickerBuf = await applyStickerExif(rawWebp, 'Bunny Bot', 'Bunny WA Bot');
      await sendAudioStickerSafe(sock, chatJid, stickerBuf, audioBuf, durationSec, msg);
      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
      return;
    }

    // Mode 2: Audio / PTT -> convert to libopus 48k mono ogg & save to bounded owner/chat-scoped cache
    if (isAudio) {
      const media = await resolveQuotedToolMedia(sock, msg, ['audio']);
      if (!media) throw new Error('Could not download replied audio.');
      if (media.buffer.length > MAX_ASTICKER_VIDEO_BYTES) {
        throw new Error(`Audio exceeds ${(MAX_ASTICKER_VIDEO_BYTES / 1024 / 1024).toFixed(0)} MB Koyeb limit.`);
      }

      const inPath = path.join(tempDir, 'input.audio');
      const audioOutPath = path.join(tempDir, 'saved.ogg');
      await fs.writeFile(inPath, media.buffer);

      await convertToOpusOgg(inPath, audioOutPath, MAX_ASTICKER_DURATION_SEC);
      const audioBuf = await fs.readFile(audioOutPath);
      if (!audioBuf.length) throw new Error('Converted audio clip is empty.');
      if (audioBuf.length > MAX_ASTICKER_AUDIO_BYTES) {
        throw new Error(`Converted audio exceeds ${(MAX_ASTICKER_AUDIO_BYTES / 1024 / 1024).toFixed(0)} MB limit.`);
      }

      const probedDur = await probeMediaDurationSec(audioOutPath);
      const durationSec = Math.max(
        1,
        Math.min(MAX_ASTICKER_DURATION_SEC, Math.round(probedDur || Number(media.node?.seconds) || 1))
      );

      saveAStickerAudio(sock, msg, audioBuf, durationSec);
      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `🔊 Saved audio clip (${durationSec}s, Opus 48k mono) for 30 min.\nReply to any sticker with *${COMMAND_PREFIX}asticker* to attach it.`,
        },
        { quoted: msg }
      );
      return;
    }

    // Mode 3: Sticker -> attach saved owner/chat-scoped audio
    const saved = getSavedAStickerAudio(sock, msg);
    if (!saved) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `No saved audio found for you/this chat. First reply to an audio or voice note with *${COMMAND_PREFIX}asticker*, then reply to a sticker.`,
        },
        { quoted: msg }
      );
      return;
    }

    const media = await resolveQuotedToolMedia(sock, msg, ['sticker']);
    if (!media) throw new Error('Could not download replied sticker.');

    await sendAudioStickerSafe(sock, chatJid, media.buffer, saved.buffer, saved.durationSec, msg);
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[asticker] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Audio sticker failed: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleReadmoreCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const input = (rawArgs || '').trim();
  const readMoreChar = String.fromCharCode(8206).repeat(4001);

  if (!input) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}readmore <top text> | <hidden text>` },
      { quoted: msg }
    );
    return;
  }

  let output = '';
  if (input.includes('|')) {
    const [top, ...rest] = input.split('|');
    output = `${top.trim()}${readMoreChar}${rest.join('|').trim()}`;
  } else if (/\breadmore\b/i.test(input)) {
    output = input.replace(/\breadmore\b/gi, readMoreChar);
  } else {
    output = `${input}${readMoreChar}`;
  }

  await sock.sendMessage(chatJid, { text: output }, { quoted: msg });
}

async function handleUniversalDownloadCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const trimmed = (rawArgs || '').trim();
  let audioOnly = false;
  let targetUrl = trimmed;

  if (/^mp3\s+/i.test(trimmed)) {
    audioOnly = true;
    targetUrl = trimmed.replace(/^mp3\s+/i, '').trim();
  }

  if (!targetUrl || !isHttpUrl(targetUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}dla <url> or ${COMMAND_PREFIX}dla mp3 <url>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-dla-'));
    const outTemplate = path.join(tempDir, 'media.%(ext)s');
    const args = audioOnly
      ? [
          '--force-ipv4',
          '--no-playlist',
          '--js-runtimes',
          'node',
          '--user-agent',
          DESKTOP_USER_AGENT,
          '-x',
          '--audio-format',
          'mp3',
          '--max-filesize',
          '80M',
          '-o',
          outTemplate,
          targetUrl,
        ]
      : [
          '--force-ipv4',
          '--no-playlist',
          '--js-runtimes',
          'node',
          '--user-agent',
          DESKTOP_USER_AGENT,
          '-f',
          'best[ext=mp4]/best',
          '--max-filesize',
          '80M',
          '-o',
          outTemplate,
          targetUrl,
        ];

    await execFileAsync('yt-dlp', args, { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });

    const files = await fs.readdir(tempDir);
    const targetFile = files.find((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
    if (!targetFile) throw new Error('yt-dlp did not produce a file (check link or 80 MB limit).');

    const fullPath = path.join(tempDir, targetFile);
    const stat = await fs.stat(fullPath);
    if (stat.size === 0 || stat.size > MAX_DLA_BYTES) {
      throw new Error(`Downloaded file size (${(stat.size / 1024 / 1024).toFixed(1)} MB) is invalid or exceeds 80 MB.`);
    }

    const ext = path.extname(targetFile).toLowerCase();
    if (audioOnly || /\.(mp3|m4a|opus|ogg|wav)$/.test(ext)) {
      await sock.sendMessage(
        chatJid,
        {
          audio: { url: fullPath },
          mimetype: ext === '.mp3' ? 'audio/mpeg' : 'audio/mp4',
          fileName: targetFile,
        },
        { quoted: msg }
      );
    } else if (/\.(mp4|mkv|webm|mov)$/.test(ext)) {
      await sock.sendMessage(
        chatJid,
        {
          video: { url: fullPath },
          mimetype: 'video/mp4',
          caption: 'Downloaded via Bunny Bot',
        },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(
        chatJid,
        {
          document: { url: fullPath },
          fileName: targetFile,
          mimetype: 'application/octet-stream',
        },
        { quoted: msg }
      );
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[dla] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not download from that link: ${err?.message || 'Unsupported or > 80 MB'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 12. V4 Features (.alive, .apk, .yts, .img, .tts, .trt) & Group Admin (.kick/.promote/.demote)
// ---------------------------------------------------------------------------
async function handleAliveCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const slTime = formatColomboTimestamp(new Date());

  const card = [
    '╭━━〔 🤖 *BUNNY WA BOT — ALIVE* 〕━━╮',
    '┃',
    '┃ 🟢 *Status:* Online & Running',
    `┃ 🕒 *SL Time:* ${slTime}`,
    `┃ ⏱️ *Uptime:* ${formatUptime(process.uptime())}`,
    `┃ 🧠 *RAM:* ${usedMb} MB / 512 MB`,
    '┃ ☁️ *Platform:* Koyeb',
    '┃',
    `╰━━〔 Type ${COMMAND_PREFIX}menu for commands 〕━━╯`,
  ].join('\n');

  await sock.sendMessage(chatJid, { text: card }, { quoted: msg });
}

async function handleApkCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const query = (rawArgs || '').trim();
  if (!query) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}apk <app name>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const searchUrl = `https://ws75.aptoide.com/api/7/apps/search?query=${encodeURIComponent(query)}&limit=1`;
    const res = await fetch(searchUrl, {
      headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`Aptoide API HTTP ${res.status}`);
    const json = await res.json();
    const app = json?.datalist?.list?.[0];
    if (!app) throw new Error('No matching APK found on Aptoide.');

    const apkUrl = app?.file?.path || app?.file?.path_alt;
    if (!isHttpUrl(apkUrl)) throw new Error('No downloadable APK URL available.');

    const reportedSize = Number(app?.file?.filesize || app?.size || 0);
    if (reportedSize > MAX_APK_BYTES) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `*${app.name}* is ${(reportedSize / 1024 / 1024).toFixed(1)} MB, exceeding the 100 MB safety cap.`,
        },
        { quoted: msg }
      );
      return;
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-apk-'));
    const outPath = path.join(tempDir, 'app.apk');
    const dlRes = await axios.get(apkUrl, {
      responseType: 'stream',
      maxRedirects: 5,
      timeout: 180_000,
      headers: { 'User-Agent': DESKTOP_USER_AGENT },
    });

    const contentLength = Number(dlRes.headers['content-length'] || 0);
    if (contentLength > MAX_APK_BYTES) {
      dlRes.data.destroy();
      throw new Error(`APK exceeds 100 MB limit (${(contentLength / 1024 / 1024).toFixed(1)} MB).`);
    }

    let downloaded = 0;
    dlRes.data.on('data', (chunk) => {
      downloaded += chunk.length;
      if (downloaded > MAX_APK_BYTES) {
        dlRes.data.destroy(new Error('APK exceeded 100 MB safety limit.'));
      }
    });

    await pipeline(dlRes.data, createWriteStream(outPath));
    if (downloaded === 0) throw new Error('Downloaded APK is empty.');

    const safeName = `${String(app.name || query).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.apk`;
    const version = app?.file?.vername || 'latest';
    const caption = [
      `📦 *${app.name || query}*`,
      `🔖 Version: ${version}`,
      `📏 Size: ${(downloaded / 1024 / 1024).toFixed(2)} MB`,
      'Downloaded via Bunny Bot',
    ].join('\n');

    await sock.sendMessage(
      chatJid,
      {
        document: { url: outPath },
        fileName: safeName,
        mimetype: 'application/vnd.android.package-archive',
        caption,
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[apk] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Could not download APK: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleYtsCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const query = (rawArgs || '').trim();
  if (!query) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}yts <search query>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    let items = [];
    try {
      const res = await fetch(
        `https://api.eliteprotech.site/search/ytsearch?q=${encodeURIComponent(query)}`,
        {
          headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT },
          signal: AbortSignal.timeout(20_000),
        }
      );
      if (res.ok) {
        items = normalizeYouTubeSearchResults(await res.json());
      }
    } catch (apiErr) {
      console.warn('[yts] eliteprotech failed, falling back:', apiErr?.message || apiErr);
    }

    if (items.length === 0) {
      items = await searchYouTubeTop5(query);
    }

    if (items.length === 0) {
      throw new Error('No YouTube results found.');
    }

    const lines = [`🔎 *YouTube Search Results for:* ${query}`, ''];
    items.slice(0, 5).forEach((item, idx) => {
      lines.push(`*${idx + 1}. ${item.title}*`);
      const meta = [];
      if (item.timestamp) meta.push(`⏱️ ${item.timestamp}`);
      if (item.views) meta.push(`👁️ ${item.views}`);
      if (meta.length > 0) lines.push(`   ${meta.join(' | ')}`);
      lines.push(`   🔗 ${item.url}`);
      lines.push('');
    });

    await sock.sendMessage(chatJid, { text: lines.join('\n').trim() }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[yts] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `YouTube search failed: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

function extractImageUrlsFromPayload(payload) {
  const candidates =
    payload?.data || payload?.result || payload?.results || payload?.images || payload;
  const list = Array.isArray(candidates) ? candidates : [];
  const urls = [];
  const seen = new Set();
  for (const item of list) {
    const candidate =
      typeof item === 'string'
        ? item
        : item?.images_url ||
          item?.image ||
          item?.url ||
          item?.original ||
          item?.link ||
          item?.img;
    if (isHttpUrl(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
    if (urls.length >= 10) break;
  }
  return urls;
}

async function handleImgCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const query = (rawArgs || '').trim();
  if (!query) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}img <search query>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  const endpoints = [
    `https://api.siputzx.my.id/api/s/pinterest?query=${encodeURIComponent(query)}`,
    `https://api.eliteprotech.site/search/pinterest?q=${encodeURIComponent(query)}`,
  ];

  let urls = [];
  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) continue;
      const json = await res.json();
      urls = extractImageUrlsFromPayload(json);
      if (urls.length > 0) break;
    } catch (err) {
      console.warn(`[img] Endpoint failed (${endpoint.split('?')[0]}):`, err?.message || err);
    }
  }

  if (urls.length === 0) {
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(
      chatJid,
      { text: `No images found for "${query}".` },
      { quoted: msg }
    );
    return;
  }

  let sent = 0;
  for (const url of urls) {
    if (sent >= 3) break;
    try {
      const media = await fetchMediaWithLimit(url, MAX_IMAGE_BYTES, 25_000, {
        'User-Agent': DESKTOP_USER_AGENT,
      });
      if (!media || !isValidMediaBuffer(media.buffer, 5 * 1024, media.contentType)) continue;
      if (sent > 0) await new Promise((r) => setTimeout(r, 1500));
      await sock.sendMessage(
        chatJid,
        {
          image: media.buffer,
          mimetype: media.contentType.startsWith('image/') ? media.contentType : 'image/jpeg',
          caption: sent === 0 ? `🖼️ Results for: *${query}*` : undefined,
        },
        { quoted: msg }
      );
      sent += 1;
    } catch (err) {
      console.warn('[img] Failed sending item:', err?.message || err);
    }
  }

  await sock.sendMessage(chatJid, { react: { text: sent > 0 ? '✅' : '❌', key: msg.key } }).catch(() => {});
  if (sent === 0) {
    await sock.sendMessage(
      chatJid,
      { text: `Could not download HD images for "${query}".` },
      { quoted: msg }
    );
  }
}

async function handleTtsCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedText = extractText(contextInfo?.quotedMessage);

  let input = (rawArgs || '').trim();
  let lang = 'en';
  const langMatch = input.match(/^([a-z]{2}(?:-[a-z]{2})?)\s+([\s\S]+)$/i);
  if (langMatch) {
    lang = langMatch[1].toLowerCase();
    input = langMatch[2].trim();
  } else if (/^[a-z]{2}(?:-[a-z]{2})?$/i.test(input) && quotedText) {
    lang = input.toLowerCase();
    input = quotedText;
  } else if (!input && quotedText) {
    input = quotedText;
  }

  if (!input) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}tts <text> or ${COMMAND_PREFIX}tts si <sinhala text>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;

  try {
    const safeText = input.slice(0, 200);
    const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(safeText)}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
    const res = await fetch(ttsUrl, {
      headers: { 'User-Agent': DESKTOP_USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
    const mp3Buffer = Buffer.from(await res.arrayBuffer());
    if (mp3Buffer.length < 256) throw new Error('Generated TTS audio was empty.');

    // Convert MP3 to OGG/Opus for native WhatsApp voice note waveform playback
    let audioBuffer = mp3Buffer;
    let mimetype = 'audio/mpeg';
    try {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-tts-'));
      const inPath = path.join(tempDir, 'in.mp3');
      const outPath = path.join(tempDir, 'out.ogg');
      await fs.writeFile(inPath, mp3Buffer);
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', inPath, '-c:a', 'libopus', '-b:a', '48k', '-vn', outPath],
        { timeout: 25_000 }
      );
      audioBuffer = await fs.readFile(outPath);
      mimetype = 'audio/ogg; codecs=opus';
    } catch {
      // Fallback to raw MP3 if libopus conversion is unavailable
    }

    await sock.sendMessage(
      chatJid,
      { audio: audioBuffer, mimetype, ptt: true },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tts] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(chatJid, { text: `TTS failed: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleTrtCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedText = extractText(contextInfo?.quotedMessage);

  const trimmed = (rawArgs || '').trim();
  const match = trimmed.match(/^([a-z]{2}(?:-[a-zA-Z]{2})?)(?:\s+([\s\S]+))?$/);
  if (!match) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Usage: ${COMMAND_PREFIX}trt <lang> <text>\nOr reply to a message with ${COMMAND_PREFIX}trt si`,
      },
      { quoted: msg }
    );
    return;
  }

  const targetLang = match[1].toLowerCase();
  const textToTranslate = (match[2] || quotedText || '').trim();
  if (!textToTranslate) {
    await sock.sendMessage(
      chatJid,
      { text: `Provide text or reply to a message with ${COMMAND_PREFIX}trt ${targetLang}.` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const trtUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(textToTranslate)}`;
    const res = await fetch(trtUrl, {
      headers: { Accept: 'application/json', 'User-Agent': DESKTOP_USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Translate HTTP ${res.status}`);
    const json = await res.json();
    const translated = Array.isArray(json?.[0])
      ? json[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('')
      : '';
    if (!translated) throw new Error('Empty translation returned.');
    const detectedLang = String(json?.[2] || 'auto').toUpperCase();

    await sock.sendMessage(
      chatJid,
      {
        text: `🌐 *Translation (${detectedLang} → ${targetLang.toUpperCase()})*\n\n${translated}`,
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[trt] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: `Translation failed: ${err?.message || 'Error'}` },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

async function handleGroupParticipantAction(sock, msg, rawArgs, action) {
  const chatJid = msg.key.remoteJid;
  if (!chatJid.endsWith('@g.us')) {
    await sock.sendMessage(chatJid, { text: 'This command only works in group chats.' }, { quoted: msg });
    return;
  }

  let metadata;
  try {
    metadata = await sock.groupMetadata(chatJid);
  } catch {
    await sock.sendMessage(chatJid, { text: 'Could not load group info.' }, { quoted: msg });
    return;
  }

  if (!(await isGroupAdminOrOwner(sock, msg, metadata))) {
    await sock.sendMessage(
      chatJid,
      { text: 'Only group admins or the bot owner can use this command.' },
      { quoted: msg }
    );
    return;
  }

  const contextInfo = extractContextInfo(msg.message);
  const targets = [];
  if (Array.isArray(contextInfo?.mentionedJid) && contextInfo.mentionedJid.length > 0) {
    targets.push(...contextInfo.mentionedJid);
  } else if (contextInfo?.participant) {
    targets.push(contextInfo.participant);
  } else {
    const digits = normalizePhoneNumber(rawArgs);
    if (digits) targets.push(`${digits}@s.whatsapp.net`);
  }

  const uniqueTargets = [...new Set(targets.map((j) => jidNormalizedUser(j)).filter(Boolean))];
  if (uniqueTargets.length === 0) {
    await sock.sendMessage(
      chatJid,
      { text: `Reply to a user or mention them: ${COMMAND_PREFIX}${action === 'remove' ? 'kick' : action} @user` },
      { quoted: msg }
    );
    return;
  }

  try {
    await sock.groupParticipantsUpdate(chatJid, uniqueTargets, action);
    const label =
      action === 'remove' ? 'Removed' : action === 'promote' ? 'Promoted to Admin' : 'Demoted to Member';
    const mentionsText = uniqueTargets.map((j) => `@${j.split('@')[0].split(':')[0]}`).join(', ');
    await sock.sendMessage(
      chatJid,
      { text: `✅ ${label}: ${mentionsText}`, mentions: uniqueTargets },
      { quoted: msg }
    );
  } catch (err) {
    console.error(`[group-${action}] Failed:`, err?.message || err);
    await sock.sendMessage(
      chatJid,
      { text: `Action failed (make sure the bot is a group admin): ${err?.message || 'Error'}` },
      { quoted: msg }
    );
  }
}

function clearAllTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (selfPingTimer) {
    clearInterval(selfPingTimer);
    selfPingTimer = null;
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (resourceCheckTimer) {
    clearInterval(resourceCheckTimer);
    resourceCheckTimer = null;
  }
}

async function flushAllBotTempFiles() {
  await fs.rm(STATUS_CACHE_DIR, { recursive: true, force: true }).catch(() => {});
  await fs.rm(VO_CACHE_DIR, { recursive: true, force: true }).catch(() => {});
  const tmpRoots = Array.from(new Set([os.tmpdir(), '/tmp']));
  for (const rootDir of tmpRoots) {
    let entries;
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith('bunny-') && !entry.name.startsWith('vo_')) continue;
      const fullPath = path.join(rootDir, entry.name);
      await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function handleRestartCommand(sock, msg) {
  if (!isOwnerMessage(sock, msg)) return; // Silently ignore non-owners
  if (isShuttingDown || isUpdating) return;

  const chatJid = msg.key.remoteJid;
  isShuttingDown = true;

  await sock
    .sendMessage(chatJid, { text: '🔄 Restarting Bunny WA Bot...' }, { quoted: msg })
    .catch((err) => console.error('[restart] Failed to send reply:', err?.message || err));

  clearAllTimers();
  await flushAllBotTempFiles();

  try {
    await fs.writeFile(
      RESTART_PENDING_FILE,
      JSON.stringify({
        type: 'manual_restart',
        requesterJid: chatJid,
        ownerJid: getOwnerPersonalJid(sock),
        logJid: getLogJid(sock),
        timestamp: Date.now(),
      }),
      'utf8'
    );
  } catch (err) {
    console.error('[restart] Failed to write restart_pending.json:', err?.message || err);
  }

  console.log(`[restart] Manual restart requested by ${chatJid}. Exiting cleanly for container restart...`);
  setTimeout(() => {
    try {
      activeSocket?.end?.(undefined);
    } catch {
      // Ignore close errors
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  }, 500);
}

async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const slTime = formatColomboTimestamp(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const userName = msg.pushName?.trim() || resolveSenderNumber(resolveSenderJid(msg), msg.key);
  const p = COMMAND_PREFIX;

  const header = [
    `╔══════════════════════════════╗`,
    `║        🤖 BUNNY WA BOT       ║`,
    `╠══════════════════════════════╣`,
    `║ 👤 User    : ${userName}`,
    `║ 🕒 SL Time : ${slTime}`,
    `║ ⏱️ Uptime  : ${formatUptime(process.uptime())}`,
    `║ 🧠 RAM     : ${usedMb} MB / 512 MB`,
    `╚══════════════════════════════╝`,
    `Tap *Read more* below to view all commands 👇`,
  ].join('\n');

  const body = [
    `1. 📥 *DOWNLOADERS*`,
    `   • ${p}song / ${p}yta <query | URL>`,
    `   • ${p}vdo / ${p}ytv <query | URL>`,
    `   • ${p}yts <query>`,
    `   • ${p}tt <TikTok URL>`,
    `   • ${p}ig <Instagram URL>`,
    `   • ${p}fb <Facebook URL>`,
    `   • ${p}gdrive <Drive URL>`,
    `   • ${p}mediafire <MediaFire URL>`,
    `   • ${p}apk <app name>`,
    `   • ${p}img <query>`,
    `   • ${p}dla [mp3] <URL>`,
    ``,
    `2. 🎨 *STICKER & MEDIA*`,
    `   • ${p}sticker / ${p}s (reply img/vid)`,
    `   • ${p}asticker (vid / audio / sticker)`,
    `   • ${p}cc / ${p}circle (circle sticker)`,
    `   • ${p}take <packname> (reply sticker)`,
    `   • ${p}toimg (reply sticker)`,
    `   • ${p}mp3 (reply vid/audio)`,
    `   • ${p}rotate left|right|flip (reply media)`,
    `   • ${p}cut / ${p}trim <start> <end>`,
    `   • ${p}reverse (reply short vid/audio)`,
    `   • ${p}tts [lang] <text>`,
    ``,
    `3. 👁️ *PRIVACY & ANTI-SPY*`,
    `   • ${p}vv (reply View-Once)`,
    `   • 🫣 React Unlock (owner reacts to View-Once)`,
    `   • Auto View-Once → Owner (${AUTO_VIEW_ONCE_ENABLED ? 'ON' : 'OFF'})`,
    `   • Anti-Delete → Owner (ON)`,
    `   • Anti-Edit → Owner (ON)`,
    `   • ${p}save (reply Status → LOG_NUMBER)`,
    `   • ${p}sts (friends status viewer)`,
    ``,
    `4. 🛠️ *UTILITIES & PROFILE*`,
    `   • ${p}fulldp / ${p}fullpp (reply image)`,
    `   • ${p}dp <number | reply | @tag>`,
    `   • ${p}whois [@user | reply | number]`,
    `   • ${p}trt <lang> <text>`,
    `   • ${p}readmore <top> | <hidden>`,
    `   • ${p}jid`,
    `   • ${p}gjid`,
    ``,
    `5. 👥 *GROUP ADMIN*`,
    `   • ${p}tagall [text]`,
    `   • ${p}hidetag <text>`,
    `   • ${p}antilink on | off`,
    `   • ${p}kick @user / reply`,
    `   • ${p}promote @user / reply`,
    `   • ${p}demote @user / reply`,
    ``,
    `6. ⚙️ *SYSTEM & BOT*`,
    `   • ${p}alive`,
    `   • ${p}sys / ${p}status`,
    `   • ${p}ping`,
    `   • ${p}menu / ${p}sm`,
    `   • ${p}update (owner)`,
    `   • ${p}restart (owner)`,
    `   • ${p}session (owner)`,
  ].join('\n');

  const menuText = `${header}${READMORE_STRING}\n\n${body}`;
  await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// WhatsApp Connection (Koyeb Zero-Conflict 8s Delay + SESSION_BASE64 / Pairing)
// ---------------------------------------------------------------------------
function scheduleReconnect() {
  if (isShuttingDown || reconnectTimer) return;
  reconnectAttempts += 1;
  const delayMs = Math.min(15_000, 1500 * Math.pow(1.5, reconnectAttempts - 1));
  console.log(`[wa] Reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempts})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch((err) => {
      console.error('[wa] Reconnect error:', err?.message || err);
      scheduleReconnect();
    });
  }, delayMs);
}

async function startBot() {
  if (isShuttingDown) return;

  // 8-second startup delay so previous Koyeb rolling-deploy containers exit cleanly first
  console.log('[wa] Waiting 8s before connecting to prevent Koyeb session conflicts...');
  await new Promise((resolve) => setTimeout(resolve, 8000));
  if (isShuttingDown) return;

  await loadAntiLinkGroups();
  await restoreSessionFromEnv();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    version = (await fetchLatestBaileysVersion()).version;
  } catch {
    console.warn('[wa] Could not fetch latest WA Web version; using bundled default.');
  }

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) =>
      restartPollStore.get(key?.id)?.pollMessage ||
      statusPollStore.get(key?.id)?.pollMessage ||
      stsPollStore.get(key?.id)?.pollMessage ||
      stsItemActionStore.get(key?.id)?.pollMessage ||
      pollSelectionStore.get(key?.id)?.pollMessage ||
      messageCache.get(key?.id)?.rawMsg?.message ||
      undefined,
  });

  activeSocket = sock;
  let pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !sock.authState.creds.registered) {
      if (PAIRING_PHONE && !pairingRequested) {
        pairingRequested = true;
        try {
          const rawCode = await sock.requestPairingCode(PAIRING_PHONE);
          const formatted = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
          console.log('==============================================');
          console.log(`[auth] Pairing Code for +${PAIRING_PHONE}: ${formatted}`);
          console.log('[auth] WhatsApp -> Linked Devices -> Link with phone number');
          console.log('==============================================');
        } catch (err) {
          pairingRequested = false;
          console.error('[auth] Pairing code request failed:', err?.message || err);
        }
      } else if (!PAIRING_PHONE) {
        console.log('[auth] PHONE_NUMBER not set. Scan this QR code in WhatsApp:');
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === 'open') {
      isConnected = true;
      reconnectAttempts = 0;
      const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : 'unknown';
      const logJid = getLogJid(sock);
      console.log(`[wa] ${BOT_NAME} connected as ${ownerJid} | LOG_JID=${logJid}`);

      // Send startup notification ONLY ONCE per server boot to LOG_JID
      if (!hasSentStartupNotification && logJid) {
        hasSentStartupNotification = true;
        await sock
          .sendMessage(logJid, {
            text: [
              '🟢 *Bunny WA Bot Connected!*',
              'Server is active and ready.',
              `Time: ${formatColomboTimestamp(new Date())}`,
            ].join('\n'),
          })
          .catch((err) => console.error('[wa] Startup notification failed:', err?.message || err));
      }

      // Check post-restart / post-update confirmation (delete immediately so it never loops)
      if (existsSync(RESTART_PENDING_FILE)) {
        try {
          const raw = await fs.readFile(RESTART_PENDING_FILE, 'utf8');
          const pending = JSON.parse(raw);
          await fs.rm(RESTART_PENDING_FILE, { force: true });
          const hasTimestamp = pending?.timestamp !== undefined && pending?.timestamp !== null;
          const ageMs = hasTimestamp ? Date.now() - Number(pending.timestamp) : 0;
          const isRecent =
            !hasTimestamp || (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= RESTART_PENDING_MAX_AGE_MS);
          if (isRecent) {
            if (pending?.type === 'manual_restart') {
              const notifyTarget = pending?.requesterJid || pending?.ownerJid || pending?.logJid || logJid;
              if (notifyTarget) {
                await sock.sendMessage(notifyTarget, {
                  text: `✅ *Bunny WA Bot Restarted Successfully!*\nTime: ${formatColomboTimestamp(new Date())}`,
                });
              }
            } else {
              const notifyTarget = logJid || pending?.logJid;
              if (notifyTarget) {
                await sock.sendMessage(notifyTarget, {
                  text: '✅ *Bot Restarted Successfully!* Update is now live.',
                });
              }
            }
          }
        } catch (err) {
          console.error('[restart] restart_pending.json error:', err?.message || err);
          await fs.rm(RESTART_PENDING_FILE, { force: true }).catch(() => {});
        }
      }
    }

    if (connection === 'close') {
      isConnected = false;
      const statusCode =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : lastDisconnect?.error?.output?.statusCode;

      const reason = lastDisconnect?.error?.message || `code ${statusCode ?? 'unknown'}`;

      if (statusCode === DisconnectReason.loggedOut) {
        console.error(`[wa] Logged out (${reason}). Update SESSION_BASE64 or delete "${AUTH_DIR}" and restart.`);
        return;
      }

      console.warn(`[wa] Connection closed (${reason}).`);
      scheduleReconnect();
    }
  });

  // Populate LID -> PN map from synced contacts whenever available
  sock.ev.on('contacts.upsert', (contacts) => {
    if (!Array.isArray(contacts)) return;
    for (const c of contacts) {
      if (c?.lid && c?.id) setLidPnMapping(c.lid, c.id);
      if (c?.id && c?.phoneNumber) setLidPnMapping(c.id, `${String(c.phoneNumber).replace(/\D/g, '')}@s.whatsapp.net`);
    }
  });

  // Listen on messages.update for Poll votes, Anti-Delete, Anti-Edit, and View-Once updates
  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      try {
        const key = item?.key;
        const update = item?.update;
        if (!key?.id) continue;

        recordLidMapping(key);

        if (Array.isArray(update?.pollUpdates) && update.pollUpdates.length > 0) {
          await handlePollVoteUpdate(sock, key, update.pollUpdates);
        }

        if (update?.message) {
          // Baileys v7 delayed View-Once payloads delivered inside update.message
          if (extractViewOnceNode(update.message)) {
            await handleViewOnceMessage(sock, {
              key,
              message: update.message,
              pushName: update.pushName,
            });
          }

          // Anti-Edit on ALL updates (including Baileys v7 unwrapped edits & fromMe edits)
          const updProto =
            update.message.protocolMessage ||
            update.message.editedMessage?.message?.protocolMessage ||
            update.message.ephemeralMessage?.message?.protocolMessage;
          const isRevoke = updProto && (updProto.type === 0 || updProto.type === 'REVOKE');
          const isReaction = Boolean(update.message.reactionMessage);

          if (!isRevoke && !isReaction) {
            const handledEdit = await handleEditedMessage(sock, update.message, key, update.pushName);
            if (!handledEdit && key?.id) {
              const directNewText = extractText(update.message);
              if (directNewText) {
                await reportEditedMessage(
                  sock,
                  key.id,
                  directNewText,
                  key,
                  key,
                  update.message,
                  update.pushName
                );
              }
            }

            // Cache delayed media rawMsg (url, directPath, mediaKey) for .vv fallback without overwriting text originals
            const updInner = unwrapMessage(update.message);
            if (
              updInner?.imageMessage ||
              updInner?.videoMessage ||
              updInner?.audioMessage
            ) {
              const prevCached = messageCache.get(key.id);
              if (!prevCached || !prevCached.mediaType) {
                cacheIncomingMessage({
                  key,
                  message: update.message,
                  pushName: update.pushName,
                });
              }
            }
          }
        }

        if (key.fromMe) continue;

        if (update?.messageStubType === 68 || update?.message === null) {
          await recoverDeletedMessage(sock, key);
        }
      } catch (err) {
        console.error('[messages.update] error:', err?.message || err);
      }
    }
  });

  // Listen on messages.reaction for owner 🫣 View-Once unlock shortcut
  sock.ev.on('messages.reaction', async (reactions) => {
    await handleViewOnceReaction(sock, reactions);
  });

  // Main listener: view-once capture, anti-edit, statuses, revocations, cache, anti-link & commands
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;

      try {
        recordLidMapping(msg.key);
        const remoteJid = msg.key.remoteJid;

        // 0. VIEW-ONCE CAPTURE & AUTO-SAVE AT THE VERY TOP (BEFORE any fromMe, status@broadcast, or command filter)
        const vo = extractViewOnceNode(msg.message);
        if (vo && vo.node) {
          const topKeys = Object.keys(msg.message || {}).join(',');
          console.log(
            `[VO] upsert detected type=${type} key=${msg.key.id} chat=${remoteJid} fromMe=${Boolean(msg.key.fromMe)} media=${vo.mediaType} wrappers=${topKeys}`
          );
          await handleViewOnceMessage(sock, msg);
        }

        // 1. Auto Status Saver -> LOG_JID (with { quoted: msg } live tap-to-play)
        if (remoteJid === 'status@broadcast') {
          await handleStatusBroadcast(sock, msg);
          continue;
        }

        // 2. Anti-Edit (BEFORE any fromMe skip, so edits from both you and others are logged)
        const proto =
          msg.message?.protocolMessage ||
          msg.message?.editedMessage?.message?.protocolMessage ||
          msg.message?.ephemeralMessage?.message?.protocolMessage;
        if (
          proto &&
          (proto.type === 14 || proto.type === 'MESSAGE_EDIT' || proto.editedMessage)
        ) {
          await handleEditedMessage(sock, msg.message, msg.key, msg.pushName);
          continue;
        }

        // 3. Anti-Delete (protocolMessage type 0 / REVOKE)
        if (proto && (proto.type === 0 || proto.type === 'REVOKE')) {
          if (!msg.key.fromMe) {
            await recoverDeletedMessage(sock, proto.key || msg.key);
          }
          continue;
        }

        // 4. Cache ALL incoming normal text/caption messages (including fromMe === true) for Anti-Edit/Anti-Delete
        cacheIncomingMessage(msg);

        // 5. Only run Anti-Link & commands on live 'notify' events
        if (type !== 'notify') continue;

        const text = extractText(msg.message);
        if (text && (await enforceAntiLink(sock, msg, text))) continue;
        if (!text || !text.startsWith(COMMAND_PREFIX)) continue;

        const body = text.slice(COMMAND_PREFIX.length).trim();
        const spaceIndex = body.indexOf(' ');
        const command = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).toLowerCase();
        const args = spaceIndex === -1 ? '' : body.slice(spaceIndex + 1).trim();

        switch (command) {
          case 'menu':
          case 'sm':
            await handleMenuCommand(sock, msg);
            break;
          case 'alive':
            await handleAliveCommand(sock, msg);
            break;
          case 'ping':
            await handlePingCommand(sock, msg);
            break;
          case 'sys':
          case 'status':
            await handleSysCommand(sock, msg);
            break;
          case 'update':
            await handleUpdateCommand(sock, msg);
            break;
          case 'restart':
            await handleRestartCommand(sock, msg);
            break;
          case 'session':
            await handleSessionCommand(sock, msg);
            break;
          case 'song':
          case 'yta':
          case 'play':
            await handleYouTubeCommand(sock, msg, args, 'audio');
            break;
          case 'ytv':
            await handleYouTubeCommand(sock, msg, args, 'video');
            break;
          case 'vdo':
            if (!args && (await handleVideoNoteCommand(sock, msg))) break;
            await handleYouTubeCommand(sock, msg, args, 'video');
            break;
          case 'yts':
            await handleYtsCommand(sock, msg, args);
            break;
          case 'fb':
            await handleFacebookCommand(sock, msg, args);
            break;
          case 'ig':
          case 'insta':
            await handleInstagramCommand(sock, msg, args);
            break;
          case 'tiktok':
          case 'tt':
            await handleTikTokCommand(sock, msg, args);
            break;
          case 'gdrive':
          case 'gdirect':
            await handleGDriveCommand(sock, msg, args);
            break;
          case 'mediafire':
          case 'mf':
          case 'mfire':
            await handleMediaFireCommand(sock, msg, args);
            break;
          case 'apk':
            await handleApkCommand(sock, msg, args);
            break;
          case 'img':
            await handleImgCommand(sock, msg, args);
            break;
          case 'dla':
            await handleUniversalDownloadCommand(sock, msg, args);
            break;
          case 'dp':
          case 'pp':
            await handleProfilePicCommand(sock, msg, args);
            break;
          case 'fulldp':
          case 'fullpp':
          case 'setdp':
            await handleFullDpCommand(sock, msg);
            break;
          case 'sticker':
          case 's':
            await handleStickerCommand(sock, msg);
            break;
          case 'cc':
          case 'circle':
            await handleCircleStickerCommand(sock, msg);
            break;
          case 'asticker':
          case 'astick':
          case 'audiosticker':
            await handleAudioStickerCommand(sock, msg, args);
            break;
          case 'take':
            await handleTakeStickerCommand(sock, msg, args);
            break;
          case 'toimg':
          case 'photo':
            await handleToImgCommand(sock, msg);
            break;
          case 'mp3':
          case 'tomp3':
            await handleToMp3Command(sock, msg);
            break;
          case 'rotate':
            await handleRotateCommand(sock, msg, args);
            break;
          case 'cut':
          case 'trim':
            await handleTrimCommand(sock, msg, args);
            break;
          case 'reverse':
          case 'rev':
            await handleReverseCommand(sock, msg);
            break;
          case 'tts':
            await handleTtsCommand(sock, msg, args);
            break;
          case 'trt':
            await handleTrtCommand(sock, msg, args);
            break;
          case 'readmore':
            await handleReadmoreCommand(sock, msg, args);
            break;
          case 'vv':
            await handleManualViewOnceCommand(sock, msg);
            break;
          case 'save':
            await handleSaveStatusCommand(sock, msg);
            break;
          case 'sts':
            await handleStsCommand(sock, msg);
            break;
          case 'whois':
            await handleWhoisCommand(sock, msg, args);
            break;
          case 'jid':
            await handleJidCommand(sock, msg);
            break;
          case 'gjid':
            await handleGjidCommand(sock, msg);
            break;
          case 'tagall':
            await handleTagCommand(sock, msg, args, false);
            break;
          case 'hidetag':
            await handleTagCommand(sock, msg, args, true);
            break;
          case 'antilink':
            await handleAntiLinkCommand(sock, msg, args);
            break;
          case 'kick':
            await handleGroupParticipantAction(sock, msg, args, 'remove');
            break;
          case 'promote':
            await handleGroupParticipantAction(sock, msg, args, 'promote');
            break;
          case 'demote':
            await handleGroupParticipantAction(sock, msg, args, 'demote');
            break;
          default:
            break;
        }
      } catch (err) {
        console.error('[messages] Error processing message:', err?.message || err);
      }
    }
  });
}

// Graceful shutdown for Koyeb / Docker rolling restarts
function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[process] Received ${signal}, shutting down cleanly...`);
  clearAllTimers();
  try {
    activeSocket?.end?.(undefined);
  } catch {
    // Ignore close errors
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startBot().catch((err) => {
  console.error('[wa] Fatal startup error:', err?.message || err);
  scheduleReconnect();
});
