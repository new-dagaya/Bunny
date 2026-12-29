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

function sanitizeCommand(cmd: string): string {
  const cleaned = cmd.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned || 'song';
}

export function generatePackageJson(config: BotConfig): string {
  const pkgName = sanitizePackageName(config.packageName || config.botName);
  const deps: Record<string, string> = {
    '@hapi/boom': '^10.0.1',
    '@whiskeysockets/baileys': '^7.3.1',
    dotenv: '^16.4.7',
    express: '^4.21.2',
    jimp: '0.22.12',
    pino: '^9.6.0',
    'qrcode-terminal': '^0.12.0',
  };

  if (config.enableSongDownloader) {
    deps['youtubei.js'] = 'latest';
    deps['yt-search'] = '^2.12.1';
  }

  return JSON.stringify(
    {
      name: pkgName,
      version: '2.0.0',
      description: `${config.botName} — Production WhatsApp bot powered by @whiskeysockets/baileys for Google Colab, Docker, and Render.`,
      type: 'module',
      main: 'index.js',
      engines: {
        node: '>=20.0.0',
      },
      scripts: {
        start: 'node index.js',
      },
      dependencies: deps,
    },
    null,
    2
  );
}

export function generateIndexJs(config: BotConfig): string {
  const prefix = escapeSingleQuoted(sanitizePrefix(config.commandPrefix));
  const songCmd = sanitizeCommand(config.songCommand);
  const authFolder = escapeSingleQuoted(config.authFolder.trim() || 'auth_info');
  const healthMsg = escapeSingleQuoted(config.healthMessage.trim() || 'Bot is Running!');
  const botName = escapeSingleQuoted(config.botName.trim() || 'Bunny WA Bot');
  const statusHeader = escapeSingleQuoted(
    config.statusCaptionHeader.trim() || 'Saved Status Update'
  );
  const maxSeconds = Math.max(1, Math.min(60, Number(config.maxSongMinutes) || 15)) * 60;

  const songImports = config.enableSongDownloader
    ? `import ytSearch from 'yt-search';
import { Innertube, Utils } from 'youtubei.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';`
    : '';

  const songConstants = config.enableSongDownloader
    ? `const execFileAsync = promisify(execFile);
const SONG_COMMAND = '${songCmd}';
const AUDIO_QUALITY = '${config.audioQuality}';
const MAX_SONG_SECONDS = ${maxSeconds}; // ${Math.round(maxSeconds / 60)} minutes cap
const YT_EXTRACTOR_ARGS =
  process.env.YT_EXTRACTOR_ARGS || 'youtube:player_client=android,ios,mweb';
const YT_COOKIES_PATH = process.env.YT_COOKIES_PATH || path.resolve('cookies.txt');
const MP3_FALLBACK_API_URL = (process.env.MP3_FALLBACK_API_URL || '').trim();
let innertubeInstance = null;`
    : '';

  const statusBlock = config.enableStatusSaver
    ? `
// ---------------------------------------------------------------------------
// 1. Auto Status Saver (with Quoted Live Status Playback)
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

    // Pass { quoted: msg } so WhatsApp renders the native tap-to-play "Status" header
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
    console.error(\`[status] Failed to save status from \${senderNumber}:\`, err?.message || err);
  }
}`
    : '';

  const songBlock = config.enableSongDownloader
    ? `
// ---------------------------------------------------------------------------
// 2. YouTube Song Downloader (${prefix}${songCmd}) with Anti-Bot Bypass + Fallback
// ---------------------------------------------------------------------------
function extractYouTubeId(input) {
  try {
    const url = new URL(input.trim());
    const host = url.hostname.replace(/^www\\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      const vParam = url.searchParams.get('v');
      if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) return vParam;
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments[0] === 'shorts' || segments[0] === 'embed' || segments[0] === 'live') {
        const id = segments[1];
        return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function findYouTubeTrack(query) {
  const videoId = extractYouTubeId(query);
  if (videoId) {
    try {
      const direct = await ytSearch({ videoId });
      if (direct && direct.url) {
        return {
          title: direct.title || 'Unknown Title',
          url: direct.url,
          seconds: Number(direct.seconds) || 0,
          timestamp: direct.timestamp || formatDuration(direct.seconds),
          author: direct.author?.name || 'YouTube',
          thumbnail: direct.thumbnail || direct.image || null,
        };
      }
    } catch {
      // Fall through to text search
    }
  }
  const results = await ytSearch(query);
  const video = results?.videos?.[0];
  if (!video) return null;
  return {
    title: video.title || 'Unknown Title',
    url: video.url,
    seconds: Number(video.seconds) || 0,
    timestamp: video.timestamp || formatDuration(video.seconds),
    author: video.author?.name || 'YouTube',
    thumbnail: video.thumbnail || video.image || null,
  };
}

async function downloadMp3WithYtDlp(videoUrl, tempDir) {
  const outputTemplate = path.join(tempDir, 'track.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--geo-bypass',
    '--extractor-args',
    YT_EXTRACTOR_ARGS,
    '--user-agent',
    YT_USER_AGENT,
    '--add-header',
    'Accept-Language:en-US,en;q=0.9',
  ];
  if (YT_COOKIES_PATH && existsSync(YT_COOKIES_PATH)) {
    args.push('--cookies', YT_COOKIES_PATH);
  }
  args.push(
    '--extract-audio',
    '--audio-format',
    'mp3',
    '--audio-quality',
    AUDIO_QUALITY,
    '--max-filesize',
    '45M',
    '--output',
    outputTemplate,
    '--print',
    'after_move:filepath',
    videoUrl
  );
  const { stdout } = await execFileAsync('yt-dlp', args, {
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const producedPath = stdout
    .trim()
    .split(/\\r?\\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();
  if (!producedPath) {
    throw new Error('yt-dlp finished without returning an output file path.');
  }
  const buffer = await fs.readFile(producedPath);
  return { buffer, mimetype: 'audio/mpeg', ext: 'mp3', source: 'yt-dlp' };
}

async function getInnertubeClient() {
  if (!innertubeInstance) {
    innertubeInstance = await Innertube.create({
      generate_session_locally: true,
      retrieve_player: true,
    });
  }
  return innertubeInstance;
}

async function downloadWithInnertube(videoUrl, tempDir) {
  const videoId = extractYouTubeId(videoUrl);
  if (!videoId) throw new Error('Could not extract videoId for youtubei.js fallback.');
  const yt = await getInnertubeClient();
  const clients = ['ANDROID', 'IOS', 'TV_EMBEDDED'];
  let lastError = null;
  for (const client of clients) {
    const rawPath = path.join(tempDir, \`innertube_\${client.toLowerCase()}.m4a\`);
    try {
      const stream = await yt.download(videoId, {
        type: 'audio',
        quality: 'best',
        format: 'mp4',
        client,
      });
      const writeStream = createWriteStream(rawPath);
      let bytesWritten = 0;
      try {
        for await (const chunk of Utils.streamToIterable(stream)) {
          bytesWritten += chunk.byteLength || chunk.length || 0;
          if (bytesWritten > MAX_AUDIO_BYTES) throw new Error('Audio stream exceeded 45 MB limit.');
          if (!writeStream.write(chunk)) {
            await new Promise((resolve) => writeStream.once('drain', resolve));
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          writeStream.end((err) => (err ? reject(err) : resolve()));
        });
      }
      if (bytesWritten === 0) throw new Error(\`Empty stream from \${client}\`);
      const mp3Path = path.join(tempDir, \`innertube_\${client.toLowerCase()}.mp3\`);
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-i', rawPath, '-vn', '-ab', AUDIO_QUALITY, '-ar', '44100', '-f', 'mp3', mp3Path],
          { timeout: 90_000 }
        );
        return {
          buffer: await fs.readFile(mp3Path),
          mimetype: 'audio/mpeg',
          ext: 'mp3',
          source: \`youtubei.js (\${client})\`,
        };
      } catch {
        return {
          buffer: await fs.readFile(rawPath),
          mimetype: 'audio/mp4',
          ext: 'm4a',
          source: \`youtubei.js (\${client}, m4a)\`,
        };
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('All youtubei.js fallback clients failed.');
}

async function downloadWithFallbackApi(videoUrl) {
  if (!MP3_FALLBACK_API_URL) throw new Error('MP3_FALLBACK_API_URL is not configured.');
  const endpoint = new URL(MP3_FALLBACK_API_URL);
  let data = null;
  try {
    const postRes = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': YT_USER_AGENT },
      body: JSON.stringify({ url: videoUrl, downloadMode: 'audio', audioFormat: 'mp3' }),
      signal: AbortSignal.timeout(25_000),
    });
    if (postRes.ok) data = await postRes.json();
  } catch {
    // Fall back to GET
  }
  if (!data) {
    const getUrl = new URL(endpoint.toString());
    getUrl.searchParams.set('url', videoUrl);
    const getRes = await fetch(getUrl.toString(), {
      headers: { Accept: 'application/json', 'User-Agent': YT_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!getRes.ok) throw new Error(\`Fallback API HTTP \${getRes.status}\`);
    data = await getRes.json();
  }
  const downloadLink = data?.url || data?.downloadUrl || data?.download_url || data?.link || data?.mp3;
  if (typeof downloadLink !== 'string') throw new Error('Fallback API did not return an MP3 URL.');
  const buffer = await fetchBufferWithLimit(downloadLink, MAX_AUDIO_BYTES, 45_000);
  if (!buffer) throw new Error('Failed to fetch MP3 from fallback API.');
  return { buffer, mimetype: 'audio/mpeg', ext: 'mp3', source: 'fallback-api' };
}

async function downloadSongAudio(videoUrl, tempDir) {
  try {
    return await downloadMp3WithYtDlp(videoUrl, tempDir);
  } catch (err) {
    console.warn('[song] yt-dlp failed, switching to youtubei.js fallback:', err?.message || err);
  }
  try {
    return await downloadWithInnertube(videoUrl, tempDir);
  } catch (err) {
    console.warn('[song] youtubei.js fallback failed:', err?.message || err);
  }
  if (MP3_FALLBACK_API_URL) {
    return await downloadWithFallbackApi(videoUrl);
  }
  throw new Error('All download methods failed. Add cookies.txt or set MP3_FALLBACK_API_URL.');
}

async function handleSongCommand(sock, msg, query) {
  const chatJid = msg.key.remoteJid;
  if (!query) {
    await sock.sendMessage(
      chatJid,
      { text: \`Usage: \${COMMAND_PREFIX}\${SONG_COMMAND} <song name or YouTube URL>\` },
      { quoted: msg }
    );
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  let tempDir = null;
  try {
    const track = await findYouTubeTrack(query);
    if (!track) {
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
      await sock.sendMessage(chatJid, { text: \`No YouTube results found for "\${query}".\` }, { quoted: msg });
      return;
    }
    if (track.seconds > MAX_SONG_SECONDS) {
      await sock.sendMessage(chatJid, { react: { text: '⚠️', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        { text: \`"\${track.title}" (\${track.timestamp}) exceeds the \${Math.round(MAX_SONG_SECONDS / 60)}-minute limit.\` },
        { quoted: msg }
      );
      return;
    }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-song-'));
    const [audioResult, thumbnail] = await Promise.all([
      downloadSongAudio(track.url, tempDir),
      fetchBufferWithLimit(track.thumbnail, 8 * 1024 * 1024, 8000),
    ]);
    const caption = [
      \`*\${track.title}*\`,
      \`Channel: \${track.author}\`,
      \`Duration: \${track.timestamp}\`,
      \`Link: \${track.url}\`,
    ].join('\\n');
    if (thumbnail) {
      await sock.sendMessage(chatJid, { image: thumbnail, caption }, { quoted: msg });
    } else {
      await sock.sendMessage(chatJid, { text: caption }, { quoted: msg });
    }
    await sock.sendMessage(
      chatJid,
      {
        audio: audioResult.buffer,
        mimetype: audioResult.mimetype,
        fileName: \`\${sanitizeFileName(track.title)}.\${audioResult.ext}\`,
        ptt: false,
        contextInfo: {
          externalAdReply: {
            title: track.title.slice(0, 64),
            body: \`\${track.author} • \${track.timestamp}\`.slice(0, 64),
            mediaType: 2,
            thumbnail: thumbnail || undefined,
            sourceUrl: track.url,
          },
        },
      },
      { quoted: msg }
    );
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[song] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not download that song right now. Try again or configure cookies.txt / MP3_FALLBACK_API_URL.' },
        { quoted: msg }
      )
      .catch(() => {});
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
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
import path from 'node:path';
import os from 'node:os';
import Jimp from 'jimp';
${songImports ? `${songImports}\n` : ''}
// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_NAME = '${botName}';
const PORT = Number(process.env.PORT) || ${config.port};
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || '${authFolder}');
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '${prefix}';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\\D/g, '');
const LOG_LEVEL = process.env.LOG_LEVEL || '${config.logLevel}';
const TIMEZONE = 'Asia/Colombo';

const MAX_AUDIO_BYTES = 45 * 1024 * 1024;
const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const MAX_DELETED_CACHE = 1000;
const YT_USER_AGENT =
  process.env.YT_USER_AGENT ||
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';
${songConstants ? `${songConstants}\n` : ''}
const messageCache = new Map();
const groupNameCache = new Map();
const logger = pino({ level: LOG_LEVEL });

let activeSocket = null;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let isShuttingDown = false;

process.on('unhandledRejection', (reason) => console.error('[process] Unhandled rejection:', reason));
process.on('uncaughtException', (err) => console.error('[process] Uncaught exception:', err));

// ---------------------------------------------------------------------------
// Express Server (24/7 Uptime for Render / Colab / UptimeRobot)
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
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(\`[http] \${BOT_NAME} uptime server listening on port \${PORT}\`);
});

// ---------------------------------------------------------------------------
// Shared Helpers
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

function sanitizeFileName(name) {
  return (name || 'media').replace(/[<>:"/\\\\|?*\\x00-\\x1F]/g, '').replace(/\\s+/g, ' ').trim().slice(0, 80);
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

async function fetchBufferWithLimit(url, maxBytes = MAX_AUDIO_BYTES, timeoutMs = 15_000) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': YT_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > maxBytes) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
    return Buffer.from(buf);
  } catch {
    return null;
  }
}
${statusBlock}${songBlock}

// ---------------------------------------------------------------------------
// 3. TikTok Video Downloader (${prefix}tiktok / ${prefix}tt)
// ---------------------------------------------------------------------------
async function handleTikTokCommand(sock, msg, rawUrl) {
  const chatJid = msg.key.remoteJid;
  const trimmedUrl = (rawUrl || '').trim();
  if (!trimmedUrl || !/tiktok\\.com/i.test(trimmedUrl)) {
    await sock.sendMessage(
      chatJid,
      { text: \`Usage: \${COMMAND_PREFIX}tiktok <TikTok URL>\` },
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
      headers: { Accept: 'application/json', 'User-Agent': YT_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(\`TikTok API HTTP \${res.status}\`);
    const payload = await res.json();
    const data = payload?.data;
    if (payload?.code !== 0 || !data) throw new Error(payload?.msg || 'Video unavailable.');
    let videoLink = data.hdplay || data.play || data.wmplay;
    if (!videoLink || typeof videoLink !== 'string') throw new Error('No MP4 link found.');
    if (videoLink.startsWith('/')) videoLink = \`https://www.tikwm.com\${videoLink}\`;
    const videoBuffer = await fetchBufferWithLimit(videoLink, MAX_VIDEO_BYTES, 60_000);
    if (!videoBuffer) throw new Error('Failed to download TikTok MP4.');
    const caption = [
      \`*\${data.title?.trim() || 'TikTok Video'}*\`,
      \`Author: \${data.author?.nickname || data.author?.unique_id || 'Unknown'}\`,
      ...(data.duration ? [\`Duration: \${formatDuration(data.duration)}\`] : []),
    ].join('\\n');
    await sock.sendMessage(chatJid, { video: videoBuffer, mimetype: 'video/mp4', caption }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tiktok] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not download that TikTok video.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 4. Friend Profile Picture Downloader (${prefix}dp / ${prefix}pp)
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
    await sock.sendMessage(
      chatJid,
      { text: \`Usage: \${COMMAND_PREFIX}dp 0771234567 (or reply / mention a user)\` },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
    if (!ppUrl) throw new Error('No profile picture URL returned.');
    const buffer = await fetchBufferWithLimit(ppUrl, 10 * 1024 * 1024, 10_000);
    await sock.sendMessage(chatJid, { image: buffer || { url: ppUrl }, caption: displayLabel }, { quoted: msg });
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    const hidden =
      err?.data === 404 || err?.data === 401 ||
      err?.output?.statusCode === 404 || err?.output?.statusCode === 401 ||
      /not-authorized|item-not-found|404|401|no profile/i.test(String(err?.message || err));
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(
      chatJid,
      { text: hidden ? \`Profile picture for \${displayLabel} is hidden or not set.\` : \`Could not fetch DP for \${displayLabel}.\` },
      { quoted: msg }
    ).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 5. Full Image DP Setter (${prefix}fulldp / ${prefix}setdp)
// ---------------------------------------------------------------------------
async function createSquareBlurDp(inputBuffer, size = 640) {
  const source = await Jimp.read(inputBuffer);
  const bg = source.clone().cover(size, size).blur(20).brightness(-0.35);
  const fg = source.clone().scaleToFit(size, size);
  const offsetX = Math.round((size - fg.bitmap.width) / 2);
  const offsetY = Math.round((size - fg.bitmap.height) / 2);
  bg.composite(fg, offsetX, offsetY);
  return await bg.quality(90).getBufferAsync(Jimp.MIME_JPEG);
}

async function handleFullDpCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  if (!ownerJid || !quotedUnwrapped?.imageMessage) {
    await sock.sendMessage(
      chatJid,
      { text: \`Reply to an image with \${COMMAND_PREFIX}fulldp (or \${COMMAND_PREFIX}setdp).\` },
      { quoted: msg }
    );
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const imageBuffer = await downloadMediaMessage(
      { key: { remoteJid: chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant || undefined }, message: quotedUnwrapped },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    const processed = await createSquareBlurDp(imageBuffer, 640);
    await sock.updateProfilePicture(ownerJid, processed);
    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Profile picture updated with the full uncropped image.' }, { quoted: msg });
  } catch (err) {
    console.error('[fulldp] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not update your profile picture.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 6. Round Video Note Converter (${prefix}vdo)
// ---------------------------------------------------------------------------
async function handleVideoNoteCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedUnwrapped = unwrapMessage(contextInfo?.quotedMessage);
  if (!quotedUnwrapped?.videoMessage) {
    await sock.sendMessage(
      chatJid,
      { text: \`Reply to a video message with \${COMMAND_PREFIX}vdo.\` },
      { quoted: msg }
    );
    return;
  }
  await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
  try {
    const videoBuffer = await downloadMediaMessage(
      { key: { remoteJid: chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant || undefined }, message: quotedUnwrapped },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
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
    console.error('[vdo] Failed:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock.sendMessage(chatJid, { text: 'Could not convert that video into a Video Note.' }, { quoted: msg }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 7. Anti-Delete Message Saver (1000-entry FIFO Map cache)
// ---------------------------------------------------------------------------
function cacheIncomingMessage(msg) {
  if (!msg?.key?.id || !msg?.key?.remoteJid || msg.key.remoteJid === 'status@broadcast' || msg.key.fromMe) return;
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

  const key = \`\${msg.key.remoteJid}:\${msg.key.id}\`;
  if (messageCache.has(key)) messageCache.delete(key);
  messageCache.set(key, {
    rawMsg: msg,
    senderJid: resolveSenderJid(msg),
    senderName: msg.pushName?.trim() || 'Unknown Contact',
    text,
    mediaType,
    mimetype: mediaContent?.mimetype || null,
    ptt: Boolean(mediaContent?.ptt),
  });
  while (messageCache.size > MAX_DELETED_CACHE) {
    messageCache.delete(messageCache.keys().next().value);
  }
}

async function handleRevokedMessage(sock, msg, protocolMsg) {
  if (msg.key.fromMe) return;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const revokedKey = protocolMsg?.key;
  if (!ownerJid || !revokedKey?.id || revokedKey.fromMe) return;

  const targetRemoteJid = revokedKey.remoteJid || msg.key.remoteJid;
  if (!targetRemoteJid || targetRemoteJid === 'status@broadcast') return;

  const cacheKey = \`\${targetRemoteJid}:\${revokedKey.id}\`;
  const cached = messageCache.get(cacheKey);
  if (!cached) return;
  messageCache.delete(cacheKey);

  const chatLabel = await getChatLabel(sock, targetRemoteJid);
  const header = [
    '*Deleted Message Detected*',
    \`From: \${cached.senderName} (\${formatJidNumber(cached.senderJid)})\`,
    \`Chat: \${chatLabel}\`,
    \`Deleted At: \${formatColomboTimestamp(new Date())}\`,
  ].join('\\n');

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
          await sock.sendMessage(ownerJid, { image: buffer, caption: cached.text ? \`\${header}\\n\\n\${cached.text}\` : header, mimetype: cached.mimetype || 'image/jpeg' });
        } else if (cached.mediaType === 'video') {
          await sock.sendMessage(ownerJid, { video: buffer, caption: cached.text ? \`\${header}\\n\\n\${cached.text}\` : header, mimetype: cached.mimetype || 'video/mp4' });
        } else if (cached.mediaType === 'audio') {
          await sock.sendMessage(ownerJid, { text: header });
          await sock.sendMessage(ownerJid, { audio: buffer, mimetype: cached.mimetype || 'audio/ogg; codecs=opus', ptt: cached.ptt });
        } else if (cached.mediaType === 'sticker') {
          await sock.sendMessage(ownerJid, { text: header });
          await sock.sendMessage(ownerJid, { sticker: buffer, mimetype: cached.mimetype || 'image/webp' });
        }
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
// 8. Auto View-Once Saver
// ---------------------------------------------------------------------------
function extractViewOnceContent(rawMessage) {
  let current = rawMessage;
  let foundWrapper = false;
  for (let i = 0; i < 4 && current; i += 1) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) { foundWrapper = true; current = current.viewOnceMessage.message; }
    else if (current.viewOnceMessageV2?.message) { foundWrapper = true; current = current.viewOnceMessageV2.message; }
    else if (current.viewOnceMessageV2Extension?.message) { foundWrapper = true; current = current.viewOnceMessageV2Extension.message; }
    else break;
  }
  if (!current) return null;
  const isImage = Boolean(current.imageMessage);
  const isVideo = Boolean(current.videoMessage);
  if (!isImage && !isVideo) return null;
  const mediaContent = isImage ? current.imageMessage : current.videoMessage;
  if (!foundWrapper && !mediaContent?.viewOnce) return null;
  return { type: isImage ? 'image' : 'video', mediaContent, innerMessage: current };
}

async function handleViewOnceMessage(sock, msg) {
  if (msg.key.fromMe || !msg.key.remoteJid || msg.key.remoteJid === 'status@broadcast') return;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  const viewOnce = extractViewOnceContent(msg.message);
  if (!ownerJid || !viewOnce) return;

  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(resolveSenderJid(msg));
  const chatLabel = await getChatLabel(sock, msg.key.remoteJid);
  const originalCaption = viewOnce.mediaContent?.caption?.trim();
  const lines = ['*Saved View-Once Media*', \`From: \${senderName} (\${senderNumber})\`, \`Chat: \${chatLabel}\`];
  if (originalCaption) lines.push('', originalCaption);

  try {
    const buffer = await downloadMediaMessage(
      { key: msg.key, message: viewOnce.innerMessage },
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    if (!buffer || buffer.length === 0) return;
    if (viewOnce.type === 'image') {
      await sock.sendMessage(ownerJid, { image: buffer, caption: lines.join('\\n'), mimetype: viewOnce.mediaContent?.mimetype || 'image/jpeg', viewOnce: false });
    } else {
      await sock.sendMessage(ownerJid, { video: buffer, caption: lines.join('\\n'), mimetype: viewOnce.mediaContent?.mimetype || 'video/mp4', viewOnce: false });
    }
  } catch (err) {
    console.error('[view-once] Failed:', err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 9. Ping Command (${prefix}ping)
// ---------------------------------------------------------------------------
async function handlePingCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const start = Date.now();
  const sent = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg });
  const latency = Date.now() - start;
  const reply = \`Pong! ⚡ \${latency}ms\\nUptime: \${formatUptime(process.uptime())}\`;
  try {
    await sock.sendMessage(chatJid, { text: reply, edit: sent.key });
  } catch {
    await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
  }
}

// ---------------------------------------------------------------------------
// 10. Stylish Text-Only Custom Menu (${prefix}menu / ${prefix}sm)
// ---------------------------------------------------------------------------
async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const { dateStr, timeStr, dayStr } = getColomboParts(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const totalMb = (os.totalmem() / 1024 / 1024).toFixed(0);
  const p = COMMAND_PREFIX;

  const menuText = [
    \`╔══════════════════════════╗\`,
    \`║     \${BOT_NAME.toUpperCase()}         ║\`,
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
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Media & Downloads 〕\`,
${config.enableSongDownloader ? `    \`│ • \${p}${songCmd} <name or YouTube URL>\`,\n` : ''}    \`│ • \${p}tiktok / \${p}tt <TikTok URL>\`,
    \`│ • \${p}vdo (reply to a video)\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Profile & Tools 〕\`,
    \`│ • \${p}dp / \${p}pp <number | reply | @tag>\`,
    \`│ • \${p}fulldp / \${p}setdp (reply to image)\`,
    \`└──────────────────────────\`,
    \`\`,
    \`┌─〔 Active Background Savers 〕\`,
${config.enableStatusSaver ? `    \`│ • Auto Status Saver (tap-to-play)\`,\n` : ''}    \`│ • Anti-Delete Recovery (1000 cache)\`,
    \`│ • Auto View-Once Saver\`,
    \`└──────────────────────────\`,
  ].join('\\n');

  await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// WhatsApp Connection (Baileys v7 — Pairing Code or Terminal QR)
// ---------------------------------------------------------------------------
function scheduleReconnect() {
  if (isShuttingDown || reconnectTimer) return;
  reconnectAttempts += 1;
  const delayMs = Math.min(15_000, 1500 * Math.pow(1.5, reconnectAttempts - 1));
  console.log(\`[wa] Reconnecting in \${Math.round(delayMs / 1000)}s (attempt \${reconnectAttempts})...\`);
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
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    version = (await fetchLatestBaileysVersion()).version;
  } catch {
    console.warn('[wa] Using bundled WA Web version.');
  }

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });

  activeSocket = sock;
  let pairingRequested = false;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) {
      if (PAIRING_PHONE && !pairingRequested) {
        pairingRequested = true;
        try {
          const rawCode = await sock.requestPairingCode(PAIRING_PHONE);
          const formatted = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
          console.log('==============================================');
          console.log(\`[auth] Pairing Code for +\${PAIRING_PHONE}: \${formatted}\`);
          console.log('[auth] WhatsApp -> Linked Devices -> Link with phone number');
          console.log('==============================================');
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
      const statusCode =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error(\`[wa] Logged out. Delete "\${AUTH_DIR}" and restart to pair again.\`);
        return;
      }
      scheduleReconnect();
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
        if (protocolMsg && protocolMsg.type === 0) {
          await handleRevokedMessage(sock, msg, protocolMsg);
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
          case 'menu':
          case 'sm':
            await handleMenuCommand(sock, msg);
            break;
          case 'ping':
            await handlePingCommand(sock, msg);
            break;
${config.enableSongDownloader ? `          case SONG_COMMAND:\n            await handleSongCommand(sock, msg, args);\n            break;\n` : ''}          case 'tiktok':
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
  const denoBlock = config.includeDeno
    ? `# Install Deno binary so yt-dlp can solve YouTube JS signature challenges cleanly
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

