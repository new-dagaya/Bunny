import { BotConfig, DeployChecklistItem, GeneratedFile } from '../types/botConfig';

function sanitizePackageName(value: string): string {
  const cleaned = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'bunny-wa-bot';
}

function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function sanitizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 3) : '.';
}

export function generatePackageJson(config: BotConfig): string {
  const pkgName = sanitizePackageName(config.packageName || config.botName);

  return JSON.stringify(
    {
      name: pkgName,
      version: '2.1.0',
      description: `${config.botName} — Production WhatsApp bot powered by @whiskeysockets/baileys v7+ (ESM) for Node.js 20+, Google Colab, Docker, and Render.`,
      type: 'module',
      main: 'index.js',
      engines: {
        node: '>=20.0.0',
      },
      scripts: {
        start: 'node index.js',
      },
      dependencies: {
        '@hapi/boom': '^10.0.1',
        '@whiskeysockets/baileys': '^7.3.1',
        dotenv: '^16.4.7',
        express: '^4.21.2',
        jimp: '0.22.12',
        pino: '^9.6.0',
        'qrcode-terminal': '^0.12.0',
      },
    },
    null,
    2
  );
}

export function generateIndexJs(config: BotConfig): string {
  const prefix = escapeSingleQuoted(sanitizePrefix(config.commandPrefix));
  const authFolder = escapeSingleQuoted(config.authFolder.trim() || 'auth_info');
  const healthMsg = escapeSingleQuoted(config.healthMessage.trim() || 'Bot is Running!');
  const botName = escapeSingleQuoted(config.botName.trim() || 'Bunny WA Bot');
  const statusHeader = escapeSingleQuoted(
    config.statusCaptionHeader.trim() || 'Saved Status Update'
  );

  const statusBlock = config.enableStatusSaver
    ? `
// ---------------------------------------------------------------------------
// 5. Auto Status Saver (with Quoted Live Status Playback)
// ---------------------------------------------------------------------------
async function handleStatusBroadcast(sock, msg) {
  ${config.ignoreSelfStatus ? 'if (msg.key.fromMe) return;' : '// Self-status filtering disabled by config'}

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const rawParticipant = msg.key.participantAlt || msg.key.participant || '';
  const senderJid = rawParticipant ? jidNormalizedUser(rawParticipant) : '';

  ${
    config.ignoreSelfStatus
      ? `if (senderJid && (senderJid === ownerJid || (ownerLid && senderJid === ownerLid))) {
    return;
  }`
      : ''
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
    '*${statusHeader}*',
    \`From: \${senderName}\`,
    \`Number: \${senderNumber}\`,
  ];
  if (originalCaption) captionLines.push('', originalCaption);
  const caption = captionLines.join('\\n');

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!buffer || buffer.length === 0) return;

    if (isImage) {
      await sock.sendMessage(
        ownerJid,
        { image: buffer, caption, mimetype: mediaContent?.mimetype || 'image/jpeg' },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(
        ownerJid,
        { video: buffer, caption, mimetype: mediaContent?.mimetype || 'video/mp4' },
        { quoted: msg }
      );
    }
    console.log(\`[status] Saved \${isImage ? 'image' : 'video'} status from \${senderName} (\${senderNumber})\`);
  } catch (err) {
    console.error(\`[status] Failed from \${senderNumber}:\`, err?.message || err);
  }
}`
    : '';

  return `import 'dotenv/config';
import express from 'express';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import Jimp from 'jimp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_NAME = '${botName}';
const PORT = Number(process.env.PORT) || ${config.port};
const AUTH_DIR_NAME = process.env.AUTH_DIR || '${authFolder}';
const AUTH_DIR = path.resolve(AUTH_DIR_NAME);
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '${prefix}';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\\D/g, '');
const LOG_LEVEL = process.env.LOG_LEVEL || '${config.logLevel}';
const TIMEZONE = 'Asia/Colombo';

const GITHUB_UPDATE_ZIP_URL =
  process.env.UPDATE_ZIP_URL ||
  'https://github.com/new-dagaya/Bunny/archive/refs/heads/main.zip';
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';

const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_DELETED_CACHE = 1000;

const execFileAsync = promisify(execFile);
const logger = pino({ level: LOG_LEVEL });
const messageCache = new Map();
const groupNameCache = new Map();

let activeSocket = null;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let isShuttingDown = false;
let isUpdating = false;

process.on('unhandledRejection', (reason) => console.error('[process] Unhandled rejection:', reason));
process.on('uncaughtException', (err) => console.error('[process] Uncaught exception:', err));

// ---------------------------------------------------------------------------
// Express Server (24/7 Uptime for Colab / Render / UptimeRobot)
// ---------------------------------------------------------------------------
const app = express();

app.get('/', (_req, res) => {
  res.status(200).send('${healthMsg}');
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
  console.log(\`[http] \${BOT_NAME} uptime server listening on port \${PORT}\`);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 4 && current; i += 1) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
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
    null
  );
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? \`\${h}:\${pad(m)}:\${pad(s)}\` : \`\${m}:\${pad(s)}\`;
}

function formatUptime(uptimeSeconds) {
  const total = Math.max(0, Math.floor(Number(uptimeSeconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts = [];
  if (days > 0) parts.push(\`\${days}d\`);
  if (hours > 0 || days > 0) parts.push(\`\${hours}h\`);
  parts.push(\`\${minutes}m\`, \`\${String(seconds).padStart(2, '0')}s\`);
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
  return {
    dateStr: new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, year: 'numeric', month: 'short', day: '2-digit' }).format(date),
    timeStr: new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }).format(date),
    dayStr: new Intl.DateTimeFormat('en-US', { timeZone: TIMEZONE, weekday: 'long' }).format(date),
  };
}

function normalizePhoneNumber(rawInput) {
  const digits = String(rawInput || '').replace(/\\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 10) return \`94\${digits.slice(1)}\`;
  return digits;
}

function formatJidNumber(jid) {
  if (!jid) return 'Unknown';
  const normalized = jidNormalizedUser(jid);
  return normalized.endsWith('@s.whatsapp.net') ? \`+\${normalized.replace('@s.whatsapp.net', '')}\` : normalized;
}

function resolveSenderJid(msg) {
  const remoteJid = msg.key.remoteJid || '';
  return remoteJid.endsWith('@g.us')
    ? msg.key.participantAlt || msg.key.participant || ''
    : msg.key.participantAlt || remoteJid;
}

function isOwnerMessage(sock, msg) {
  if (msg.key?.fromMe) return true;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderRaw = resolveSenderJid(msg);
  const senderJid = senderRaw ? jidNormalizedUser(senderRaw) : '';
  return Boolean(senderJid && ((ownerJid && senderJid === ownerJid) || (ownerLid && senderJid === ownerLid)));
}

async function getChatLabel(sock, remoteJid) {
  if (!remoteJid) return 'Unknown Chat';
  if (!remoteJid.endsWith('@g.us')) return 'Private Chat';
  if (groupNameCache.has(remoteJid)) return groupNameCache.get(remoteJid);
  try {
    const metadata = await sock.groupMetadata(remoteJid);
    const subject = metadata?.subject?.trim() || 'Group Chat';
    if (groupNameCache.size >= 200) groupNameCache.delete(groupNameCache.keys().next().value);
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

async function fetchMediaWithLimit(url, maxBytes = MAX_VIDEO_BYTES, timeoutMs = 60_000) {
  if (!isHttpUrl(url)) return null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': MOBILE_USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > maxBytes) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength === 0 || arr.byteLength > maxBytes) return null;
    return {
      buffer: Buffer.from(arr),
      contentType: (res.headers.get('content-type') || '').toLowerCase(),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. Self-Update Command (${prefix}update — Owner Only)
// ---------------------------------------------------------------------------
async function extractZipArchive(zipPath, destDir) {
  try {
    await execFileAsync('unzip', ['-oq', zipPath, '-d', destDir], { timeout: 60_000 });
    return;
  } catch {
    // Fallback to Python stdlib zipfile
  }
  await execFileAsync('python3', ['-m', 'zipfile', '-e', zipPath, destDir], { timeout: 60_000 });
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
      return !(
        topSegment === 'auth_info' ||
        topSegment === authBaseName ||
        topSegment === AUTH_DIR_NAME ||
        topSegment === 'node_modules' ||
        topSegment === '.env' ||
        topSegment === '.git'
      );
    },
  });
}

async function handleUpdateCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!isOwnerMessage(sock, msg)) {
    await sock.sendMessage(chatJid, { text: 'Only the bot owner can run the update command.' }, { quoted: msg });
    return;
  }
  if (isUpdating) {
    await sock.sendMessage(chatJid, { text: 'An update is already in progress. Please wait...' }, { quoted: msg });
    return;
  }

  isUpdating = true;
  let tempDir = null;
  try {
    await sock.sendMessage(chatJid, { text: '🔄 Updating bot from GitHub (\`new-dagaya/Bunny\`)...' }, { quoted: msg });
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bunny-update-'));
    const zipPath = path.join(tempDir, 'main.zip');
    const extractDir = path.join(tempDir, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });

    const res = await fetch(GITHUB_UPDATE_ZIP_URL, {
      headers: { 'User-Agent': MOBILE_USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(\`GitHub download failed (HTTP \${res.status}).\`);
    await fs.writeFile(zipPath, Buffer.from(await res.arrayBuffer()));
    await extractZipArchive(zipPath, extractDir);

    const entries = await fs.readdir(extractDir);
    const repoRoot = entries.find((e) => e === 'Bunny-main') || entries[0];
    if (!repoRoot) throw new Error('Extracted archive did not contain repository files.');

    const botSubDir = path.join(extractDir, repoRoot, 'bot');
    const sourceDir = existsSync(botSubDir) ? botSubDir : path.join(extractDir, repoRoot);

    await copyUpdatedFiles(sourceDir, process.cwd());
    await execFileAsync('npm', ['install', '--legacy-peer-deps'], {
      cwd: process.cwd(),
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });

    await sock.sendMessage(chatJid, { text: '✅ Update complete! Restarting bot now...' }, { quoted: msg });
    setTimeout(() => {
      try { activeSocket?.end?.(undefined); } catch {}
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    }, 800);
  } catch (err) {
    isUpdating = false;
    console.error('[update] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { text: \`❌ Update failed: \${err?.message || 'Unknown error'}\` }, { quoted: msg }).catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 2. Facebook Video Downloader (${prefix}fb)
// ---------------------------------------------------------------------------
function extractFacebookVideoUrl(payload) {
  const candidates = [];
  const data = payload?.data ?? payload;
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item === 'string' && isHttpUrl(item)) candidates.push({ url: item, score: 1 });
      else if (item && typeof item === 'object') {
        const u = item.url || item.download || item.link;
        if (isHttpUrl(u)) candidates.push({ url: u, score: /hd|1080|720/i.test(String(item.resolution || item.quality || '')) ? 3 : 2 });
      }
    }
  } else if (data && typeof data === 'object') {
    for (const [k, s] of [['hd', 4], ['hd_url', 4], ['url', 3], ['sd', 2], ['sd_url', 2], ['download', 2], ['video', 2]]) {
      if (isHttpUrl(data[k])) candidates.push({ url: data[k], score: s });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url || null;
}

async function handleFacebookCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();
  if (!trimmedUrl || !/(facebook\\.com|fb\\.watch|fb\\.gg)/i.test(trimmedUrl)) {
    await sock.sendMessage(chatJid, { text: \`Usage: \${COMMAND_PREFIX}fb <Facebook URL>\` }, { quoted: msg });
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  const endpoints = [
    \`https://api.siputzx.my.id/api/d/fb?url=\${encodeURIComponent(trimmedUrl)}\`,
    \`https://api.agatz.xyz/api/facebook?url=\${encodeURIComponent(trimmedUrl)}\`,
  ];
  let videoUrl = null;
  let title = '';
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, { headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT }, signal: AbortSignal.timeout(25_000) });
      if (!res.ok) continue;
      const json = await res.json();
      const found = extractFacebookVideoUrl(json);
      if (found) { videoUrl = found; title = String(json?.data?.title || json?.title || '').trim(); break; }
    } catch {}
  }

  try {
    if (!videoUrl) throw new Error('All Facebook APIs failed.');
    const media = await fetchMediaWithLimit(videoUrl, MAX_VIDEO_BYTES, 60_000);
    if (!media) throw new Error('Could not download MP4.');
    await sock.sendMessage(chatJid, { video: media.buffer, mimetype: 'video/mp4', caption: title || 'Facebook Video' }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[fb] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not download that Facebook video.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 3. Instagram Video / Reels Downloader (${prefix}ig / ${prefix}insta)
// ---------------------------------------------------------------------------
function extractInstagramItems(payload) {
  const data = payload?.data ?? payload;
  const rawList = Array.isArray(data) ? data : Array.isArray(data?.result) ? data.result : data && typeof data === 'object' ? [data] : [];
  const items = [];
  const seen = new Set();
  for (const entry of rawList) {
    const url = typeof entry === 'string' ? entry : entry?.url || entry?.download_url || entry?.video_url || entry?.image_url || entry?.link;
    const hintType = String(entry?.type || '').toLowerCase();
    if (isHttpUrl(url) && !seen.has(url)) { seen.add(url); items.push({ url, hintType }); }
  }
  return items;
}

async function handleInstagramCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();
  if (!trimmedUrl || !/(instagram\\.com|instagr\\.am)/i.test(trimmedUrl)) {
    await sock.sendMessage(chatJid, { text: \`Usage: \${COMMAND_PREFIX}ig <Instagram URL>\` }, { quoted: msg });
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});

  const endpoints = [
    \`https://api.siputzx.my.id/api/d/igdl?url=\${encodeURIComponent(trimmedUrl)}\`,
    \`https://api.agatz.xyz/api/instagram?url=\${encodeURIComponent(trimmedUrl)}\`,
  ];
  let items = [];
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, { headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT }, signal: AbortSignal.timeout(25_000) });
      if (!res.ok) continue;
      const found = extractInstagramItems(await res.json());
      if (found.length > 0) { items = found; break; }
    } catch {}
  }

  try {
    if (items.length === 0) throw new Error('All Instagram APIs failed.');
    let sent = 0;
    for (const item of items.slice(0, 5)) {
      const media = await fetchMediaWithLimit(item.url, MAX_VIDEO_BYTES, 60_000);
      if (!media) continue;
      const isVideo = media.contentType.includes('video') || item.hintType.includes('video') || /\\.mp4(\\?|$)/i.test(item.url);
      await sock.sendMessage(
        chatJid,
        isVideo
          ? { video: media.buffer, mimetype: 'video/mp4', caption: sent === 0 ? 'Instagram Video' : undefined }
          : { image: media.buffer, mimetype: media.contentType.startsWith('image/') ? media.contentType : 'image/jpeg', caption: sent === 0 ? 'Instagram Post' : undefined },
        { quoted: msg }
      );
      sent += 1;
    }
    if (sent === 0) throw new Error('No media downloaded.');
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[ig] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not download that Instagram post/reel.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 4. TikTok Video Downloader (${prefix}tiktok / ${prefix}tt)
// ---------------------------------------------------------------------------
async function handleTikTokCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();
  if (!trimmedUrl || !/tiktok\\.com/i.test(trimmedUrl)) {
    await sock.sendMessage(chatJid, { text: \`Usage: \${COMMAND_PREFIX}tiktok <TikTok URL>\` }, { quoted: msg });
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const apiUrl = new URL(TIKTOK_API_URL);
    apiUrl.searchParams.set('url', trimmedUrl);
    apiUrl.searchParams.set('hd', '1');
    const res = await fetch(apiUrl.toString(), { headers: { Accept: 'application/json', 'User-Agent': MOBILE_USER_AGENT }, signal: AbortSignal.timeout(25_000) });
    if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
    const payload = await res.json();
    const data = payload?.data;
    if (payload?.code !== 0 || !data) throw new Error(payload?.msg || 'Video unavailable.');
    let videoLink = data.hdplay || data.play || data.wmplay;
    if (videoLink?.startsWith('/')) videoLink = \`https://www.tikwm.com\${videoLink}\`;
    const media = await fetchMediaWithLimit(videoLink, MAX_VIDEO_BYTES, 60_000);
    if (!media) throw new Error('Failed to download TikTok MP4.');
    const caption = [\`*\${data.title?.trim() || 'TikTok Video'}*\`, \`Author: \${data.author?.nickname || data.author?.unique_id || 'Unknown'}\`, ...(data.duration ? [\`Duration: \${formatDuration(data.duration)}\`] : [])].join('\\n');
    await sock.sendMessage(chatJid, { video: media.buffer, mimetype: 'video/mp4', caption }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tiktok] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not download that TikTok video.' }, { quoted: msg }).catch(() => {});
  }
}
${statusBlock}

// ---------------------------------------------------------------------------
// 6. Friend Profile Picture Downloader (${prefix}dp / ${prefix}pp)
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
      await sock.sendMessage(chatJid, { text: \`Usage: \${COMMAND_PREFIX}dp 0771234567\` }, { quoted: msg });
      return;
    }
    targetJid = \`\${normalized}@s.whatsapp.net\`;
    displayLabel = \`+\${normalized}\`;
  } else {
    await sock.sendMessage(chatJid, { text: \`Usage: \${COMMAND_PREFIX}dp 0771234567 (or reply / @mention)\` }, { quoted: msg });
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
    if (!ppUrl) throw new Error('No DP URL.');
    const media = await fetchMediaWithLimit(ppUrl, MAX_IMAGE_BYTES, 10_000);
    await sock.sendMessage(chatJid, { image: media ? media.buffer : { url: ppUrl }, caption: displayLabel }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    const hidden = err?.data === 404 || err?.data === 401 || err?.output?.statusCode === 404 || err?.output?.statusCode === 401 || /not-authorized|item-not-found|404|401/i.test(String(err?.message || err));
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: hidden ? \`Profile picture for \${displayLabel} is hidden or not set.\` : \`Could not fetch DP for \${displayLabel}.\` }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 7. Full Image DP Setter (${prefix}fulldp / ${prefix}setdp) — Baileys v7+
// ---------------------------------------------------------------------------
async function createSquareBlurDp(inputBuffer, size = 640) {
  const source = await Jimp.read(inputBuffer);
  const bg = source.clone().cover(size, size).blur(20).brightness(-0.35);
  const fg = source.clone().scaleToFit(size, size);
  bg.composite(fg, Math.round((size - fg.bitmap.width) / 2), Math.round((size - fg.bitmap.height) / 2));
  return await bg.quality(90).getBufferAsync(Jimp.MIME_JPEG);
}

async function handleFullDpCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  if (!sock.user?.id) return;
  const ownerJid = jidNormalizedUser(sock.user.id);
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  if (!quotedUnwrapped?.imageMessage) {
    await sock.sendMessage(chatJid, { text: \`Reply to an image with \${COMMAND_PREFIX}fulldp (or \${COMMAND_PREFIX}setdp).\` }, { quoted: msg });
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const imageBuffer = await downloadMediaMessage(
      { key: { remoteJid: contextInfo.remoteJid || chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant || undefined }, message: quotedUnwrapped },
      'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }
    );
    const jpegBuffer = await createSquareBlurDp(imageBuffer, 640);
    await sock.updateProfilePicture(ownerJid, jpegBuffer);
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Profile picture updated with the full uncropped 640x640 image.' }, { quoted: msg });
  } catch (err) {
    console.error('[fulldp] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not update your profile picture.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 8. Round Video Note Converter (${prefix}vdo)
// ---------------------------------------------------------------------------
async function handleVideoNoteCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  if (!quotedUnwrapped?.videoMessage) {
    await sock.sendMessage(chatJid, { text: \`Reply to a video message with \${COMMAND_PREFIX}vdo.\` }, { quoted: msg });
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const videoBuffer = await downloadMediaMessage(
      { key: { remoteJid: contextInfo.remoteJid || chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant || undefined }, message: quotedUnwrapped },
      'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }
    );
    await sock.sendMessage(
      chatJid,
      { video: videoBuffer, ptv: true, mimetype: quotedUnwrapped.videoMessage.mimetype || 'video/mp4', contextInfo: { isForwarded: false, forwardingScore: 0 } },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[vdo] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not convert that video into a Video Note.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 9. Anti-Delete Saver (keyed by msg.key.id, capped at 1000)
// ---------------------------------------------------------------------------
function cacheIncomingMessage(msg) {
  if (!msg?.key?.id || !msg?.key?.remoteJid || msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') return;
  const unwrapped = unwrapMessage(msg.message);
  if (!unwrapped || unwrapped.protocolMessage || unwrapped.reactionMessage) return;

  let mediaType = null;
  let mediaContent = null;
  if (unwrapped.imageMessage) { mediaType = 'image'; mediaContent = unwrapped.imageMessage; }
  else if (unwrapped.videoMessage) { mediaType = 'video'; mediaContent = unwrapped.videoMessage; }
  else if (unwrapped.audioMessage) { mediaType = 'audio'; mediaContent = unwrapped.audioMessage; }
  else if (unwrapped.stickerMessage) { mediaType = 'sticker'; mediaContent = unwrapped.stickerMessage; }

  const text = extractText(unwrapped);
  if (!text && !mediaType) return;

  if (messageCache.has(msg.key.id)) messageCache.delete(msg.key.id);
  messageCache.set(msg.key.id, {
    rawMsg: msg,
    remoteJid: msg.key.remoteJid,
    senderJid: resolveSenderJid(msg),
    senderName: msg.pushName?.trim() || 'Unknown Contact',
    text,
    mediaType,
    mimetype: mediaContent?.mimetype || null,
    ptt: Boolean(mediaContent?.ptt),
  });
  while (messageCache.size > MAX_DELETED_CACHE) messageCache.delete(messageCache.keys().next().value);
}

async function recoverDeletedMessage(sock, targetKey) {
  if (!targetKey?.id || targetKey.fromMe || targetKey.remoteJid === 'status@broadcast') return;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const cached = messageCache.get(targetKey.id);
  if (!ownerJid || !cached) return;
  messageCache.delete(targetKey.id);

  const chatLabel = await getChatLabel(sock, cached.remoteJid || targetKey.remoteJid);
  const header = [
    '*Deleted Message Detected*',
    \`From: \${cached.senderName} (\${formatJidNumber(cached.senderJid)})\`,
    \`Chat: \${chatLabel}\`,
    \`Deleted At: \${formatColomboTimestamp(new Date())}\`,
  ].join('\\n');

  try {
    if (cached.mediaType) {
      const buffer = await downloadMediaMessage(cached.rawMsg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      if (buffer && buffer.length > 0) {
        if (cached.mediaType === 'image') await sock.sendMessage(ownerJid, { image: buffer, caption: cached.text ? \`\${header}\\n\\n\${cached.text}\` : header, mimetype: cached.mimetype || 'image/jpeg' });
        else if (cached.mediaType === 'video') await sock.sendMessage(ownerJid, { video: buffer, caption: cached.text ? \`\${header}\\n\\n\${cached.text}\` : header, mimetype: cached.mimetype || 'video/mp4' });
        else if (cached.mediaType === 'audio') { await sock.sendMessage(ownerJid, { text: header }); await sock.sendMessage(ownerJid, { audio: buffer, mimetype: cached.mimetype || 'audio/ogg; codecs=opus', ptt: cached.ptt }); }
        else if (cached.mediaType === 'sticker') { await sock.sendMessage(ownerJid, { text: header }); await sock.sendMessage(ownerJid, { sticker: buffer, mimetype: cached.mimetype || 'image/webp' }); }
        return;
      }
    }
    await sock.sendMessage(ownerJid, { text: cached.text ? \`\${header}\\n\\n\${cached.text}\` : \`\${header}\\n\\n[Deleted \${cached.mediaType || 'message'} unavailable]\` });
  } catch (err) {
    console.error('[anti-delete] Failed:', err?.message || err);
    await sock.sendMessage(ownerJid, { text: cached.text ? \`\${header}\\n\\n\${cached.text}\` : header }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 10. Auto View-Once Saver (raw msg.message inspected BEFORE unwrapping)
// ---------------------------------------------------------------------------
function detectRawViewOnce(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return null;
  const container = rawMessage.ephemeralMessage?.message || rawMessage;
  const wrapped =
    container.viewOnceMessage?.message ||
    container.viewOnceMessageV2?.message ||
    container.viewOnceMessageV2Extension?.message ||
    null;
  if (wrapped?.imageMessage) return { type: 'image', mediaContent: wrapped.imageMessage, message: wrapped };
  if (wrapped?.videoMessage) return { type: 'video', mediaContent: wrapped.videoMessage, message: wrapped };
  if (container.imageMessage?.viewOnce === true) return { type: 'image', mediaContent: container.imageMessage, message: container };
  if (container.videoMessage?.viewOnce === true) return { type: 'video', mediaContent: container.videoMessage, message: container };
  return null;
}

async function handleViewOnceMessage(sock, msg) {
  if (msg.key.fromMe || !msg.key.remoteJid || msg.key.remoteJid === 'status@broadcast') return;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const detected = detectRawViewOnce(msg.message);
  if (!ownerJid || !detected) return;

  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(resolveSenderJid(msg));
  const chatLabel = await getChatLabel(sock, msg.key.remoteJid);
  const originalCaption = detected.mediaContent?.caption?.trim();
  const lines = ['*Saved View-Once Media*', \`From: \${senderName} (\${senderNumber})\`, \`Chat: \${chatLabel}\`];
  if (originalCaption) lines.push('', originalCaption);

  try {
    const buffer = await downloadMediaMessage({ key: msg.key, message: detected.message }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    if (!buffer || buffer.length === 0) return;
    await sock.sendMessage(
      ownerJid,
      detected.type === 'image'
        ? { image: buffer, caption: lines.join('\\n'), mimetype: detected.mediaContent?.mimetype || 'image/jpeg', viewOnce: false }
        : { video: buffer, caption: lines.join('\\n'), mimetype: detected.mediaContent?.mimetype || 'video/mp4', viewOnce: false }
    );
  } catch (err) {
    console.error('[view-once] Failed:', err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 11. Ping & 12. Stylish Text-Only Menu (${prefix}menu / ${prefix}sm)
// ---------------------------------------------------------------------------
async function handlePingCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const start = Date.now();
  const sent = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg });
  const reply = \`Pong! ⚡ \${Date.now() - start}ms\\nUptime: \${formatUptime(process.uptime())}\`;
  try { await sock.sendMessage(chatJid, { text: reply, edit: sent.key }); }
  catch { await sock.sendMessage(chatJid, { text: reply }, { quoted: msg }); }
}

async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const { dateStr, timeStr, dayStr } = getColomboParts(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const totalMb = (os.totalmem() / 1024 / 1024).toFixed(0);
  const p = COMMAND_PREFIX;

  const menuText = [
    \`╔══════════════════════════╗\`,
    \`║       BUNNY WA BOT       ║\`,
    \`╚══════════════════════════╝\`,
    \`\`,
    \`┌─〔 Bot Information 〕\`,
    \`│ • Date   : \${dateStr}\`,
    \`│ • Time   : \${timeStr}\`,
    \`│ • Day    : \${dayStr}\`,
    \`│ • RAM    : \${usedMb} MB / \${totalMb} MB\`,
    \`│ • Uptime : \${formatUptime(process.uptime())}\`,
    \`│ • Prefix : \${p}\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 General 〕\`,
    \`│ • \${p}menu / \${p}sm\`,
    \`│ • \${p}ping\`,
    \`│ • \${p}update (owner only)\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Media & Downloads 〕\`,
    \`│ • \${p}fb <Facebook URL>\`,
    \`│ • \${p}ig / \${p}insta <Instagram URL>\`,
    \`│ • \${p}tiktok / \${p}tt <TikTok URL>\`,
    \`│ • \${p}vdo (reply to a video)\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Profile & Tools 〕\`,
    \`│ • \${p}dp / \${p}pp <number | reply | @tag>\`,
    \`│ • \${p}fulldp / \${p}setdp (reply to image)\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Active Background Savers 〕\`,
${config.enableStatusSaver ? `    \`│ • Auto Status Saver (tap-to-play)\`,\n` : ''}    \`│ • Anti-Delete (1000 cache)\`,
    \`│ • Auto View-Once Saver\`,
    \`└──────────────────────────\`,
  ].join('\\n');

  await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// WhatsApp Connection (Baileys v7+ — Pairing Code or Terminal QR)
// ---------------------------------------------------------------------------
function scheduleReconnect() {
  if (isShuttingDown || reconnectTimer) return;
  reconnectAttempts += 1;
  const delayMs = Math.min(15_000, 1500 * Math.pow(1.5, reconnectAttempts - 1));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch(() => scheduleReconnect());
  }, delayMs);
}

async function startBot() {
  if (isShuttingDown) return;
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try { version = (await fetchLatestBaileysVersion()).version; } catch {}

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

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) {
      if (PAIRING_PHONE && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(PAIRING_PHONE);
          console.log(\`[auth] Pairing Code for +\${PAIRING_PHONE}: \${code?.match(/.{1,4}/g)?.join('-') || code}\`);
        } catch (err) {
          pairingRequested = false;
          console.error('[auth] Pairing code failed:', err?.message || err);
        }
      } else if (!PAIRING_PHONE) {
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      isConnected = true;
      reconnectAttempts = 0;
      console.log(\`[wa] \${BOT_NAME} connected as \${sock.user?.id ? jidNormalizedUser(sock.user.id) : 'unknown'}\`);
    }
    if (connection === 'close') {
      isConnected = false;
      const code = lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error(\`[wa] Logged out. Delete "\${AUTH_DIR}" and restart to pair again.\`);
        return;
      }
      scheduleReconnect();
    }
  });

  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      try {
        if (!item?.key?.id || item.key.fromMe) continue;
        if (item.update?.messageStubType === 68 || item.update?.message === null) {
          await recoverDeletedMessage(sock, item.key);
        }
      } catch {}
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;
      try {
        const remoteJid = msg.key.remoteJid;
${config.enableStatusSaver ? `        if (remoteJid === 'status@broadcast') {\n          await handleStatusBroadcast(sock, msg);\n          continue;\n        }\n` : `        if (remoteJid === 'status@broadcast') continue;\n`}
        const protocolMsg = msg.message.protocolMessage || unwrapMessage(msg.message)?.protocolMessage;
        if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE')) {
          if (!msg.key.fromMe) await recoverDeletedMessage(sock, protocolMsg.key || msg.key);
          continue;
        }

        await handleViewOnceMessage(sock, msg);
        cacheIncomingMessage(msg);

        const text = extractText(unwrapMessage(msg.message));
        if (!text || !text.startsWith(COMMAND_PREFIX)) continue;
        const body = text.slice(COMMAND_PREFIX.length).trim();
        const spaceIndex = body.indexOf(' ');
        const command = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).toLowerCase();
        const args = spaceIndex === -1 ? '' : body.slice(spaceIndex + 1).trim();

        switch (command) {
          case 'menu': case 'sm': await handleMenuCommand(sock, msg); break;
          case 'ping': await handlePingCommand(sock, msg); break;
          case 'update': await handleUpdateCommand(sock, msg); break;
          case 'fb': await handleFacebookCommand(sock, msg, args); break;
          case 'ig': case 'insta': await handleInstagramCommand(sock, msg, args); break;
          case 'tiktok': case 'tt': await handleTikTokCommand(sock, msg, args); break;
          case 'dp': case 'pp': await handleProfilePicCommand(sock, msg, args); break;
          case 'fulldp': case 'setdp': await handleFullDpCommand(sock, msg); break;
          case 'vdo': await handleVideoNoteCommand(sock, msg); break;
          default: break;
        }
      } catch (err) {
        console.error('[messages] Error:', err?.message || err);
      }
    }
  });
}

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(\`[process] Received \${signal}, shutting down...\`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  try { activeSocket?.end?.(undefined); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startBot().catch((err) => {
  console.error('[wa] Fatal startup error:', err?.message || err);
  scheduleReconnect();
});
`;
}

