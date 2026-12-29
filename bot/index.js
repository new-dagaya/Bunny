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
import ytSearch from 'yt-search';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BOT_NAME = 'Render WA Bot';
const PORT = Number(process.env.PORT) || 3000;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || 'auth_info');
const COMMAND_PREFIX = process.env.COMMAND_PREFIX || '.';
const PAIRING_PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
const LOG_LEVEL = process.env.LOG_LEVEL || 'silent';
const execFileAsync = promisify(execFile);
const SONG_COMMAND = 'song';
const AUDIO_QUALITY = '192K';
const MAX_SONG_SECONDS = 900; // 15 minutes cap

const logger = pino({ level: LOG_LEVEL });

let activeSocket = null;
let isConnected = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let isShuttingDown = false;

// Prevent unexpected rejections/exceptions from crashing the Render container
process.on('unhandledRejection', (reason) => {
  console.error('[process] Unhandled rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] Uncaught exception:', err);
});

// ---------------------------------------------------------------------------
// Express Server (24/7 Uptime for Render + UptimeRobot)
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
// Message Helpers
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
 * Extracts a YouTube video ID from standard watch, share, shorts, or music URLs.
 */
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
 * Keeps downloaded WhatsApp audio filenames clean and safe across clients.
 */
function sanitizeFileName(name) {
  return (name || 'audio')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Downloads a thumbnail image into a Buffer without throwing on network failures.
 */
async function fetchThumbnailBuffer(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch {
    return null;
  }
}

/**
 * Resolves track metadata from either a YouTube URL or a free-text search query.
 */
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
      // Fall through to text search if direct lookup fails.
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

/**
 * Downloads audio safely via yt-dlp (no shell interpolation) and converts to MP3 with ffmpeg.
 */
async function downloadMp3WithYtDlp(videoUrl, tempDir) {
  const outputTemplate = path.join(tempDir, 'track.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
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
    videoUrl,
  ];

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

  return producedPath;
}

/**
 * Handles .song <song name or YouTube URL>
 */
async function handleSongCommand(sock, msg, query) {
  const chatJid = msg.key.remoteJid;
  if (!query) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Please provide a song name or YouTube URL.\nExample: ${COMMAND_PREFIX}${SONG_COMMAND} blinding lights`,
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
    const [mp3Path, thumbnail] = await Promise.all([
      downloadMp3WithYtDlp(track.url, tempDir),
      fetchThumbnailBuffer(track.thumbnail),
    ]);

    const audioBuffer = await fs.readFile(mp3Path);
    const caption = [
      `*${track.title}*`,
      `Channel: ${track.author}`,
      `Duration: ${track.timestamp}`,
      `Link: ${track.url}`,
    ].join('\n');

    // Send thumbnail preview card with track details
    if (thumbnail) {
      await sock.sendMessage(
        chatJid,
        { image: thumbnail, caption },
        { quoted: msg }
      );
    } else {
      await sock.sendMessage(chatJid, { text: caption }, { quoted: msg });
    }

    // Send converted MP3 audio message
    await sock.sendMessage(
      chatJid,
      {
        audio: audioBuffer,
        mimetype: 'audio/mpeg',
        fileName: `${sanitizeFileName(track.title)}.mp3`,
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
          text: 'Could not download that song right now. Please try another query or check the YouTube link.',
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

/**
 * Automatically downloads incoming image/video statuses and forwards them
 * to the bot owner's own WhatsApp number.
 */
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
  const senderNumber = senderJid.endsWith('@s.whatsapp.net')
    ? `+${senderJid.replace('@s.whatsapp.net', '')}`
    : senderJid || 'Unknown';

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

    if (isImage) {
      await sock.sendMessage(ownerJid, {
        image: buffer,
        caption,
        mimetype: mediaContent?.mimetype || 'image/jpeg',
      });
    } else {
      await sock.sendMessage(ownerJid, {
        video: buffer,
        caption,
        mimetype: mediaContent?.mimetype || 'video/mp4',
      });
    }

    console.log(`[status] Saved ${isImage ? 'image' : 'video'} status from ${senderName} (${senderNumber})`);
  } catch (err) {
    console.error(`[status] Failed to save status from ${senderNumber}:`, err?.message || err);
  }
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

  // Use latest WA Web version when reachable; gracefully fall back if unavailable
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

  // Persist updated session keys in auth_info
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Pairing Code or QR Code authentication when not yet registered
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

  // Handle incoming messages & status updates
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const msg of messages) {
      if (!msg?.message || !msg.key?.remoteJid) continue;

      try {
        const remoteJid = msg.key.remoteJid;

        if (remoteJid === 'status@broadcast') {
          await handleStatusBroadcast(sock, msg);
          continue;
        }

        const text = extractText(unwrapMessage(msg.message));
        if (!text || !text.startsWith(COMMAND_PREFIX)) continue;

        const body = text.slice(COMMAND_PREFIX.length).trim();
        const spaceIndex = body.indexOf(' ');
        const command = (spaceIndex === -1 ? body : body.slice(0, spaceIndex)).toLowerCase();
        const args = spaceIndex === -1 ? '' : body.slice(spaceIndex + 1).trim();

        if (command === SONG_COMMAND) {
          await handleSongCommand(sock, msg, args);
        }
      } catch (err) {
        console.error('[messages] Error processing message:', err?.message || err);
      }
    }
  });
}

// Graceful shutdown for Render redeploys and container restarts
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
