import 'dotenv/config';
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
import Jimp from 'jimp';
import ytSearch from 'yt-search';
import { Innertube, Utils } from 'youtubei.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import os from 'node:os';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_NAME = 'Bunny WA Bot';
const PORT = Number(process.env.PORT) || 3000;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || 'auth_info');
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '.';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
const TIMEZONE = 'Asia/Colombo';

const execFileAsync = promisify(execFile);
const AUDIO_QUALITY = '192K';
const MAX_SONG_SECONDS = 900; // 15 minutes cap
const MAX_AUDIO_BYTES = 45 * 1024 * 1024; // 45 MB safety limit
const MAX_VIDEO_BYTES = 60 * 1024 * 1024; // 60 MB safety limit
const MAX_DELETED_CACHE = 1000;

const YT_EXTRACTOR_ARGS =
  process.env.YT_EXTRACTOR_ARGS || 'youtube:player_client=android,ios,mweb';
const YT_USER_AGENT =
  process.env.YT_USER_AGENT ||
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';
const YT_COOKIES_PATH = process.env.YT_COOKIES_PATH || path.resolve('cookies.txt');
const MP3_FALLBACK_API_URL = (process.env.MP3_FALLBACK_API_URL || '').trim();
const TIKTOK_API_URL = process.env.TIKTOK_API_URL || 'https://www.tikwm.com/api/';

let innertubeInstance = null;
const messageCache = new Map();
const groupNameCache = new Map();

const logger = pino({ level: LOG_LEVEL });

let activeSocket = null;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let isShuttingDown = false;

// Prevent unexpected rejections/exceptions from crashing the Node process
process.on('unhandledRejection', (reason) => {
  console.error('[process] Unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] Uncaught exception:', err);
});

// ---------------------------------------------------------------------------
// Express Server (24/7 Uptime for Render / Colab / UptimeRobot)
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
 * Extracts contextInfo from whichever message type carries a reply/mention.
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
 * Formats process uptime into a human-friendly string (e.g., 1d 2h 14m 05s).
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
 * Returns formatted Date, Time, and Day parts in Asia/Colombo timezone.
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
 * Keeps downloaded media filenames clean and safe across clients.
 */
function sanitizeFileName(name) {
  return (name || 'media')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Normalizes phone numbers for WhatsApp JID lookup (converts Sri Lankan 07x... -> 947x...).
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
 * Downloads a remote image/thumbnail safely into a Buffer.
 */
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
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) return null;
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > maxBytes) return null;
    return Buffer.from(arrayBuffer);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. Auto Status Saver (with Quoted Live Status Playback)
// ---------------------------------------------------------------------------
async function handleStatusBroadcast(sock, msg) {
  // Ignore statuses posted by the bot owner itself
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

  // Ignore text statuses, reactions, and protocol notices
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
  if (originalCaption) {
    captionLines.push('', originalCaption);
  }
  const caption = captionLines.join('\n');

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
    );

    if (!buffer || buffer.length === 0) return;

    // Pass { quoted: msg } so WhatsApp renders the native tap-to-play "Status" header
    if (isImage) {
      await sock.sendMessage(
        ownerJid,
        {
          image: buffer,
          caption,
          mimetype: mediaContent?.mimetype || 'image/jpeg',
        },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(
        ownerJid,
        {
          video: buffer,
          caption,
          mimetype: mediaContent?.mimetype || 'video/mp4',
        },
        { quoted: msg }
      );
    }

    console.log(`[status] Saved ${isImage ? 'image' : 'video'} status from ${senderName} (${senderNumber})`);
  } catch (err) {
    console.error(`[status] Failed to save status from ${senderNumber}:`, err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 2. YouTube Song Downloader (.song) with Anti-Bot Bypass + Automatic Fallback
// ---------------------------------------------------------------------------
function extractYouTubeId(input) {
  try {
    const url = new URL(input.trim());
    const host = url.hostname.replace(/^www\./, '').toLowerCase();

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
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop();

  if (!producedPath) {
    throw new Error('yt-dlp finished without returning an output file path.');
  }

  const buffer = await fs.readFile(producedPath);
  return {
    buffer,
    mimetype: 'audio/mpeg',
    ext: 'mp3',
    source: 'yt-dlp',
  };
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
  if (!videoId) {
    throw new Error('Could not extract videoId for youtubei.js fallback.');
  }

  const yt = await getInnertubeClient();
  const clients = ['ANDROID', 'IOS', 'TV_EMBEDDED'];
  let lastError = null;

  for (const client of clients) {
    const rawPath = path.join(tempDir, `innertube_${client.toLowerCase()}.m4a`);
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
          if (bytesWritten > MAX_AUDIO_BYTES) {
            throw new Error('Audio stream exceeded 45 MB limit.');
          }
          if (!writeStream.write(chunk)) {
            await new Promise((resolve) => writeStream.once('drain', resolve));
          }
        }
      } finally {
        await new Promise((resolve, reject) => {
          writeStream.end((err) => (err ? reject(err) : resolve()));
        });
      }

      if (bytesWritten === 0) {
        throw new Error(`Empty audio stream returned by ${client} client.`);
      }

      const mp3Path = path.join(tempDir, `innertube_${client.toLowerCase()}.mp3`);
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-i', rawPath, '-vn', '-ab', AUDIO_QUALITY, '-ar', '44100', '-f', 'mp3', mp3Path],
          { timeout: 90_000 }
        );
        const mp3Buffer = await fs.readFile(mp3Path);
        return {
          buffer: mp3Buffer,
          mimetype: 'audio/mpeg',
          ext: 'mp3',
          source: `youtubei.js (${client})`,
        };
      } catch (ffmpegErr) {
        console.warn('[song] ffmpeg conversion failed, sending raw m4a:', ffmpegErr?.message || ffmpegErr);
        const rawBuffer = await fs.readFile(rawPath);
        return {
          buffer: rawBuffer,
          mimetype: 'audio/mp4',
          ext: 'm4a',
          source: `youtubei.js (${client}, m4a)`,
        };
      }
    } catch (err) {
      lastError = err;
      console.warn(`[song] youtubei.js ${client} client failed:`, err?.message || err);
    }
  }

  throw lastError || new Error('All youtubei.js fallback clients failed.');
}