export function generateDockerfile(config: BotConfig): string {
  const authFolder = config.authFolder.trim() || 'auth_info';
  return `# Production Docker image for Render / Cloud (Node 20 Slim)
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \\
    unzip \\
    python3 \\
    ca-certificates \\
    curl \\
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev --legacy-peer-deps

COPY . .

RUN mkdir -p /app/${authFolder}

ENV NODE_ENV=production
ENV PORT=${config.port}

EXPOSE ${config.port}

CMD ["node", "index.js"]
`;
}

export function generateDockerignore(config: BotConfig): string {
  const authFolder = config.authFolder.trim() || 'auth_info';
  return `node_modules
npm-debug.log*
.env
.env.*
!.env.example
${authFolder}
.git
.gitignore
README.md
`;
}

export function generateEnvExample(config: BotConfig): string {
  const phone = config.pairingPhoneHint.replace(/\D/g, '') || '15551234567';
  const prefix = sanitizePrefix(config.commandPrefix);
  const authFolder = config.authFolder.trim() || 'auth_info';
  return `# Optional: Phone number in international format (digits only, no + or spaces)
# Leave empty to print a QR code in terminal/logs instead.
PHONE_NUMBER=${phone}

# Server port (Render automatically injects PORT at runtime)
PORT=${config.port}

# Directory used to store WhatsApp session credentials
AUTH_DIR=${authFolder}

# Command prefix (default: ${prefix})
COMMAND_PREFIX=${prefix}

# Pino log level: silent | error | warn | info
LOG_LEVEL=${config.logLevel}

# Optional: Override GitHub self-update archive URL used by .update
# UPDATE_ZIP_URL=https://github.com/new-dagaya/Bunny/archive/refs/heads/main.zip

# Optional: TikTok no-watermark API endpoint (defaults to tikwm.com)
# TIKTOK_API_URL=https://www.tikwm.com/api/
`;
}