`
    : '';

  return `# Production Docker image for Render (Debian Bookworm Slim + Node 20)
FROM node:20-bookworm-slim

# Install Python 3, pip, ffmpeg, and CA certificates required for yt-dlp & audio conversion
RUN apt-get update && apt-get install -y --no-install-recommends \\
    python3 \\
    python3-pip \\
    ffmpeg \\
    ca-certificates \\
    curl \\
    && rm -rf /var/lib/apt/lists/*

${denoBlock}# Install latest yt-dlp globally (safe inside isolated container)
RUN pip3 install --no-cache-dir --break-system-packages "yt-dlp[default]"

WORKDIR /app

# Install production Node.js dependencies first for better Docker layer caching
COPY package*.json ./
RUN npm install --omit=dev

# Copy bot source files
COPY . .

# Ensure session auth folder exists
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
# Leave empty to print a QR code in terminal/Render logs instead.
PHONE_NUMBER=${phone}

# Server port (Render automatically injects PORT at runtime)
PORT=${config.port}

# Directory used to store WhatsApp session credentials
AUTH_DIR=${authFolder}

# Command prefix (default: ${prefix})
COMMAND_PREFIX=${prefix}

# Pino log level: silent | error | warn | info
LOG_LEVEL=${config.logLevel}

# Optional: Customize yt-dlp YouTube player clients and mobile User-Agent
YT_EXTRACTOR_ARGS=youtube:player_client=android,ios,mweb
# YT_USER_AGENT=Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36

# Optional: Path to a Netscape-format cookies.txt file for stubborn cloud/Colab IP blocks
# YT_COOKIES_PATH=./cookies.txt

# Optional: Public or self-hosted YouTube-to-MP3 API endpoint (Cobalt-compatible POST or GET ?url=)
# MP3_FALLBACK_API_URL=https://your-cobalt-or-mp3-api.example.com/

# Optional: TikTok no-watermark API endpoint (defaults to tikwm.com)
# TIKTOK_API_URL=https://www.tikwm.com/api/
`;
}

export function generateReadme(config: BotConfig): string {
  const prefix = sanitizePrefix(config.commandPrefix);
  const songCmd = sanitizeCommand(config.songCommand);
  const authFolder = config.authFolder.trim() || 'auth_info';

  return `# ${config.botName}

Production-ready Node.js WhatsApp Bot built with \`@whiskeysockets/baileys\` v7, Express, \`jimp\`, \`yt-search\`, \`yt-dlp\`, \`youtubei.js\`, and \`ffmpeg\`.

## Features
- **Pairing Code / QR Auth** saved in \`${authFolder}/\`
- **24/7 Uptime Server** on port \`${config.port}\` (\`GET /\` → \`${config.healthMessage}\`)
- **Auto Status Saver** with native tap-to-play quoted status (\`{ quoted: msg }\`)
- **YouTube Song Downloader** (\`${prefix}${songCmd}\`) with mobile \`player_client\` + \`youtubei.js\` / API fallback
- **TikTok Downloader** (\`${prefix}tiktok\` / \`${prefix}tt\`) without watermark
- **Friend DP Downloader** (\`${prefix}dp\` / \`${prefix}pp\`) supporting numbers (\`077...\` → \`9477...\`), replies & mentions
- **Full Uncropped DP Setter** (\`${prefix}fulldp\` / \`${prefix}setdp\`) using \`jimp\` blur-pad square framing
- **Round Video Note Converter** (\`${prefix}vdo\`) using \`ptv: true\`
- **Anti-Delete Recovery** (1000-entry FIFO Map cache, \`Asia/Colombo\` timestamps)
- **Auto View-Once Saver** (forwards normal viewable media to owner)
- **Ping & Custom Text Menu** (\`${prefix}ping\`, \`${prefix}menu\` / \`${prefix}sm\`)
`;
}

export function generateAllFiles(config: BotConfig): GeneratedFile[] {
  return [
    {
      id: 'package.json',
      filename: 'package.json',
      language: 'json',
      summary: 'ESM module config and dependencies including Baileys v7, jimp 0.22.12, youtubei.js, and yt-search.',
      required: true,
      content: generatePackageJson(config),
    },
    {
      id: 'index.js',
      filename: 'index.js',
      language: 'javascript',
      summary: 'Complete Bunny WA Bot runtime with all 10 features, pairing/QR auth, and Express uptime server.',
      required: true,
      content: generateIndexJs(config),
    },
    {
      id: 'Dockerfile',
      filename: 'Dockerfile',
      language: 'dockerfile',
      summary: 'node:20-bookworm-slim image installing Python 3, ffmpeg, yt-dlp, and optional Deno.',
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
      summary: 'Template env vars for PHONE_NUMBER, PORT, yt-dlp args, cookies, fallback API, and TikTok API.',
      required: false,
      content: generateEnvExample(config),
    },
    {
      id: 'README.md',
      filename: 'README.md',
      language: 'markdown',
      summary: 'Overview of all 10 commands/savers and Render Docker deployment steps.',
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
