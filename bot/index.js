import 'dotenv/config';
import express from 'express';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getAggregateVotesInPollMessage,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import webp from 'node-webpmux';
import ytSearch from 'yt-search';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
const ANTILINK_FILE = path.resolve('antilink_groups.json');
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';

const MAX_VIDEO_BYTES = 60 * 1024 * 1024; // 60 MB limit to protect 512 MB RAM
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB image safety limit
const MAX_MESSAGE_CACHE = 2000; // Bounded store for Anti-Delete & Anti-Edit
const MAX_POLL_CACHE = 100;
const POLL_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const TEMP_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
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
const execFileAsync = promisify(execFile);
const logger = pino({ level: LOG_LEVEL });

// Bounded in-memory caches
const messageCache = new Map(); // msgId -> { rawMsg, remoteJid, senderJid, senderName, text, mediaType, mimetype, ptt, timestamp }
const groupNameCache = new Map();
const savedViewOnceIds = new Set();
const pollSelectionStore = new Map(); // pollMsgId -> { kind, chatJid, quotedMsg, pollMessage, options, createdAt, processed }
const antiLinkGroups = new Set();

let activeSocket = null;
let isConnected = false;
let hasSentStartupNotification = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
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

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    bot: BOT_NAME,
    whatsapp: isConnected ? 'connected' : 'connecting',
    cachedMessages: messageCache.size,
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[http] ${BOT_NAME} uptime server listening on port ${PORT}`);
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

async function cleanupTmpMedia() {
  const cutoffMs = Date.now() - TEMP_MAX_AGE_MS;
  const removed = await cleanupDirectory('/tmp', cutoffMs, true);
  if (removed > 0) {
    console.log(`[cleanup] Removed ${removed} stale temporary media file(s) from /tmp.`);
  }
}

setInterval(() => {
  cleanupTmpMedia().catch((err) => console.error('[cleanup] Error:', err?.message || err));
}, CLEANUP_INTERVAL_MS).unref();

// ---------------------------------------------------------------------------
// General Message, JID & Formatting Helpers
// ---------------------------------------------------------------------------
function getLogJid(sock) {
  if (CONFIGURED_LOG_JID) return CONFIGURED_LOG_JID;
  return sock?.user?.id ? jidNormalizedUser(sock.user.id) : '';
}

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 6 && current; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.deviceSentMessage?.message) {
      current = current.deviceSentMessage.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current;
}

function extractText(message) {
  if (!message) return '';
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ''
  ).trim();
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

function formatJidNumber(jid) {
  if (!jid) return 'Unknown';
  const normalized = jidNormalizedUser(jid);
  if (normalized.endsWith('@s.whatsapp.net')) {
    return `+${normalized.replace('@s.whatsapp.net', '')}`;
  }
  return normalized;
}

function resolveSenderJid(msg) {
  const remoteJid = msg.key?.remoteJid || '';
  if (remoteJid.endsWith('@g.us')) {
    return msg.key.participantAlt || msg.key.participant || '';
  }
  return msg.key?.participantAlt || remoteJid;
}

function isOwnerMessage(sock, msg) {
  if (msg.key?.fromMe) return true;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderRaw = resolveSenderJid(msg);
  const senderJid = senderRaw ? jidNormalizedUser(senderRaw) : '';
  if (!senderJid) return false;
  return Boolean((ownerJid && senderJid === ownerJid) || (ownerLid && senderJid === ownerLid));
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

async function fetchMediaWithLimit(url, maxBytes = MAX_VIDEO_BYTES, timeoutMs = 60_000) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': MOBILE_USER_AGENT },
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
// 2. System Monitor Command (.sys / .status — Owner Only)
// ---------------------------------------------------------------------------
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

  const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const heapMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  let diskLine = 'Unavailable';

  try {
    const { stdout } = await execFileAsync('df', ['-h', '/tmp'], { timeout: 5000 });
    const lines = stdout.trim().split('\n');
    if (lines.length >= 2) {
      const cols = lines[1].trim().split(/\s+/);
      if (cols.length >= 5) {
        diskLine = `${cols[2]} used / ${cols[1]} total (${cols[4]} full, ${cols[3]} free)`;
      } else {
        diskLine = lines[1].trim();
      }
    }
  } catch {
    diskLine = 'df unavailable';
  }

  const logJid = getLogJid(sock) || 'Not connected';
  const report = [
    '*System Status — Bunny WA Bot*',
    `• Uptime: ${formatUptime(process.uptime())}`,
    `• RAM (RSS): ${rssMb} MB / 512 MB (Heap: ${heapMb} MB)`,
    `• Disk (/tmp): ${diskLine}`,
    `• Active LOG_JID: ${logJid}`,
    `• Msg Cache: ${messageCache.size} / ${MAX_MESSAGE_CACHE}`,
    `• Anti-Link Groups: ${antiLinkGroups.size}`,
    `• Time (${TIMEZONE}): ${formatColomboTimestamp(new Date())}`,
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
async function downloadVideoWithYtDlp(url) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-ytdlp-'));
  const outPath = path.join(tempDir, 'video.mp4');
  try {
    await execFileAsync(
      'yt-dlp',
      ['-f', 'best[ext=mp4]/best', '--max-filesize', '50M', '--no-playlist', '-o', outPath, url],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
    );

    const buffer = await fs.readFile(outPath);
    if (!buffer || buffer.length === 0) throw new Error('yt-dlp produced an empty MP4 file.');
    if (buffer.length > MAX_VIDEO_BYTES) throw new Error('Video exceeds the 60 MB limit.');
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
      ['url', 3],
      ['sd', 2],
      ['sd_url', 2],
      ['download', 2],
      ['video', 2],
    ]) {
      const u = data[key];
      if (isHttpUrl(u)) candidates.push({ url: u, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url || null;
}

async function handleFacebookCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/(facebook\.com|fb\.watch|fb\.gg)/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: `Usage: ${COMMAND_PREFIX}fb <public Facebook video/reel URL>` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const buffer = await downloadVideoWithYtDlp(trimmedUrl);
    await sock.sendMessage(
      chatJid,
      { video: buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    return;
  } catch (ytdlpErr) {
    console.warn('[fb] yt-dlp failed, falling back to API:', ytdlpErr?.message || ytdlpErr);
  }

  try {
    const res = await fetch(
      `https://api.ryzendesu.vip/api/downloader/fbdl?url=${encodeURIComponent(trimmedUrl)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
        signal: AbortSignal.timeout(25_000),
      }
    );
    if (!res.ok) throw new Error(`Fallback API returned HTTP ${res.status}`);
    const json = await res.json();
    const videoUrl = extractFacebookVideoUrl(json);
    if (!videoUrl) throw new Error('No downloadable MP4 URL found.');
    const media = await fetchMediaWithLimit(videoUrl, MAX_VIDEO_BYTES, 60_000);
    if (!media) throw new Error('Failed to fetch MP4 bytes.');

    await sock.sendMessage(
      chatJid,
      { video: media.buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[fb] Failed:', err?.message || err);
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

function normalizeInstagramMediaList(rawList) {
  const items = [];
  const seen = new Set();
  for (const entry of rawList || []) {
    let url = null;
    let hintType = '';
    if (typeof entry === 'string') {
      url = entry;
    } else if (entry && typeof entry === 'object') {
      url =
        entry.url ||
        entry.download_url ||
        entry.video_url ||
        entry.image_url ||
        entry.video ||
        entry.link;
      hintType = String(entry.type || entry.mediaType || entry.mimetype || entry.mimeType || '').toLowerCase();
    }
    if (isHttpUrl(url) && !seen.has(url)) {
      seen.add(url);
      items.push({ url, hintType });
    }
  }
  return items;
}

async function sendInstagramMediaItems(sock, chatJid, msg, items) {
  let sentCount = 0;
  for (const item of items.slice(0, 10)) {
    const media = await fetchMediaWithLimit(item.url, MAX_VIDEO_BYTES, 60_000);
    if (!media) continue;

    const isVideo =
      item.hintType.includes('video') ||
      media.contentType.includes('video') ||
      /\.mp4(\?|$)/i.test(item.url);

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

// 3-Tier Instagram Fallback: (1) btch Vercel -> (2) siputzx -> (3) yt-dlp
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

  // Tier 1: btch-downloader-api-green.vercel.app
  try {
    const res = await fetch(
      `https://btch-downloader-api-green.vercel.app/api/download/instagram?url=${encodeURIComponent(trimmedUrl)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
        signal: AbortSignal.timeout(25_000),
      }
    );
    if (!res.ok) throw new Error(`Tier 1 HTTP ${res.status}`);
    const json = await res.json();
    const rawList = json?.success && Array.isArray(json?.normalized?.media) ? json.normalized.media : [];
    const items = normalizeInstagramMediaList(rawList);
    if (items.length === 0) throw new Error('Tier 1 returned no media.');
    const sent = await sendInstagramMediaItems(sock, chatJid, msg, items);
    if (sent === 0) throw new Error('Tier 1 media download failed.');
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    return;
  } catch (err) {
    console.warn('[ig] Tier 1 (btch) failed:', err?.message || err);
  }

  // Tier 2: api.siputzx.my.id
  try {
    const res = await fetch(
      `https://api.siputzx.my.id/api/d/igdl?url=${encodeURIComponent(trimmedUrl)}`,
      {
        headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
        signal: AbortSignal.timeout(25_000),
      }
    );
    if (!res.ok) throw new Error(`Tier 2 HTTP ${res.status}`);
    const json = await res.json();
    const data = json?.data ?? json?.result ?? json;
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data?.result)
        ? data.result
        : Array.isArray(data?.url)
          ? data.url
          : data && typeof data === 'object'
            ? [data]
            : [];
    const items = normalizeInstagramMediaList(rawList);
    if (items.length === 0) throw new Error('Tier 2 returned no media.');
    const sent = await sendInstagramMediaItems(sock, chatJid, msg, items);
    if (sent === 0) throw new Error('Tier 2 media download failed.');
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    return;
  } catch (err) {
    console.warn('[ig] Tier 2 (siputzx) failed:', err?.message || err);
  }

  // Tier 3: Local yt-dlp CLI fallback
  try {
    const buffer = await downloadVideoWithYtDlp(trimmedUrl);
    await sock.sendMessage(
      chatJid,
      { video: buffer, mimetype: 'video/mp4', caption: 'Downloaded via Bunny Bot' },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[ig] All 3 tiers failed:', err?.message || err);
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
// 5. YouTube Downloader with Interactive Poll Selection (.song/.yta, .vdo/.ytv)
// ---------------------------------------------------------------------------
async function searchYouTubeTop5(query) {
  // Primary: yt-search package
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
    console.warn('[yt] yt-search failed, falling back to yt-dlp:', err?.message || err);
  }

  // Fallback: yt-dlp ytsearch5 JSON lines
  const { stdout } = await execFileAsync(
    'yt-dlp',
    [`ytsearch5:${query}`, '--dump-json', '--flat-playlist', '--no-warnings'],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }
  );

  const results = [];
  for (const line of stdout.trim().split('\n')) {
    if (!line.trim()) continue;
    try {
      const info = JSON.parse(line);
      const url = info.webpage_url || info.url || (info.id ? `https://www.youtube.com/watch?v=${info.id}` : '');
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
    for (const k of ['audio', 'mp3', 'download', 'url']) {
      if (isHttpUrl(data?.[k])) return data[k];
    }
  } else {
    for (const k of ['video', 'mp4', 'hd', 'sd', 'download', 'url']) {
      if (isHttpUrl(data?.[k])) return data[k];
    }
  }
  return null;
}

async function downloadAndSendYouTube(sock, chatJid, quotedMsg, targetUrl, kind, displayTitle = '') {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-yt-'));
  try {
    let buffer = null;
    let fileTitle = displayTitle;

    // Primary: Local yt-dlp with android,web extractor args
    try {
      const outTemplate = path.join(tempDir, kind === 'audio' ? 'media.%(ext)s' : 'media.mp4');
      const args =
        kind === 'audio'
          ? [
              '--extractor-args',
              'youtube:player_client=android,web',
              '--no-playlist',
              '--max-filesize',
              '60M',
              '-f',
              'bestaudio/best',
              '-x',
              '--audio-format',
              'mp3',
              '--audio-quality',
              '0',
              '-o',
              outTemplate,
              targetUrl,
            ]
          : [
              '--extractor-args',
              'youtube:player_client=android,web',
              '--no-playlist',
              '--max-filesize',
              '60M',
              '-f',
              'best[ext=mp4][filesize<60M]/bestvideo[ext=mp4][height<=720]+bestaudio[ext=m4a]/best[ext=mp4]/best',
              '--merge-output-format',
              'mp4',
              '-o',
              outTemplate,
              targetUrl,
            ];

      await execFileAsync('yt-dlp', args, {
        timeout: 150_000,
        maxBuffer: 8 * 1024 * 1024,
      });

      const files = await fs.readdir(tempDir);
      const targetFile = files.find((f) =>
        kind === 'audio' ? /\.(mp3|m4a|opus|webm)$/i.test(f) : /\.mp4$/i.test(f)
      ) || files[0];
      if (!targetFile) throw new Error('yt-dlp produced no output file.');

      const data = await fs.readFile(path.join(tempDir, targetFile));
      if (!data.length || data.length > MAX_VIDEO_BYTES) {
        throw new Error('Downloaded file is empty or exceeds the 60 MB limit.');
      }
      buffer = data;
    } catch (ytdlpErr) {
      console.warn(`[yt] yt-dlp (${kind}) failed, trying API fallback:`, ytdlpErr?.message || ytdlpErr);
    }

    // Fallback: btch-downloader-api-green.vercel.app
    if (!buffer) {
      const apiUrl = `https://btch-downloader-api-green.vercel.app/api/download/youtube?url=${encodeURIComponent(targetUrl)}`;
      const res = await fetch(apiUrl, {
        headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`YouTube fallback API HTTP ${res.status}`);
      const json = await res.json();
      const mediaUrl = extractYouTubeFallbackUrl(json, kind);
      if (!mediaUrl) throw new Error('No downloadable YouTube link returned by fallback API.');
      const media = await fetchMediaWithLimit(mediaUrl, MAX_VIDEO_BYTES, 60_000);
      if (!media) throw new Error('Fallback YouTube media download failed or exceeded 60 MB.');
      buffer = media.buffer;
      if (!fileTitle) {
        fileTitle = String(json?.normalized?.title || json?.data?.title || '').trim();
      }
    }

    if (kind === 'audio') {
      await sock.sendMessage(
        chatJid,
        {
          audio: buffer,
          mimetype: 'audio/mpeg',
          fileName: `${(fileTitle || 'audio').replace(/[^\w\s-]/g, '').slice(0, 60)}.mp3`,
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
// 6. Auto Status Saver (to LOG_JID with { quoted: msg } live tap-to-play)
// ---------------------------------------------------------------------------
async function handleStatusBroadcast(sock, msg) {
  if (msg.key.fromMe) return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const logJid = getLogJid(sock);
  if (!logJid) return;

  const rawParticipant = msg.key.participantAlt || msg.key.participant || '';
  const senderJid = rawParticipant ? jidNormalizedUser(rawParticipant) : '';
  if (senderJid && ((ownerJid && senderJid === ownerJid) || (ownerLid && senderJid === ownerLid))) {
    return;
  }

  const content = unwrapMessage(msg.message);
  if (!content) return;

  const isImage = Boolean(content.imageMessage);
  const isVideo = Boolean(content.videoMessage);
  if (!isImage && !isVideo) return;

  const mediaContent = isImage ? content.imageMessage : content.videoMessage;
  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(senderJid);
  const originalCaption = mediaContent?.caption?.trim();

  const captionLines = [
    '*Saved Status Update*',
    `From: ${senderName}`,
    `Number: ${senderNumber}`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!buffer || buffer.length === 0) return;

    await sock.sendMessage(
      logJid,
      isImage
        ? { image: buffer, caption: captionLines.join('\n'), mimetype: mediaContent?.mimetype || 'image/jpeg' }
        : { video: buffer, caption: captionLines.join('\n'), mimetype: mediaContent?.mimetype || 'video/mp4' },
      { quoted: msg }
    );

    console.log(`[status] Saved ${isImage ? 'image' : 'video'} status from ${senderName} (${senderNumber})`);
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

  const myJid = jidNormalizedUser(sock.user.id);
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);

  if (!quotedUnwrapped?.imageMessage) {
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
    const quotedKey = {
      remoteJid: contextInfo.remoteJid || chatJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant || undefined,
    };
    const imageBuffer = await downloadMediaMessage(
      { key: quotedKey, message: quotedUnwrapped },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!imageBuffer || imageBuffer.length === 0) {
      throw new Error('Downloaded image buffer is empty.');
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-fulldp-'));
    const inPath = path.join(tempDir, 'input.img');
    const outPath = path.join(tempDir, 'output.jpg');
    await fs.writeFile(inPath, imageBuffer);

    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', inPath, '-filter_complex', FULLDP_FILTER, '-frames:v', '1', '-q:v', '2', outPath],
      { timeout: 30_000 }
    );

    const imgBuffer = await fs.readFile(outPath);

    // Primary: Direct WhatsApp IQ query (Levanter style)
    try {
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
    } catch (iqErr) {
      console.warn('[fulldp] IQ query failed, falling back to updateProfilePicture:', iqErr?.message || iqErr);
      await sock.updateProfilePicture(myJid, imgBuffer);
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
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'ephemeralMessage',
  'deviceSentMessage',
];

function extractViewOnceMedia(message, wasViewOnceWrapped = false, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 10) return null;

  for (const wrapper of UNWRAP_VIEW_ONCE_CONTAINERS) {
    const inner = message[wrapper]?.message;
    if (inner && typeof inner === 'object') {
      const nextWrapped = wasViewOnceWrapped || VIEW_ONCE_ONLY_WRAPPERS.has(wrapper);
      const found = extractViewOnceMedia(inner, nextWrapped, depth + 1);
      if (found) return found;
    }
  }

  if (message.imageMessage && (wasViewOnceWrapped || message.imageMessage.viewOnce === true)) {
    return { mediaType: 'image', mediaContent: message.imageMessage };
  }
  if (message.videoMessage && (wasViewOnceWrapped || message.videoMessage.viewOnce === true)) {
    return { mediaType: 'video', mediaContent: message.videoMessage };
  }
  if (message.audioMessage && (wasViewOnceWrapped || message.audioMessage.viewOnce === true)) {
    return { mediaType: 'audio', mediaContent: message.audioMessage };
  }
  return null;
}

async function sendUnlockedViewOnce(sock, targetJid, detected, captionText, quotedMsg = undefined) {
  const { mediaType, mediaContent } = detected;
  const stream = await downloadContentFromMessage(mediaContent, mediaType);
  const buffer = await streamToBuffer(stream);
  if (!buffer || buffer.length === 0) return false;

  const opts = quotedMsg ? { quoted: quotedMsg } : undefined;
  if (mediaType === 'image') {
    await sock.sendMessage(
      targetJid,
      {
        image: buffer,
        caption: captionText,
        mimetype: mediaContent?.mimetype || 'image/jpeg',
        viewOnce: false,
      },
      opts
    );
  } else if (mediaType === 'video') {
    await sock.sendMessage(
      targetJid,
      {
        video: buffer,
        caption: captionText,
        mimetype: mediaContent?.mimetype || 'video/mp4',
        viewOnce: false,
      },
      opts
    );
  } else {
    if (captionText) await sock.sendMessage(targetJid, { text: captionText }, opts);
    await sock.sendMessage(targetJid, {
      audio: buffer,
      mimetype: mediaContent?.mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(mediaContent?.ptt),
    });
  }
  return true;
}

async function handleViewOnceMessage(sock, msg) {
  if (!msg?.key || msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast') return;

  const logJid = getLogJid(sock);
  if (!logJid) return;

  const detected = extractViewOnceMedia(msg.message);
  if (!detected) return;

  const msgId = msg.key.id;
  if (msgId) {
    if (savedViewOnceIds.has(msgId)) return;
    savedViewOnceIds.add(msgId);
    if (savedViewOnceIds.size > 500) {
      savedViewOnceIds.delete(savedViewOnceIds.values().next().value);
    }
  }

  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(resolveSenderJid(msg));
  const chatLabel = await getChatLabel(sock, remoteJid);
  const originalCaption = detected.mediaContent?.caption?.trim();

  const captionLines = [
    '*Saved View-Once Media*',
    `From: ${senderName} (${senderNumber})`,
    `Chat: ${chatLabel}`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);

  try {
    const ok = await sendUnlockedViewOnce(sock, logJid, detected, captionLines.join('\n'));
    if (!ok && msgId) savedViewOnceIds.delete(msgId);
    if (ok) console.log(`[view-once] Saved ${detected.mediaType} from ${senderName} (${senderNumber})`);
  } catch (err) {
    if (msgId) savedViewOnceIds.delete(msgId);
    console.error(`[view-once] Failed from ${senderNumber}:`, err?.message || err);
  }
}

async function handleManualViewOnceCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedRaw = contextInfo?.quotedMessage;
  const detected = extractViewOnceMedia(quotedRaw);

  if (!detected) {
    await sock.sendMessage(
      chatJid,
      { text: `Please reply to a View-Once photo, video, or audio with ${COMMAND_PREFIX}vv.` },
      { quoted: msg }
    );
    return;
  }

  const targetJid = chatJid.endsWith('@g.us') ? chatJid : getLogJid(sock) || chatJid;
  const originalCaption = detected.mediaContent?.caption?.trim() || '';

  try {
    await sendUnlockedViewOnce(
      sock,
      targetJid,
      detected,
      originalCaption || 'Unlocked View-Once Media',
      targetJid === chatJid ? msg : undefined
    );
  } catch (err) {
    console.error('[vv] Failed:', err?.message || err);
    await sock
      .sendMessage(chatJid, { text: `Could not unlock View-Once media: ${err?.message || 'Error'}` }, { quoted: msg })
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 9. Anti-Delete & Anti-Edit Message Logger (Bounded 2,000 Map -> LOG_JID)
// ---------------------------------------------------------------------------
function cacheIncomingMessage(msg) {
  if (!msg?.key?.id || !msg?.key?.remoteJid) return;
  if (msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') return;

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

  while (messageCache.size > MAX_MESSAGE_CACHE) {
    messageCache.delete(messageCache.keys().next().value);
  }
}

async function recoverDeletedMessage(sock, targetKey) {
  if (!targetKey?.id || targetKey.fromMe) return;
  if (targetKey.remoteJid === 'status@broadcast') return;

  const logJid = getLogJid(sock);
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
  const senderNumber = formatJidNumber(cached.senderJid);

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
  const unwrapped = unwrapMessage(rawMessage) || rawMessage;

  const editedProto =
    unwrapped.editedMessage?.message?.protocolMessage ||
    rawMessage.editedMessage?.message?.protocolMessage ||
    (unwrapped.protocolMessage?.type === 14 || unwrapped.protocolMessage?.type === 'MESSAGE_EDIT'
      ? unwrapped.protocolMessage
      : null);

  if (editedProto && (editedProto.type === 14 || editedProto.type === 'MESSAGE_EDIT' || editedProto.editedMessage)) {
    const newInner = unwrapMessage(editedProto.editedMessage);
    const newText = extractText(newInner);
    const targetId = editedProto.key?.id || fallbackKey?.id;
    if (targetId && newText) {
      return { targetId, newText, remoteJid: editedProto.key?.remoteJid || fallbackKey?.remoteJid };
    }
  }

  return null;
}

async function handleEditedMessage(sock, rawMessage, msgKey, pushName) {
  if (!msgKey || msgKey.fromMe) return;
  const edit = extractEditPayload(rawMessage, msgKey);
  if (!edit) return;

  const logJid = getLogJid(sock);
  if (!logJid) return;

  const cached = messageCache.get(edit.targetId);
  const senderJid = cached?.senderJid || resolveSenderJid({ key: msgKey });
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderNorm = senderJid ? jidNormalizedUser(senderJid) : '';
  if (senderNorm && ((ownerJid && senderNorm === ownerJid) || (ownerLid && senderNorm === ownerLid))) {
    return;
  }

  const originalText = cached?.text || '(original message not in cache)';
  if (cached && cached.text === edit.newText) return;

  if (cached) {
    cached.text = edit.newText;
    cached.timestamp = Date.now();
  }

  const senderName = cached?.pushName || pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(senderJid);
  const chatLabel = await getChatLabel(sock, cached?.chatJid || edit.remoteJid || msgKey.remoteJid);

  const report = [
    '✏️ *Message Edited!*',
    `👤 *From:* ${senderName} (${senderNumber})`,
    `💬 *Chat:* ${chatLabel}`,
    '',
    '📜 *Original Message:*',
    originalText,
    '',
    '🆕 *Edited Message:*',
    edit.newText,
  ].join('\n');

  await sock.sendMessage(logJid, { text: report }).catch((err) => {
    console.error('[anti-edit] Failed:', err?.message || err);
  });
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
  return downloadMediaMessage(
    { key: quotedKey, message: quotedUnwrapped },
    'buffer',
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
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

async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const { dateStr, timeStr, dayStr } = getColomboParts(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const p = COMMAND_PREFIX;

  const menuText = [
    `╔════════════════════════════╗`,
    `║        BUNNY WA BOT        ║`,
    `╚════════════════════════════╝`,
    ``,
    `┌─〔 Bot Information 〕`,
    `│ • Date   : ${dateStr}`,
    `│ • Time   : ${timeStr}`,
    `│ • Day    : ${dayStr}`,
    `│ • RAM    : ${usedMb} MB / 512 MB`,
    `│ • Uptime : ${formatUptime(process.uptime())}`,
    `│ • Prefix : ${p}`,
    `└────────────────────────────`,
    ``,
    `┌─〔 General 〕`,
    `│ • ${p}menu / ${p}sm`,
    `│ • ${p}ping`,
    `│ • ${p}sys / ${p}status (owner)`,
    `│ • ${p}update (owner)`,
    `│ • ${p}session (owner)`,
    `└────────────────────────────`,
    ``,
    `┌─〔 Downloads (Poll Search & URL) 〕`,
    `│ • ${p}song / ${p}yta <query | YT URL>`,
    `│ • ${p}vdo / ${p}ytv <query | YT URL>`,
    `│ • ${p}fb <Facebook URL>`,
    `│ • ${p}ig / ${p}insta <Instagram URL>`,
    `│ • ${p}tiktok / ${p}tt <TikTok URL>`,
    `└────────────────────────────`,
    ``,
    `┌─〔 Media & Stickers 〕`,
    `│ • ${p}sticker / ${p}s (reply img/vid)`,
    `│ • ${p}take <packname> (reply sticker)`,
    `│ • ${p}toimg / ${p}photo (reply sticker)`,
    `│ • ${p}mp3 / ${p}tomp3 (reply vid/audio)`,
    `│ • ${p}vv (reply View-Once media)`,
    `│ • ${p}save (reply WhatsApp Status)`,
    `└────────────────────────────`,
    ``,
    `┌─〔 Profile & Group Tools 〕`,
    `│ • ${p}dp / ${p}pp <number | reply | @tag>`,
    `│ • ${p}fulldp / ${p}fullpp (reply image)`,
    `│ • ${p}jid (chat or replied user)`,
    `│ • ${p}tagall [text] (admin/owner)`,
    `│ • ${p}hidetag <text> (admin/owner)`,
    `│ • ${p}antilink on | off (admin/owner)`,
    `└────────────────────────────`,
    ``,
    `┌─〔 Active Background Savers 〕`,
    `│ • Auto Status Saver -> LOG_JID`,
    `│ • Auto View-Once Saver -> LOG_JID`,
    `│ • Anti-Delete & Anti-Edit -> LOG_JID`,
    `│ • Auto /tmp Cleanup (every 6h)`,
    `└────────────────────────────`,
  ].join('\n');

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

      // Check post-update restart confirmation (routed to LOG_JID)
      if (existsSync(RESTART_PENDING_FILE)) {
        try {
          const raw = await fs.readFile(RESTART_PENDING_FILE, 'utf8');
          const pending = JSON.parse(raw);
          await fs.rm(RESTART_PENDING_FILE, { force: true });
          const notifyTarget = logJid || pending?.logJid;
          if (notifyTarget) {
            await sock.sendMessage(notifyTarget, {
              text: '✅ *Bot Restarted Successfully!* Update is now live.',
            });
          }
        } catch (err) {
          console.error('[update] restart_pending.json error:', err?.message || err);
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

  // Listen on messages.update for Poll votes, Anti-Delete, Anti-Edit, and View-Once updates
  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      try {
        const key = item?.key;
        const update = item?.update;
        if (!key?.id) continue;

        if (Array.isArray(update?.pollUpdates) && update.pollUpdates.length > 0) {
          await handlePollVoteUpdate(sock, key, update.pollUpdates);
        }

        if (key.fromMe) continue;

        if (update?.message) {
          await handleEditedMessage(sock, update.message, key, update.pushName);
          await handleViewOnceMessage(sock, {
            key,
            message: update.message,
            pushName: update.pushName,
          });
        }

        if (update?.messageStubType === 68 || update?.message === null) {
          await recoverDeletedMessage(sock, key);
        }
      } catch (err) {
        console.error('[messages.update] error:', err?.message || err);
      }
    }
  });

  // Main listener: statuses, revocations, edits, view-once, cache, anti-link & commands
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;

      try {
        const remoteJid = msg.key.remoteJid;

        // 1. Auto Status Saver -> LOG_JID (with { quoted: msg } live tap-to-play)
        if (remoteJid === 'status@broadcast') {
          await handleStatusBroadcast(sock, msg);
          continue;
        }

        // 2. Anti-Delete (protocolMessage type 0 / REVOKE) & Anti-Edit (type 14 / editedMessage)
        const protocolMsg =
          msg.message.protocolMessage || unwrapMessage(msg.message)?.protocolMessage;
        if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE')) {
          if (!msg.key.fromMe) {
            await recoverDeletedMessage(sock, protocolMsg.key || msg.key);
          }
          continue;
        }
        if (
          msg.message.editedMessage ||
          (protocolMsg && (protocolMsg.type === 14 || protocolMsg.type === 'MESSAGE_EDIT'))
        ) {
          await handleEditedMessage(sock, msg.message, msg.key, msg.pushName);
          continue;
        }

        // 3. Auto View-Once Saver -> LOG_JID (all upsert types)
        await handleViewOnceMessage(sock, msg);

        // 4. Cache incoming non-self messages (capped at 2,000)
        cacheIncomingMessage(msg);

        // 5. Only run Anti-Link & commands on live 'notify' events
        if (type !== 'notify') continue;

        const text = extractText(unwrapMessage(msg.message));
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
          case 'session':
            await handleSessionCommand(sock, msg);
            break;
          case 'song':
          case 'yta':
            await handleYouTubeCommand(sock, msg, args, 'audio');
            break;
          case 'ytv':
            await handleYouTubeCommand(sock, msg, args, 'video');
            break;
          case 'vdo':
            if (!args && (await handleVideoNoteCommand(sock, msg))) break;
            await handleYouTubeCommand(sock, msg, args, 'video');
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
          case 'vv':
            await handleManualViewOnceCommand(sock, msg);
            break;
          case 'save':
            await handleSaveStatusCommand(sock, msg);
            break;
          case 'jid':
            await handleJidCommand(sock, msg);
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
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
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