export function generateReadme(config: BotConfig): string {
  const prefix = sanitizePrefix(config.commandPrefix);
  const authFolder = config.authFolder.trim() || 'auth_info';

  return `# ${config.botName}

Production-ready Node.js 20+ WhatsApp Bot built with \`@whiskeysockets/baileys\` v7+ (ESM), Express, and \`jimp\`.

## Commands
- \`${prefix}menu\` / \`${prefix}sm\` — Stylish text-only command menu (\`Asia/Colombo\` date/time/day, RAM, uptime)
- \`${prefix}ping\` — Round-trip latency and uptime
- \`${prefix}update\` — Owner-only GitHub self-updater (\`new-dagaya/Bunny\`, preserves \`${authFolder}/\`)
- \`${prefix}fb <url>\` — Facebook video/reel downloader
- \`${prefix}ig\` / \`${prefix}insta <url>\` — Instagram reel/video/post downloader
- \`${prefix}tiktok\` / \`${prefix}tt <url>\` — Watermark-free TikTok HD downloader
- \`${prefix}dp\` / \`${prefix}pp <number | reply | @tag>\` — Friend DP downloader (\`07x\` → \`947x\`)
- \`${prefix}fulldp\` / \`${prefix}setdp\` — Full 640×640 uncropped blur-padded DP setter
- \`${prefix}vdo\` — Circular WhatsApp Video Note converter (\`ptv: true\`)

## Background Savers
- **Auto Status Saver** (\`{ quoted: msg }\` native tap-to-play status quote)
- **Anti-Delete Saver** (1000-entry Map keyed by \`msg.key.id\`, listens to both \`messages.upsert\` & \`messages.update\`)
- **Auto View-Once Saver** (inspects raw \`msg.message\` before unwrapping)
`;
}