async function downloadWithFallbackApi(videoUrl) {
  if (!MP3_FALLBACK_API_URL) {
    throw new Error('MP3_FALLBACK_API_URL is not configured.');
  }

  const endpoint = new URL(MP3_FALLBACK_API_URL);
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new Error('Invalid MP3_FALLBACK_API_URL protocol.');
  }

  let data = null;

  try {
    const postRes = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': YT_USER_AGENT,
      },
      body: JSON.stringify({
        url: videoUrl,
        downloadMode: 'audio',
        audioFormat: 'mp3',
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (postRes.ok) {
      data = await postRes.json();
    }
  } catch {
    // Fall through to GET request
  }

  if (!data) {
    const getUrl = new URL(endpoint.toString());
    getUrl.searchParams.set('url', videoUrl);
    const getRes = await fetch(getUrl.toString(), {
      headers: { Accept: 'application/json', 'User-Agent': YT_USER_AGENT },
      signal: AbortSignal.timeout(25_000),
    });
    if (!getRes.ok) {
      throw new Error(`Fallback API responded with HTTP ${getRes.status}`);
    }
    data = await getRes.json();
  }

  const downloadLink =
    data?.url || data?.downloadUrl || data?.download_url || data?.link || data?.mp3;

  if (typeof downloadLink !== 'string') {
    throw new Error('Fallback API did not return a downloadable MP3 link.');
  }

  const buffer = await fetchBufferWithLimit(downloadLink, MAX_AUDIO_BYTES, 45_000);
  if (!buffer) {
    throw new Error('Failed to fetch MP3 bytes from fallback API.');
  }

  return {
    buffer,
    mimetype: 'audio/mpeg',
    ext: 'mp3',
    source: 'fallback-api',
  };
}

async function downloadSongAudio(videoUrl, tempDir) {
  try {
    return await downloadMp3WithYtDlp(videoUrl, tempDir);
  } catch (ytDlpErr) {
    const message = ytDlpErr?.stderr || ytDlpErr?.message || String(ytDlpErr);
    const isBotCheck = /sign in to confirm|not a bot|403|bot/i.test(message);
    console.warn(
      `[song] yt-dlp failed${isBotCheck ? ' (bot check / IP block detected)' : ''}: ${String(
        message
      ).slice(0, 260)}`
    );
    console.log('[song] Switching to automatic fallback (youtubei.js)...');
  }

  try {
    return await downloadWithInnertube(videoUrl, tempDir);
  } catch (innertubeErr) {
    console.warn('[song] youtubei.js fallback failed:', innertubeErr?.message || innertubeErr);
  }

  if (MP3_FALLBACK_API_URL) {
    console.log('[song] Switching to MP3_FALLBACK_API_URL...');
    return await downloadWithFallbackApi(videoUrl);
  }

  throw new Error(
    'All download methods failed. Add a cookies.txt file (YT_COOKIES_PATH) or set MP3_FALLBACK_API_URL.'
  );
}

