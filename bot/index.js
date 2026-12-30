import 'dotenv/config';
import express from 'express';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_NAME = 'Bunny WA Bot';
const PORT = Number(process.env.PORT) || 8000;
const AUTH_DIR_NAME = process.env.AUTH_DIR || 'auth_info';
const AUTH_DIR = path.resolve(AUTH_DIR_NAME);
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '.';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const LOG_JID = '94767694857@s.whatsapp.net';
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
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';

const MAX_VIDEO_BYTES = 60 * 1024 * 1024; // 60 MB safety limit
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB safety limit
const MAX_DELETED_CACHE = 1000;

const execFileAsync = promisify(execFile);
const logger = pino({ level: LOG_LEVEL });

// In-memory Anti-Delete cache keyed directly by msg.key.id (capped at 1000)
const messageCache = new Map();
const groupNameCache = new Map();
const savedViewOnceIds = new Set();

let activeSocket = null;
let isConnected = false;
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

// ---------------------------------------------------------------------------
// Express Server (24/7 Uptime for Colab / Render / UptimeRobot)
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
// General Message & Formatting Helpers
// ---------------------------------------------------------------------------

/**
 * Unwraps ephemeral, view-once, and document-caption wrapper messages.
 */
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 4 && current; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current;
}

/**
 * Extracts plain text or caption from supported incoming message types.
 */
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

/**
 * Extracts contextInfo from whichever message type carries a reply or mention.
 */
function extractContextInfo(message) {
  const unwrapped = unwrapMessage(message);
  if (!unwrapped) return null;
  return (
    unwrapped.extendedTextMessage?.contextInfo ||
    unwrapped.imageMessage?.contextInfo ||
    unwrapped.videoMessage?.contextInfo ||
    unwrapped.audioMessage?.contextInfo ||
    unwrapped.stickerMessage?.contextInfo ||
    null
  );
}

/**
 * Formats seconds into mm:ss or hh:mm:ss.
 */
function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * Formats process uptime into a readable string (e.g., 1d 2h 14m 05s).
 */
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

/**
 * Formats a date/time in Asia/Colombo timezone.
 */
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

/**
 * Returns Date, Time, and Day parts in Asia/Colombo timezone.
 */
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

/**
 * Normalizes phone numbers for WhatsApp JID lookup (Sri Lankan 07x... -> 947x...).
 */
function normalizePhoneNumber(rawInput) {
  const digits = String(rawInput || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 10) {
    return `94${digits.slice(1)}`;
  }
  return digits;
}

/**
 * Formats a WhatsApp JID as +<number> when possible.
 */
function formatJidNumber(jid) {
  if (!jid) return 'Unknown';
  const normalized = jidNormalizedUser(jid);
  if (normalized.endsWith('@s.whatsapp.net')) {
    return `+${normalized.replace('@s.whatsapp.net', '')}`;
  }
  return normalized;
}

/**
 * Resolves the sender JID for both private and group messages (LID-aware).
 */
function resolveSenderJid(msg) {
  const remoteJid = msg.key.remoteJid || '';
  if (remoteJid.endsWith('@g.us')) {
    return msg.key.participantAlt || msg.key.participant || '';
  }
  return msg.key.participantAlt || remoteJid;
}

/**
 * Checks whether a message was sent by the bot owner (fromMe, JID, or v7 LID).
 */
function isOwnerMessage(sock, msg) {
  if (msg.key?.fromMe) return true;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderRaw = resolveSenderJid(msg);
  const senderJid = senderRaw ? jidNormalizedUser(senderRaw) : '';
  if (!senderJid) return false;
  return Boolean((ownerJid && senderJid === ownerJid) || (ownerLid && senderJid === ownerLid));
}

/**
 * Resolves a human-readable group name (cached) or "Private Chat".
 */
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

/**
 * Downloads a remote media URL safely into a Buffer with size & timeout limits.
 */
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

/**
 * Safely validates http/https URLs.
 */