export function generateAllFiles(config: BotConfig): GeneratedFile[] {
  return [
    {
      id: 'package.json',
      filename: 'package.json',
      language: 'json',
      summary: 'Lean ESM config for Baileys v7+, Express, jimp 0.22.12, Pino, and qrcode-terminal.',
      required: true,
      content: generatePackageJson(config),
    },
    {
      id: 'index.js',
      filename: 'index.js',
      language: 'javascript',
      summary: 'Complete Bunny WA Bot v2.1 runtime with .update, .fb, .ig, .tiktok, .dp, .fulldp, .vdo, savers, and .menu.',
      required: true,
      content: generateIndexJs(config),
    },
    {
      id: 'Dockerfile',
      filename: 'Dockerfile',
      language: 'dockerfile',
      summary: 'Slim node:20-bookworm-slim container with unzip and Python 3 for .update extraction.',
      required: true,
      content: generateDockerfile(config),
    },
    {
      id: '.dockerignore',
      filename: '.dockerignore',
      language: 'plaintext',
      summary: 'Keeps node_modules, local secrets, and auth credentials out of the Docker build context.',
      required: false,
      content: generateDockerignore(config),
    },
    {
      id: '.env.example',
      filename: '.env.example',
      language: 'plaintext',
      summary: 'Template env vars for PHONE_NUMBER, PORT, AUTH_DIR, UPDATE_ZIP_URL, and TIKTOK_API_URL.',
      required: false,
      content: generateEnvExample(config),
    },
    {
      id: 'README.md',
      filename: 'README.md',
      language: 'markdown',
      summary: 'Commands, background savers, and deployment overview.',
      required: false,
      content: generateReadme(config),
    },
  ];
}