async function handleSongCommand(sock, msg, query) {
  const chatJid = msg.key.remoteJid;
  if (!query) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please provide a song name or YouTube URL.\nExample: ${COMMAND_PREFIX}song blinding lights`,
      },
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
      await sock.sendMessage(
        chatJid,
        { text: `No YouTube results found for "${query}".` },
        { quoted: msg }
      );
      return;
    }

    if (track.seconds > MAX_SONG_SECONDS) {
      await sock.sendMessage(chatJid, { react: { text: '⚠️', key: msg.key } }).catch(() => {});
      await sock.sendMessage(
        chatJid,
        {
          text: `"${track.title}" is ${track.timestamp}, which exceeds the ${Math.round(
            MAX_SONG_SECONDS / 60
          )}-minute limit.`,
        },
        { quoted: msg }
      );
      return;
    }

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-song-'));
    const [audioResult, thumbnail] = await Promise.all([
      downloadSongAudio(track.url, tempDir),
      fetchBufferWithLimit(track.thumbnail, 8 * 1024 * 1024, 8000),
    ]);

    console.log(`[song] Downloaded "${track.title}" via ${audioResult.source}`);

    const caption = [
      `*${track.title}*`,
      `Channel: ${track.author}`,
      `Duration: ${track.timestamp}`,
      `Link: ${track.url}`,
    ].join('\n');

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
        fileName: `${sanitizeFileName(track.title)}.${audioResult.ext}`,
        ptt: false,
        contextInfo: {
          externalAdReply: {
            title: track.title.slice(0, 64),
            body: `${track.author} • ${track.timestamp}`.slice(0, 64),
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
    console.error('[song] Failed to process request:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: 'Could not download that song right now (YouTube may be rate-limiting this server). Try again shortly or configure cookies.txt / MP3_FALLBACK_API_URL.',
        },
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
// 3. TikTok Video Downloader (.tiktok / .tt) — No Watermark HD MP4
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
      headers: {
        Accept: 'application/json',
        'User-Agent': YT_USER_AGENT,
      },
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      throw new Error(`TikTok API returned HTTP ${res.status}`);
    }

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

    const videoBuffer = await fetchBufferWithLimit(videoLink, MAX_VIDEO_BYTES, 60_000);
    if (!videoBuffer) {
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
        video: videoBuffer,
        mimetype: 'video/mp4',
        caption: captionLines.join('\n'),
      },
      { quoted: msg }
    );

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    console.error('[tiktok] Failed to download video:', err?.message || err);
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
// 4. Friend Profile Picture Downloader (.dp / .pp)
// ---------------------------------------------------------------------------
async function handleProfilePicCommand(sock, msg, rawArgs) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);

  let targetJid = '';
  let displayLabel = '';

  // Priority 1: Mentioned user
  if (contextInfo?.mentionedJid?.length) {
    targetJid = jidNormalizedUser(contextInfo.mentionedJid[0]);
    displayLabel = formatJidNumber(targetJid);
  }
  // Priority 2: Replied-to user
  else if (contextInfo?.participant && !rawArgs.trim()) {
    targetJid = jidNormalizedUser(contextInfo.participant);
    displayLabel = formatJidNumber(targetJid);
  }
  // Priority 3: Phone number argument (normalizes 07x... -> 947x...)
  else if (rawArgs.trim()) {
    const normalized = normalizePhoneNumber(rawArgs);
    if (!normalized || normalized.length < 9 || normalized.length > 15) {
      await sock.sendMessage(
        chatJid,
        {
          text: `Please provide a valid phone number, reply to a user, or mention them.\nExample: ${COMMAND_PREFIX}dp 0771234567 or ${COMMAND_PREFIX}pp 94771234567`,
        },
        { quoted: msg }
      );
      return;
    }
    targetJid = `${normalized}@s.whatsapp.net`;
    displayLabel = `+${normalized}`;
  }
  // Priority 4: Fallback usage help
  else {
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
    if (!ppUrl) {
      throw new Error('No profile picture URL returned.');
    }

    const buffer = await fetchBufferWithLimit(ppUrl, 10 * 1024 * 1024, 10_000);
    if (buffer) {
      await sock.sendMessage(chatJid, { image: buffer, caption: displayLabel }, { quoted: msg });
    } else {
      await sock.sendMessage(chatJid, { image: { url: ppUrl }, caption: displayLabel }, { quoted: msg });
    }

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
  } catch (err) {
    const errMsg = String(err?.message || err);
    const isHiddenOrMissing =
      err?.data === 404 ||
      err?.data === 401 ||
      err?.output?.statusCode === 404 ||
      err?.output?.statusCode === 401 ||
      /not-authorized|item-not-found|404|401|no profile/i.test(errMsg);

    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        {
          text: isHiddenOrMissing
            ? `No profile picture found for ${displayLabel} (it may be hidden by privacy settings or not set).`
            : `Could not fetch the profile picture for ${displayLabel}. Please try again later.`,
        },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 5. Full Image DP Setter without Cropping (.fulldp / .setdp)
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
  if (!ownerJid) return;

  const contextInfo = extractContextInfo(msg.message);
  const quotedRaw = contextInfo?.quotedMessage;
  const quotedUnwrapped = unwrapMessage(quotedRaw);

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

  try {
    const quotedKey = {
      remoteJid: chatJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant || undefined,
    };

    const imageBuffer = await downloadMediaMessage(
      { key: quotedKey, message: quotedUnwrapped },
      'buffer',
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
    );

    if (!imageBuffer || imageBuffer.length === 0) {
      throw new Error('Downloaded image buffer is empty.');
    }

    const processedBuffer = await createSquareBlurDp(imageBuffer, 640);
    await sock.updateProfilePicture(ownerJid, processedBuffer);

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    await sock.sendMessage(
      chatJid,
      { text: 'Profile picture updated with the full uncropped image.' },
      { quoted: msg }
    );
    console.log('[fulldp] Owner profile picture updated successfully.');
  } catch (err) {
    console.error('[fulldp] Failed to set profile picture:', err?.message || err);
    await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } }).catch(() => {});
    await sock
      .sendMessage(
        chatJid,
        { text: 'Could not update your profile picture right now. Please try another image.' },
        { quoted: msg }
      )
      .catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 6. Round Video Note Converter (.vdo)
// ---------------------------------------------------------------------------
async function handleVideoNoteCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const contextInfo = extractContextInfo(msg.message);
  const quotedRaw = contextInfo?.quotedMessage;
  const quotedUnwrapped = unwrapMessage(quotedRaw);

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
      remoteJid: chatJid,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant || undefined,
    };

    const videoBuffer = await downloadMediaMessage(
      { key: quotedKey, message: quotedUnwrapped },
      'buffer',
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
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
        contextInfo: {
          isForwarded: false,
          forwardingScore: 0,
        },
      },
      { quoted: msg }
    );

    await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } }).catch(() => {});
    console.log('[vdo] Converted video to circular Video Note (ptv).');
  } catch (err) {
    console.error('[vdo] Failed to convert video note:', err?.message || err);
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
// 7. Anti-Delete Message Saver (1000-entry FIFO Map cache)
// ---------------------------------------------------------------------------
function buildCacheKey(remoteJid, id) {
  return `${remoteJid}:${id}`;
}

function cacheIncomingMessage(msg) {
  if (!msg?.key?.id || !msg?.key?.remoteJid) return;
  const remoteJid = msg.key.remoteJid;
  if (remoteJid === 'status@broadcast' || msg.key.fromMe) return;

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

  const key = buildCacheKey(remoteJid, msg.key.id);
  if (messageCache.has(key)) {
    messageCache.delete(key);
  }
  messageCache.set(key, {
    key: msg.key,
    rawMsg: msg,
    remoteJid,
    senderJid: resolveSenderJid(msg),
    senderName: msg.pushName?.trim() || 'Unknown Contact',
    text,
    mediaType,
    mimetype: mediaContent?.mimetype || null,
    ptt: Boolean(mediaContent?.ptt),
    cachedAt: Date.now(),
  });

  // Auto-cleanup oldest entries once cache exceeds 1000 messages
  while (messageCache.size > MAX_DELETED_CACHE) {
    const oldestKey = messageCache.keys().next().value;
    messageCache.delete(oldestKey);
  }
}

async function handleRevokedMessage(sock, msg, protocolMsg) {
  if (msg.key.fromMe) return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const revokedKey = protocolMsg?.key;
  if (!revokedKey?.id || revokedKey.fromMe) return;

  const targetRemoteJid = revokedKey.remoteJid || msg.key.remoteJid;
  if (!targetRemoteJid || targetRemoteJid === 'status@broadcast') return;

  const cacheKey = buildCacheKey(targetRemoteJid, revokedKey.id);
  const cached = messageCache.get(cacheKey);
  if (!cached) return;

  messageCache.delete(cacheKey);

  const ownerLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
  const senderNormalized = cached.senderJid ? jidNormalizedUser(cached.senderJid) : '';
  if (
    senderNormalized &&
    (senderNormalized === ownerJid || (ownerLid && senderNormalized === ownerLid))
  ) {
    return;
  }

  const chatLabel = await getChatLabel(sock, targetRemoteJid);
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
        {
          logger,
          reuploadRequest: sock.updateMediaMessage,
        }
      );

      if (buffer && buffer.length > 0) {
        if (cached.mediaType === 'image') {
          const caption = cached.text ? `${header}\n\n${cached.text}` : header;
          await sock.sendMessage(ownerJid, {
            image: buffer,
            caption,
            mimetype: cached.mimetype || 'image/jpeg',
          });
        } else if (cached.mediaType === 'video') {
          const caption = cached.text ? `${header}\n\n${cached.text}` : header;
          await sock.sendMessage(ownerJid, {
            video: buffer,
            caption,
            mimetype: cached.mimetype || 'video/mp4',
          });
        } else if (cached.mediaType === 'audio') {
          await sock.sendMessage(ownerJid, { text: header });
          await sock.sendMessage(ownerJid, {
            audio: buffer,
            mimetype: cached.mimetype || 'audio/ogg; codecs=opus',
            ptt: cached.ptt,
          });
        } else if (cached.mediaType === 'sticker') {
          await sock.sendMessage(ownerJid, { text: header });
          await sock.sendMessage(ownerJid, {
            sticker: buffer,
            mimetype: cached.mimetype || 'image/webp',
          });
        }
        console.log(`[anti-delete] Recovered ${cached.mediaType} from ${cached.senderName} in ${chatLabel}`);
        return;
      }
    }

    const body = cached.text
      ? `${header}\n\n${cached.text}`
      : `${header}\n\n[Deleted ${cached.mediaType || 'message'} could not be downloaded]`;

    await sock.sendMessage(ownerJid, { text: body });
    console.log(`[anti-delete] Recovered text message from ${cached.senderName} in ${chatLabel}`);
  } catch (err) {
    console.error('[anti-delete] Failed to recover deleted message:', err?.message || err);
    const notice = cached.text
      ? `${header}\n\n${cached.text}`
      : `${header}\n\n[Deleted ${cached.mediaType || 'media'} could not be downloaded from WhatsApp]`;
    await sock.sendMessage(ownerJid, { text: notice }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 8. Auto View-Once Saver
// ---------------------------------------------------------------------------
function extractViewOnceContent(rawMessage) {
  let current = rawMessage;
  let foundWrapper = false;

  for (let i = 0; i < 4 && current; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      foundWrapper = true;
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      foundWrapper = true;
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      foundWrapper = true;
      current = current.viewOnceMessageV2Extension.message;
    } else {
      break;
    }
  }

  if (!current) return null;

  const isImage = Boolean(current.imageMessage);
  const isVideo = Boolean(current.videoMessage);
  if (!isImage && !isVideo) return null;

  const mediaContent = isImage ? current.imageMessage : current.videoMessage;
  if (!foundWrapper && !mediaContent?.viewOnce) return null;

  return {
    type: isImage ? 'image' : 'video',
    mediaContent,
    innerMessage: current,
  };
}

async function handleViewOnceMessage(sock, msg) {
  if (msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast') return;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
  if (!ownerJid) return;

  const viewOnce = extractViewOnceContent(msg.message);
  if (!viewOnce) return;

  const senderJid = resolveSenderJid(msg);
  const senderName = msg.pushName?.trim() || 'Unknown Contact';
  const senderNumber = formatJidNumber(senderJid);
  const chatLabel = await getChatLabel(sock, remoteJid);
  const originalCaption = viewOnce.mediaContent?.caption?.trim();

  const captionLines = [
    '*Saved View-Once Media*',
    `From: ${senderName} (${senderNumber})`,
    `Chat: ${chatLabel}`,
  ];
  if (originalCaption) {
    captionLines.push('', originalCaption);
  }
  const caption = captionLines.join('\n');

  try {
    const buffer = await downloadMediaMessage(
      { key: msg.key, message: viewOnce.innerMessage },
      'buffer',
      {},
      {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      }
    );

    if (!buffer || buffer.length === 0) return;

    if (viewOnce.type === 'image') {
      await sock.sendMessage(ownerJid, {
        image: buffer,
        caption,
        mimetype: viewOnce.mediaContent?.mimetype || 'image/jpeg',
        viewOnce: false,
      });
    } else {
      await sock.sendMessage(ownerJid, {
        video: buffer,
        caption,
        mimetype: viewOnce.mediaContent?.mimetype || 'video/mp4',
        viewOnce: false,
      });
    }

    console.log(`[view-once] Saved ${viewOnce.type} from ${senderName} (${senderNumber}) in ${chatLabel}`);
  } catch (err) {
    console.error(`[view-once] Failed to save ${viewOnce.type} from ${senderNumber}:`, err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 9. Ping Command (.ping)
// ---------------------------------------------------------------------------
async function handlePingCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const start = Date.now();
  const sent = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg });
  const latency = Date.now() - start;
  const uptime = formatUptime(process.uptime());
  const reply = `Pong! ⚡ ${latency}ms\nUptime: ${uptime}`;

  try {
    await sock.sendMessage(chatJid, { text: reply, edit: sent.key });
  } catch {
    await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
  }
}

// ---------------------------------------------------------------------------
// 10. Stylish Text-Only Custom Menu (.menu / .sm)
// ---------------------------------------------------------------------------
async function handleMenuCommand(sock, msg) {
  const chatJid = msg.key.remoteJid;
  const { dateStr, timeStr, dayStr } = getColomboParts(new Date());
  const usedMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const totalMb = (os.totalmem() / 1024 / 1024).toFixed(0);
  const uptime = formatUptime(process.uptime());
  const p = COMMAND_PREFIX;

  const menuText = [
    `╔══════════════════════════╗`,
    `║     ${BOT_NAME.toUpperCase()}         ║`,
    `╚══════════════════════════╝`,
    ``,
    `┌─〔 Bot Information 〕`,
    `│ • Date   : ${dateStr}`,
    `│ • Time   : ${timeStr}`,
    `│ • Day    : ${dayStr}`,
    `│ • RAM    : ${usedMb} MB / ${totalMb} MB`,
    `│ • Uptime : ${uptime}`,
    `│ • Prefix : ${p}`,
    `└──────────────────────────`,
    ``,
    `┌─〔 General 〕`,
    `│ • ${p}menu / ${p}sm`,
    `│ • ${p}ping`,
    `└──────────────────────────`,
    ``,
    `┌─〔 Media & Downloads 〕`,
    `│ • ${p}song <name or YouTube URL>`,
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
    `│ • Anti-Delete Recovery (1000 cache)`,
    `│ • Auto View-Once Saver`,
    `└──────────────────────────`,
  ].join('\n');

  await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
}

// ---------------------------------------------------------------------------
// WhatsApp Connection (Baileys v7 — Pairing Code or Terminal QR)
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

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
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
    getMessage: async () => undefined,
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
      const connectedId = sock.user?.id ? jidNormalizedUser(sock.user.id) : 'unknown';
      console.log(`[wa] ${BOT_NAME} connected as ${connectedId}`);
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

  // Handle incoming messages, statuses, view-once media, revocations & commands
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;

      try {
        const remoteJid = msg.key.remoteJid;

        // 1. Auto Status Saver (with quoted native Status playback)
        if (remoteJid === 'status@broadcast') {
          await handleStatusBroadcast(sock, msg);
          continue;
        }

        // 2. Anti-Delete: detect message revocations (protocolMessage.type === 0 / REVOKE)
        const protocolMsg =
          msg.message.protocolMessage || unwrapMessage(msg.message)?.protocolMessage;
        if (protocolMsg && protocolMsg.type === 0) {
          await handleRevokedMessage(sock, msg, protocolMsg);
          continue;
        }

        // 3. Auto View-Once Saver (downloads immediately on arrival)
        await handleViewOnceMessage(sock, msg);

        // 4. Cache recent messages in memory (max 1000) for Anti-Delete recovery
        cacheIncomingMessage(msg);

        // 5. Command Router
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
          case 'song':
            await handleSongCommand(sock, msg, args);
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

// Graceful shutdown for Render / Docker / Colab restarts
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
    // Ignore close errors during shutdown
  }
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startBot().catch((err) => {
  console.error('[wa] Fatal startup error:', err?.message || err);
  scheduleReconnect();
});
