import { useState } from 'react';
import { ArrowRight, Play } from 'lucide-react';
import { BotConfig } from '../types/botConfig';

interface SimulatorViewProps {
  config: BotConfig;
}

type ScenarioId = 'pairing' | 'qr' | 'song-query' | 'song-url' | 'status-image' | 'status-text' | 'status-self' | 'uptime';

interface ScenarioResult {
  title: string;
  trigger: string;
  action: string;
  logs: string[];
  outputLabel: string;
  outputBody: string;
}

export function SimulatorView({ config }: SimulatorViewProps) {
  const [selected, setSelected] = useState<ScenarioId>('song-query');
  const [customSongInput, setCustomSongInput] = useState('blinding lights the weeknd');

  const prefix = config.commandPrefix.trim() || '.';
  const songCmd = config.songCommand.trim().toLowerCase() || 'song';
  const cleanedPhone = config.pairingPhoneHint.replace(/\D/g, '') || '15551234567';

  function getScenario(id: ScenarioId): ScenarioResult {
    switch (id) {
      case 'pairing':
        return {
          title: 'Pairing Code Login',
          trigger: `PHONE_NUMBER=${cleanedPhone}`,
          action: 'Calls sock.requestPairingCode() once connection.update emits readiness.',
          logs: [
            `[http] ${config.botName} uptime server listening on port ${config.port}`,
            `==============================================`,
            `[auth] Pairing Code for +${cleanedPhone}: K8M2-P4XQ`,
            `[auth] WhatsApp -> Linked Devices -> Link with phone number`,
            `==============================================`,
            `[wa] ${config.botName} connected as ${cleanedPhone}@s.whatsapp.net`,
          ],
          outputLabel: 'Saved Credentials',
          outputBody: `Session written to ./${config.authFolder}/creds.json and Signal pre-keys.`,
        };
      case 'qr':
        return {
          title: 'QR Code Fallback',
          trigger: 'PHONE_NUMBER unset',
          action: 'Renders a compact terminal QR code via qrcode-terminal (Baileys v7 safe).',
          logs: [
            `[http] ${config.botName} uptime server listening on port ${config.port}`,
            `[auth] PHONE_NUMBER not set. Scan this QR code in WhatsApp:`,
            `▄▄▄▄▄▄▄ ▄  ▄▄▄ ▄▄▄▄▄▄▄`,
            `█ ▄▄▄ █ ▀▄▀▄▄▀ █ ▄▄▄ █`,
            `█ ███ █ █▄▀▀ ▄ █ ███ █`,
            `[wa] Waiting for mobile device scan...`,
          ],
          outputLabel: 'Note for Baileys v7',
          outputBody: 'Uses the qr event from connection.update because printQRInTerminal was deprecated.',
        };
      case 'song-query':
        return {
          title: 'Song Search Query',
          trigger: `${prefix}${songCmd} ${customSongInput || 'blinding lights'}`,
          action: config.enableSongDownloader
            ? `Searches via yt-search, downloads MP3 via yt-dlp execFile (${config.audioQuality}), sends thumbnail + audio.`
            : 'Song downloader is currently disabled in Configure.',
          logs: config.enableSongDownloader
            ? [
                `[song] Matched query "${customSongInput || 'blinding lights'}"`,
                `[yt-search] Top result duration check <= ${config.maxSongMinutes}:00`,
                `[yt-dlp] Extracting MP3 at ${config.audioQuality} to /tmp/wa-song-xxxxxx/track.mp3`,
                `[wa] Sent thumbnail preview image + audio/mpeg attachment`,
                `[fs] Cleaned up temporary directory`,
              ]
            : ['[messages] Ignored command because song downloader is turned off.'],
          outputLabel: 'WhatsApp Reply Preview',
          outputBody: config.enableSongDownloader
            ? `Message 1: Thumbnail JPEG + caption (*Title*, Channel, Duration, Link)\nMessage 2: MP3 audio attachment (mimetype: audio/mpeg, ptt: false) with externalAdReply thumbnail.`
            : 'No reply sent.',
        };
      case 'song-url':
        return {
          title: 'Direct YouTube URL',
          trigger: `${prefix}${songCmd} https://youtu.be/4NRXx6U8ABQ`,
          action: config.enableSongDownloader
            ? 'Extracts videoId safely, fetches metadata directly via ytSearch({ videoId }), and runs yt-dlp with --no-playlist.'
            : 'Song downloader is currently disabled in Configure.',
          logs: config.enableSongDownloader
            ? [
                `[song] Extracted videoId: 4NRXx6U8ABQ`,
                `[yt-search] Direct video metadata lookup succeeded`,
                `[yt-dlp] execFile args: ["--no-playlist", "--extract-audio", "--audio-format", "mp3", "--audio-quality", "${config.audioQuality}", ...]`,
                `[wa] Delivered MP3 + cleaned temp directory`,
              ]
            : ['[messages] Ignored command because song downloader is turned off.'],
          outputLabel: 'Command Injection Safety',
          outputBody: 'Uses Node execFile with an argument array (no shell), preventing unsafe characters in URLs or titles from executing commands.',
        };
      case 'status-image':
        return {
          title: 'Incoming Photo/Video Status',
          trigger: 'remoteJid: status@broadcast (imageMessage)',
          action: config.enableStatusSaver
            ? 'Downloads media buffer with downloadMediaMessage and forwards to ownerJid (sock.user.id).'
            : 'Auto status saver is currently disabled in Configure.',
          logs: config.enableStatusSaver
            ? [
                `[status] Detected imageMessage from status@broadcast`,
                `[status] Verified sender is not owner JID/LID`,
                `[status] Downloaded buffer via downloadMediaMessage()`,
                `[status] Saved image status from Alex Silva (+15559876543)`,
              ]
            : ['[messages] Ignored status@broadcast because status saver is disabled.'],
          outputLabel: 'Forwarded Message Caption',
          outputBody: config.enableStatusSaver
            ? `*${config.statusCaptionHeader}*\nFrom: Alex Silva\nNumber: +15559876543\n\nWeekend coffee run`
            : 'No media forwarded.',
        };
      case 'status-text':
        return {
          title: 'Text-Only Status',
          trigger: 'remoteJid: status@broadcast (extendedTextMessage)',
          action: 'Ignored cleanly without downloading or forwarding.',
          logs: [
            `[status] Received status@broadcast message`,
            `[status] Unwrapped content has no imageMessage or videoMessage -> skipped`,
          ],
          outputLabel: 'Result',
          outputBody: 'Only image and video status updates are forwarded to your own WhatsApp chat.',
        };
      case 'status-self':
        return {
          title: 'Owner Own Status',
          trigger: 'remoteJid: status@broadcast (fromMe: true)',
          action: config.ignoreSelfStatus
            ? 'Skipped by fromMe and normalized JID/LID check.'
            : 'Would process because ignoreSelfStatus is disabled.',
          logs: config.ignoreSelfStatus
            ? [`[status] Ignored self status update (fromMe / ownerJid / ownerLid match)`]
            : [`[status] Self-status filter is disabled; proceeding to media check.`],
          outputLabel: 'Baileys v7 LID Compatibility',
          outputBody: 'Compares both msg.key.participantAlt and msg.key.participant against sock.user.id and sock.user.lid.',
        };
      case 'uptime':
        return {
          title: 'UptimeRobot HTTP Ping',
          trigger: `GET http://0.0.0.0:${config.port}/`,
          action: 'Returns HTTP 200 immediately so Render keeps the container awake.',
          logs: [
            `GET / -> 200 OK`,
            `Body: "${config.healthMessage}"`,
            `GET /health -> 200 OK {"ok":true,"bot":"${config.botName}","whatsapp":"connected"}`,
          ],
          outputLabel: 'Render Health Check',
          outputBody: `HTTP 200 text/html: ${config.healthMessage}`,
        };
    }
  }

  const scenarios: { id: ScenarioId; label: string; group: string }[] = [
    { id: 'pairing', label: 'Pairing Code', group: 'Auth' },
    { id: 'qr', label: 'QR Fallback', group: 'Auth' },
    { id: 'song-query', label: `${prefix}${songCmd} search`, group: 'Commands' },
    { id: 'song-url', label: `${prefix}${songCmd} URL`, group: 'Commands' },
    { id: 'status-image', label: 'Photo Status', group: 'Status' },
    { id: 'status-text', label: 'Text Status', group: 'Status' },
    { id: 'status-self', label: 'Self Status', group: 'Status' },
    { id: 'uptime', label: 'GET / Ping', group: 'Server' },
  ];

  const active = getScenario(selected);

  return (
    <div className="space-y-6">
      <div className="pb-5 border-b border-slate-200">
        <h2 className="text-xl font-semibold tracking-tight text-slate-900">
          Behavior Walkthrough
        </h2>
        <p className="text-sm text-slate-600 mt-1">
          Preview how the generated bot responds to authentication events, commands, status updates, and Render health checks.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {scenarios.map((item) => {
          const isActive = item.id === selected;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSelected(item.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${
                isActive
                  ? 'bg-emerald-700 text-white border-emerald-700'
                  : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300 hover:bg-slate-50'
              }`}
            >
              <Play className="w-3 h-3" />
              {item.label}
            </button>
          );
        })}
      </div>

      {selected === 'song-query' && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 p-4 bg-white border border-slate-200 rounded-xl">
          <label htmlFor="sim-song-input" className="text-xs font-medium text-slate-700 whitespace-nowrap">
            Sample query
          </label>
          <input
            id="sim-song-input"
            type="text"
            value={customSongInput}
            onChange={(e) => setCustomSongInput(e.target.value)}
            className="flex-1 px-3 py-1.5 text-sm font-mono bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
          />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-5 flex flex-col justify-between p-6 bg-white border border-slate-200 rounded-xl space-y-5">
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>Trigger</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-700 truncate">{active.trigger}</span>
            </div>

            <h3 className="text-lg font-semibold text-slate-900">{active.title}</h3>
            <p className="text-sm text-slate-600 leading-relaxed">{active.action}</p>
          </div>

          <div className="pt-4 border-t border-slate-100 space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
              <ArrowRight className="w-3.5 h-3.5 text-emerald-700" />
              {active.outputLabel}
            </div>
            <p className="text-xs font-mono text-slate-600 whitespace-pre-wrap leading-relaxed bg-slate-50 p-3 rounded-lg border border-slate-200">
              {active.outputBody}
            </p>
          </div>
        </div>

        <div className="lg:col-span-7 flex flex-col border border-slate-200 rounded-xl overflow-hidden bg-[#0b1120]">
          <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 text-xs font-mono text-slate-400">
            Sample Container Log Output
          </div>
          <pre className="code-scroll flex-1 p-5 text-[13px] leading-6 font-mono text-emerald-300 overflow-x-auto whitespace-pre">
            {active.logs.join('\n')}
          </pre>
        </div>
      </div>
    </div>
  );
}