export const DEPLOY_CHECKLIST: DeployChecklistItem[] = [
  {
    id: 'repo',
    title: 'Push project files to GitHub',
    detail:
      'Download the ZIP bundle (or copy package.json, index.js, Dockerfile, and .dockerignore) into a new private or public GitHub repository.',
  },
  {
    id: 'render-service',
    title: 'Create a Render Web Service with Docker',
    detail:
      'In the Render Dashboard, choose New → Web Service, connect your repository, and select Docker as the Runtime. Leave the Dockerfile path as ./Dockerfile.',
  },
  {
    id: 'env-vars',
    title: 'Set environment variables',
    detail:
      'Add PHONE_NUMBER using international format with digits only (no +, spaces, or dashes) to use Pairing Code login. Leave it unset if you prefer scanning a QR code in the logs.',
    tip: 'Example: 15551234567 or 94771234567',
  },
  {
    id: 'disk',
    title: 'Mount a persistent disk for auth_info (recommended)',
    detail:
      'Render free instances reset local files on restart or redeploy. If you upgrade to a Starter plan, mount a 1 GB Persistent Disk at /app/auth_info so you stay logged in permanently.',
  },
  {
    id: 'pair',
    title: 'Link your WhatsApp account',
    detail:
      'Open the service Logs tab right after the first build completes. Copy the 8-character pairing code (or scan the printed QR) in WhatsApp → Linked Devices → Link a Device.',
  },
  {
    id: 'uptimerobot',
    title: 'Add an UptimeRobot HTTP monitor',
    detail:
      'Create a free HTTP(s) monitor pointing at https://<your-app>.onrender.com/ with a 5-minute interval. The Express server responds "Bot is Running!" with HTTP 200.',
  },
];