function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Self-Update Command (.update — Owner Only)
// ---------------------------------------------------------------------------
async function extractZipArchive(zipPath, destDir) {
  try {
    await execFileAsync('unzip', ['-oq', zipPath, '-d', destDir], { timeout: 60_000 });
    return;
  } catch {
    // Fall back to Python's stdlib zipfile module (available by default in Colab/Linux)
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
        topSegment === 'restart_pending.json'
      ) {
        return false;
      }
      return true;
    },
  });
}

async function handleUpdateCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;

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
    // 1. Check latest commit SHA on GitHub before downloading anything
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

    // 2. New update found — notify, save SHA & restart marker
    await sock.sendMessage(
      chatJid,
      {
        text: `🔄 *New Update Found!* Downloading and restarting...\n\nCommit: ${commitMessage}`,
      },
      { quoted: msg }
    );

    await fs.writeFile(LAST_COMMIT_FILE, latestSha, 'utf8');
    await fs.writeFile(RESTART_PENDING_FILE, JSON.stringify({ chatJid }), 'utf8');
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

    if (!res.ok) {
      throw new Error(`GitHub download failed (HTTP ${res.status}).`);
    }

    const zipBytes = Buffer.from(await res.arrayBuffer());
    if (zipBytes.length === 0) {
      throw new Error('Downloaded update archive was empty.');
    }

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

    // Copy updated files into cwd while preserving auth_info, last_commit.txt & restart_pending.json
    await copyUpdatedFiles(sourceDir, process.cwd());

    console.log(`[update] Copied files from ${sourceDir} into ${process.cwd()}`);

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
// Local yt-dlp Video Downloader Helper (.fb / .ig)
// ---------------------------------------------------------------------------
async function downloadVideoWithYtDlp(url) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-ytdlp-'));
  const outPath = path.join(tempDir, 'video.mp4');
  try {
    await execFileAsync(
      'yt-dlp',
      [
        '-f',
        'best[ext=mp4]/best',
        '--max-filesize',
        '50M',
        '--no-playlist',
        '-o',
        outPath,
        url,
      ],
      { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }
    );

    const buffer = await fs.readFile(outPath);
    if (!buffer || buffer.length === 0) {
      throw new Error('yt-dlp produced an empty MP4 file.');
    }
    if (buffer.length > MAX_VIDEO_BYTES) {
      throw new Error('Downloaded video exceeds the 60 MB WhatsApp limit.');
    }
    return buffer;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 2. Facebook Video Downloader (.fb) — Local yt-dlp + ryzendesu fallback
// ---------------------------------------------------------------------------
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
          const score = /hd|1080|720/.test(resLabel) ? 3 : 2;
          candidates.push({ url: u, score });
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
      if (isHttpUrl(u)) {
        candidates.push({ url: u, score });
      }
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

async function handleFacebookCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/(facebook\.com|fb\.watch|fb\.gg)/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please provide a valid public Facebook video or reel URL.\nExample: ${COMMAND_PREFIX}fb https://www.facebook.com/...`,
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  // Primary: Local yt-dlp binary
  try {
    const buffer = await downloadVideoWithYtDlp(trimmedUrl);
    await sock.sendMessage(
      chatJid,
      {
        video: buffer,
        mimetype: 'video/mp4',
        caption: 'Downloaded via Bunny Bot',
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    return;
  } catch (ytdlpErr) {
    console.warn('[fb] yt-dlp failed, falling back to API:', ytdlpErr?.message || ytdlpErr);
  }

  // Fallback: ryzendesu API
  try {
    const fallbackEndpoint = `https://api.ryzendesu.vip/api/downloader/fbdl?url=${encodeURIComponent(trimmedUrl)}`;
    const res = await fetch(fallbackEndpoint, {
      headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`Fallback API returned HTTP ${res.status}`);

    const json = await res.json();
    const videoUrl = extractFacebookVideoUrl(json);
    if (!videoUrl) {
      throw new Error('No downloadable MP4 URL found in fallback API response.');
    }

    const media = await fetchMediaWithLimit(videoUrl, MAX_VIDEO_BYTES, 60_000);
    if (!media) {
      throw new Error('Failed to fetch MP4 bytes from fallback URL (empty or > 60 MB).');
    }

    await sock.sendMessage(
      chatJid,
      {
        video: media.buffer,
        mimetype: 'video/mp4',
        caption: 'Downloaded via Bunny Bot',
      },
      { quoted: msg }
    );

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[fb] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: 'Could not download that Facebook video. Make sure the link is public and try again.',
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 3. Instagram Video / Reels Downloader (.ig / .insta) — Vercel API + yt-dlp fallback
// ---------------------------------------------------------------------------
async function handleInstagramCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/(instagram\.com|instagr\.am)/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please provide a valid Instagram post or reel URL.\nExample: ${COMMAND_PREFIX}ig https://www.instagram.com/reel/...`,
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  // Primary: btch-downloader-api-green Vercel API
  let apiError = null;
  try {
    const apiUrl = `https://btch-downloader-api-green.vercel.app/api/download/instagram?url=${encodeURIComponent(trimmedUrl)}`;
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`Instagram API returned HTTP ${res.status}`);

    const json = await res.json();
    if (!json?.success || !Array.isArray(json?.normalized?.media) || json.normalized.media.length === 0) {
      throw new Error('No downloadable media found in Instagram API response.');
    }

    let sentCount = 0;
    for (const item of json.normalized.media) {
      const mediaUrl = item?.url;
      if (!isHttpUrl(mediaUrl)) continue;

      const media = await fetchMediaWithLimit(mediaUrl, MAX_VIDEO_BYTES, 60_000);
      if (!media) continue;

      const hintType = String(item?.type || item?.mediaType || item?.mimetype || item?.mimeType || '').toLowerCase();
      const isVideo =
        hintType.includes('video') ||
        media.contentType.includes('video') ||
        /\.mp4(\?|$)/i.test(mediaUrl);

      const caption = sentCount === 0 ? 'Downloaded via Bunny Bot' : undefined;

      if (isVideo) {
        await sock.sendMessage(
          chatJid,
          {
            video: media.buffer,
            mimetype: 'video/mp4',
            caption,
          },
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

    if (sentCount === 0) {
      throw new Error('Failed to download any media items from Instagram API URLs.');
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    return;
  } catch (err) {
    apiError = err;
    console.warn('[ig] Vercel API failed, falling back to yt-dlp:', err?.message || err);
  }

  // Secondary fallback: Local yt-dlp binary
  try {
    const buffer = await downloadVideoWithYtDlp(trimmedUrl);
    await sock.sendMessage(
      chatJid,
      {
        video: buffer,
        mimetype: 'video/mp4',
        caption: 'Downloaded via Bunny Bot',
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (ytdlpErr) {
    console.error('[ig] Failed (API + yt-dlp):', apiError?.message || apiError, '|', ytdlpErr?.message || ytdlpErr);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: 'Could not download that Instagram post/reel. Make sure it is public and try again.',
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 4. TikTok Video Downloader (.tiktok / .tt) — No Watermark HD MP4
// ---------------------------------------------------------------------------
async function handleTikTokCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();

  if (!trimmedUrl || !/tiktok\.com/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please provide a valid TikTok video URL.\nExample: ${COMMAND_PREFIX}tiktok https://vt.tiktok.com/...`,
      },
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
    if (!res.ok) throw new Error(`TikTok API returned HTTP ${res.status}`);

    const payload = await res.json();
    const data = payload?.data;
    if (payload?.code !== 0 || !data) {
      throw new Error(payload?.msg || 'TikTok video could not be retrieved.');
    }

    let videoLink = data.hdplay || data.play || data.wmplay;
    if (!videoLink || typeof videoLink !== 'string') {
      throw new Error('No downloadable MP4 link found in API response.');
    }
    if (videoLink.startsWith('/')) {
      videoLink = `https://www.tikwm.com${videoLink}`;
    }

    const media = await fetchMediaWithLimit(videoLink, MAX_VIDEO_BYTES, 60_000);
    if (!media) {
      throw new Error('Failed to download TikTok MP4 (empty or exceeds 60 MB limit).');
    }

    const title = data.title?.trim() || 'TikTok Video';
    const authorName = data.author?.nickname || data.author?.unique_id || 'Unknown';
    const duration = data.duration ? formatDuration(data.duration) : null;
    const captionLines = [`*${title}*`, `Author: ${authorName}`];
    if (duration) captionLines.push(`Duration: ${duration}`);

    await sock.sendMessage(
      chatJid,
      {
        video: media.buffer,
        mimetype: 'video/mp4',
        caption: captionLines.join('\n'),
      },
      { quoted: msg }
    );

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tiktok] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: 'Could not download that TikTok video. Make sure the link is public and valid, then try again.',
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 5. Auto Status Saver (with Quoted Live Status Playback)
// ---------------------------------------------------------------------------
async function handleStatusBroadcast(sock, msg) {
  if (msg.key.fromMe) return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const rawParticipant = msg.key.participantAlt || msg.key.participant || '';
  const senderJid = rawParticipant ? jidNormalizedUser(rawParticipant) : '';

  if (senderJid && (senderJid === ownerJid || (ownerLid && senderJid === ownerLid))) {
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
  const caption = captionLines.join('\n');

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!buffer || buffer.length === 0) return;

    // Pass { quoted: msg } so tapping the native "Status" header plays the live status
    if (isImage) {
      await sock.sendMessage(
        LOG_JID,
        {
          image: buffer,
          caption,
          mimetype: mediaContent?.mimetype || 'image/jpeg',
        },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(
        LOG_JID,
        {
          video: buffer,
          caption,
          mimetype: mediaContent?.mimetype || 'video/mp4',
        },
        { quoted: msg }
      );
    }

    console.log(`[status] Saved ${isImage ? 'image' : 'video'} status from ${senderName} (${senderNumber}) to ${LOG_JID}`);
  } catch (err) {
    console.error(`[status] Failed from ${senderNumber}:`, err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 6. Friend Profile Picture Downloader (.dp / .pp)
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
        {
          text: `Please provide a valid phone number, reply to a user, or mention them.\nExample: ${COMMAND_PREFIX}dp 0771234567`,
        },
        { quoted: msg }
      );
      return;
    }
    targetJid = `${normalized}@s.whatsapp.net`;
    displayLabel = `+${normalized}`;
  } else {
    await sock.sendMessage(
      chatJid,
      {
        text: `Usage:\n• ${COMMAND_PREFIX}dp 0771234567\n• ${COMMAND_PREFIX}pp 94771234567\n• Or reply to / mention someone with ${COMMAND_PREFIX}dp`,
      },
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
            ? `No profile picture found for ${displayLabel} (it may be hidden by privacy settings or not set).`
            : `Could not fetch the profile picture for ${displayLabel}. Please try again later.`,
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 7. Full Image DP Setter without Cropping (.fulldp / .setdp) — ffmpeg 640x640
// ---------------------------------------------------------------------------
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
      {
        text: `Please reply to an image with ${COMMAND_PREFIX}fulldp (or ${COMMAND_PREFIX}setdp) to set your full uncropped DP.`,
      },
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

    try {
      await sock.updateProfilePicture(myJid, imgBuffer);
    } catch (bufErr) {
      console.warn('[fulldp] Buffer upload failed, trying { url: outPath }:', bufErr?.message || bufErr);
      await sock.updateProfilePicture(myJid, { url: outPath });
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    await sock.sendMessage(
      chatJid,
      { text: 'Profile picture updated with the full uncropped 640x640 image.' },
      { quoted: msg }
    );
    console.log(`[fulldp] Updated profile picture for ${myJid}`);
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
// 8. Round Video Note Converter (.vdo)
// ---------------------------------------------------------------------------
async function handleVideoNoteCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);

  if (!quotedUnwrapped?.videoMessage) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please reply to a video message with ${COMMAND_PREFIX}vdo to convert it into a circular Video Note.`,
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  try {
    const quotedKey = {
      remoteJid: contextInfo.remoteJid || chatJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant || undefined,
    };

    const videoBuffer = await downloadMediaMessage(
      { key: quotedKey, message: quotedUnwrapped },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );

    if (!videoBuffer || videoBuffer.length === 0) {
      throw new Error('Downloaded video buffer is empty.');
    }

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
    console.log('[vdo] Converted video to circular Video Note (ptv).');
  } catch (err) {
    console.error('[vdo] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not convert that video into a Video Note. Try a shorter MP4 clip.' },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 9. Anti-Delete Message Saver (Map keyed by msg.key.id, capped at 1000)
//    Listens to BOTH messages.upsert (protocolMessage) & messages.update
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
  if (messageCache.has(id)) {
    messageCache.delete(id);
  }

  messageCache.set(id, {
    rawMsg: msg,
    remoteJid: msg.key.remoteJid,
    senderJid: resolveSenderJid(msg),
    senderName: msg.pushName?.trim() || 'Unknown Contact',
    text,
    mediaType,
    mimetype: mediaContent?.mimetype || null,
    ptt: Boolean(mediaContent?.ptt),
    cachedAt: Date.now(),
  });

  // Auto-evict oldest entries once cache exceeds 1000 messages
  while (messageCache.size > MAX_DELETED_CACHE) {
    messageCache.delete(messageCache.keys().next().value);
  }
}

async function recoverDeletedMessage(sock, targetKey) {
  if (!targetKey?.id || targetKey.fromMe) return;
  if (targetKey.remoteJid === 'status@broadcast') return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const cached = messageCache.get(targetKey.id);
  if (!cached) return;

  // Delete immediately to deduplicate across messages.upsert & messages.update
  messageCache.delete(targetKey.id);

  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderNormalized = cached.senderJid ? jidNormalizedUser(cached.senderJid) : '';
  if (
    senderNormalized &&
    (senderNormalized === ownerJid || (ownerLid && senderNormalized === ownerLid))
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
          await sock.sendMessage(LOG_JID, {
            image: buffer,
            caption: cached.text ? `${header}\n\n${cached.text}` : header,
            mimetype: cached.mimetype || 'image/jpeg',
          });
        } else if (cached.mediaType === 'video') {
          await sock.sendMessage(LOG_JID, {
            video: buffer,
            caption: cached.text ? `${header}\n\n${cached.text}` : header,
            mimetype: cached.mimetype || 'video/mp4',
          });
        } else if (cached.mediaType === 'audio') {
          await sock.sendMessage(LOG_JID, { text: header });
          await sock.sendMessage(LOG_JID, {
            audio: buffer,
            mimetype: cached.mimetype || 'audio/ogg; codecs=opus',
            ptt: cached.ptt,
          });
        } else if (cached.mediaType === 'sticker') {
          await sock.sendMessage(LOG_JID, { text: header });
          await sock.sendMessage(LOG_JID, {
            sticker: buffer,
            mimetype: cached.mimetype || 'image/webp',
          });
        }
        console.log(`[anti-delete] Recovered ${cached.mediaType} from ${cached.senderName} in ${chatLabel} to ${LOG_JID}`);
        return;
      }
    }

    const body = cached.text
      ? `${header}\n\n${cached.text}`
      : `${header}\n\n[Deleted ${cached.mediaType || 'message'} could not be downloaded]`;

    await sock.sendMessage(LOG_JID, { text: body });
    console.log(`[anti-delete] Recovered text from ${cached.senderName} in ${chatLabel} to ${LOG_JID}`);
  } catch (err) {
    console.error('[anti-delete] Failed:', err?.message || err);
    await sock
      .sendMessage(LOG_JID, {
        text: cached.text
          ? `${header}\n\n${cached.text}`
          : `${header}\n\n[Deleted ${cached.mediaType || 'media'} could not be downloaded]`,
      })
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 10. Auto View-Once Saver (recursive unwrap + downloadContentFromMessage)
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

async function handleViewOnceMessage(sock, msg) {
  if (!msg?.key || msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast') return;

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

  const { mediaType, mediaContent } = detected;
  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(resolveSenderJid(msg));
  const chatLabel = await getChatLabel(sock, remoteJid);
  const originalCaption = mediaContent?.caption?.trim();

  const captionLines = [
    '*Saved View-Once Media*',
    `From: ${senderName} (${senderNumber})`,
    `Chat: ${chatLabel}`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);

  try {
    const stream = await downloadContentFromMessage(mediaContent, mediaType);
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);

    if (!buffer || buffer.length === 0) {
      if (msgId) savedViewOnceIds.delete(msgId);
      return;
    }

    if (mediaType === 'image') {
      await sock.sendMessage(LOG_JID, {
        image: buffer,
        caption: captionLines.join('\n'),
        mimetype: mediaContent?.mimetype || 'image/jpeg',
        viewOnce: false,
      });
    } else if (mediaType === 'video') {
      await sock.sendMessage(LOG_JID, {
        video: buffer,
        caption: captionLines.join('\n'),
        mimetype: mediaContent?.mimetype || 'video/mp4',
        viewOnce: false,
      });
    } else {
      await sock.sendMessage(LOG_JID, { text: captionLines.join('\n') });
      await sock.sendMessage(LOG_JID, {
        audio: buffer,
        mimetype: mediaContent?.mimetype || 'audio/ogg; codecs=opus',
        ptt: Boolean(mediaContent?.ptt),
      });
    }

    console.log(`[view-once] Saved ${mediaType} from ${senderName} (${senderNumber}) in ${chatLabel} to ${LOG_JID}`);
  } catch (err) {
    if (msgId) savedViewOnceIds.delete(msgId);
    console.error(`[view-once] Failed from ${senderNumber}:`, err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 11. Ping Command (.ping)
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
// 12. Stylish Text-Only Custom Menu (.menu / .sm)
// ---------------------------------------------------------------------------
async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const { dateStr, timeStr, dayStr } = getColomboParts(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const totalMb = (os.totalmem() / 1024 / 1024).toFixed(0);
  const p = COMMAND_PREFIX;

  const menuText = [
    `╔══════════════════════════╗`,
    `║       BUNNY WA BOT       ║`,
    `╚══════════════════════════╝`,
    ``,
    `┌─〔 Bot Information 〕`,
    `│ • Date   : ${dateStr}`,
    `│ • Time   : ${timeStr}`,
    `│ • Day    : ${dayStr}`,
    `│ • RAM    : ${usedMb} MB / ${totalMb} MB`,
    `│ • Uptime : ${formatUptime(process.uptime())}`,
    `│ • Prefix : ${p}`,
    `└──────────────────────────`,
    ``,
    `┌─〔 General 〕`,
    `│ • ${p}menu / ${p}sm`,
    `│ • ${p}ping`,
    `│ • ${p}update (owner only)`,
    `│ • ${p}session (owner only)`,
    `└──────────────────────────`,
    ``,
    `┌─〔 Media & Downloads 〕`,
    `│ • ${p}fb <Facebook URL>`,
    `│ • ${p}ig / ${p}insta <Instagram URL>`,
    `│ • ${p}tiktok / ${p}tt <TikTok URL>`,
    `│ • ${p}vdo (reply to a video)`,
    `└──────────────────────────`,
    ``,
    `┌─〔 Profile & Tools 〕`,
    `│ • ${p}dp / ${p}pp <number | reply | @tag>`,
    `│ • ${p}fulldp / ${p}setdp (reply to image)`,
    `└──────────────────────────`,
    ``,
    `┌─〔 Active Background Savers 〕`,
    `│ • Auto Status Saver (tap-to-play)`,
    `│ • Anti-Delete (1000 cache)`,
    `│ • Auto View-Once Saver`,
    `└──────────────────────────`,
  ].join('\n');

  await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// WhatsApp Connection (Baileys v7+ — Pairing Code or Terminal QR)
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

// ---------------------------------------------------------------------------
// Database-Free Session Persistence (SESSION_BASE64)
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
    // Validate JSON structure before persisting credentials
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

async function startBot() {
  if (isShuttingDown) return;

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
    getMessage: async (key) => messageCache.get(key?.id)?.rawMsg?.message || undefined,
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
      const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
      console.log(`[wa] ${BOT_NAME} connected as ${ownerJid || 'unknown'}`);

      if (ownerJid) {
        await sock
          .sendMessage(ownerJid, {
            text: [
              '🟢 *Bunny WA Bot Connected!*',
              'Server is active and ready.',
              `Time: ${formatColomboTimestamp(new Date())}`,
            ].join('\n'),
          })
          .catch((err) =>
            console.error('[wa] Failed to send online notification:', err?.message || err)
          );
      }

      // Check for post-update restart confirmation
      if (existsSync(RESTART_PENDING_FILE)) {
        try {
          const pendingRaw = await fs.readFile(RESTART_PENDING_FILE, 'utf8');
          const pending = JSON.parse(pendingRaw);
          await fs.rm(RESTART_PENDING_FILE, { force: true });
          if (pending?.chatJid) {
            await sock.sendMessage(pending.chatJid, {
              text: '✅ *Bot Restarted Successfully!* Update is now live.',
            });
          }
        } catch (err) {
          console.error('[update] Failed to process restart_pending.json:', err?.message || err);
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
        console.error(`[wa] Logged out (${reason}). Delete "${AUTH_DIR}" and restart to pair again.`);
        return;
      }

      console.warn(`[wa] Connection closed (${reason}).`);
      scheduleReconnect();
    }
  });

  // Anti-Delete & View-Once listener on messages.update
  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      try {
        const key = item?.key;
        const update = item?.update;
        if (!key?.id || key.fromMe) continue;
        if (update?.message) {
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

  // Main listener: statuses, view-once, revocations (protocolMessage), cache & commands
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;

      try {
        const remoteJid = msg.key.remoteJid;

        // 1. Auto Status Saver (with { quoted: msg } live tap-to-play)
        if (remoteJid === 'status@broadcast') {
          await handleStatusBroadcast(sock, msg);
          continue;
        }

        // 2. Anti-Delete listener #2: protocolMessage type === 0 / REVOKE
        const protocolMsg =
          msg.message.protocolMessage || unwrapMessage(msg.message)?.protocolMessage;
        if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE')) {
          if (!msg.key.fromMe) {
            await recoverDeletedMessage(sock, protocolMsg.key || msg.key);
          }
          continue;
        }

        // 3. Auto View-Once Saver (raw wrappers + unwrapped viewOnce: true check)
        await handleViewOnceMessage(sock, msg);

        // 4. Cache incoming non-self messages for Anti-Delete (keyed by msg.key.id, max 1000)
        cacheIncomingMessage(msg);

        // 5. Commands (only execute on live 'notify' events to avoid replaying synced history)
        if (type !== 'notify') continue;
        const text = extractText(unwrapMessage(msg.message));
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
          case 'update':
            await handleUpdateCommand(sock, msg);
            break;
          case 'session':
            await handleSessionCommand(sock, msg);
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
          case 'setdp':
            await handleFullDpCommand(sock, msg);
            break;
          case 'vdo':
            await handleVideoNoteCommand(sock, msg);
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

// Graceful shutdown for Colab / Docker / Render restarts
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
