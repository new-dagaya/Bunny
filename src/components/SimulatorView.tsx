import { useState } from 'react';
import { ArrowRight, Play } from 'lucide-react';
import { BotConfig } from '../types/botConfig';

interface SimulatorViewProps {
  config: BotConfig;
}

type ScenarioId =
  | 'menu'
  | 'ping'
  | 'song-fallback'
  | 'tiktok'
  | 'dp-lookup'
  | 'fulldp'
  | 'vdo'
  | 'anti-delete'
  | 'view-once'
  | 'status-image'
  | 'pairing'
  | 'uptime';

interface ScenarioResult {
  title: string;
  trigger: string;
  action: string;
  logs: string[];
  outputLabel: string;
  outputBody: string;
}

export function SimulatorView({ config }: SimulatorViewProps) {
  const [selected, setSelected] = useState<ScenarioId>('menu');

  const prefix = config.commandPrefix.trim() || '.';
  const songCmd = config.songCommand.trim().toLowerCase() || 'song';
  const cleanedPhone = config.pairingPhoneHint.replace(/\D/g, '') || '15551234567';

  function getScenario(id: ScenarioId): ScenarioResult {
    switch (id) {
      case 'menu':
        return {
          title: 'Stylish Text-Only Menu',
          trigger: `${prefix}menu or ${prefix}sm`,
          action: 'Sends a clean Unicode-bordered text menu (no thumbnail or externalAdReply) with Asia/Colombo date/time/day, RAM, uptime, and categorized commands.',
          logs: [`[menu] Sent text-only command menu for ${config.botName}`],
          outputLabel: 'WhatsApp Message Preview',
          outputBody: `╔══════════════════════════╗\n║     ${config.botName.toUpperCase()}         ║\n╚══════════════════════════╝\n\n┌─〔 Bot Information 〕\n│ • Date   : 29 Dec 2026\n│ • Time   : 09:32:10 PM\n│ • Day    : Tuesday\n│ • RAM    : 94.2 MB / 512 MB\n│ • Uptime : 2h 14m 08s\n│ • Prefix : ${prefix}\n└──────────────────────────\n\n${prefix}menu / ${prefix}sm · ${prefix}ping · ${prefix}${songCmd} · ${prefix}tiktok · ${prefix}dp · ${prefix}fulldp · ${prefix}vdo`,
        };
      case 'ping':
        return {
          title: 'Latency Check (.ping)',
          trigger: `${prefix}ping`,
          action: 'Measures real round-trip latency in milliseconds by sending a message and editing it with Pong! ⚡ <latency>ms and uptime.',
          logs: [`[ping] Measured round-trip latency: 142ms`],
          outputLabel: 'WhatsApp Reply',
          outputBody: `Pong! ⚡ 142ms\nUptime: 2h 14m 08s`,
        };
      case 'song-fallback':
        return {
          title: 'YouTube Song Downloader',
          trigger: `${prefix}${songCmd} blinding lights`,
          action: config.enableSongDownloader
            ? 'Runs yt-dlp with android,ios,mweb + mobile User-Agent, then falls back automatically to youtubei.js (ANDROID -> IOS -> TV_EMBEDDED) and optional MP3_FALLBACK_API_URL.'
            : 'Song downloader is currently disabled in Configure.',
          logs: config.enableSongDownloader
            ? [
                `[song] yt-dlp failed (bot check): Sign in to confirm you're not a bot`,
                `[song] Switching to automatic fallback (youtubei.js)...`,
                `[song] Downloaded track via youtubei.js (ANDROID) -> MP3 (${config.audioQuality})`,
                `[wa] Sent thumbnail preview + audio/mpeg`,
              ]
            : ['[messages] Song downloader disabled.'],
          outputLabel: 'Reply Summary',
          outputBody: 'Message 1: Thumbnail JPEG + track metadata\nMessage 2: MP3 audio attachment',
        };
      case 'tiktok':
        return {
          title: 'TikTok No-Watermark Downloader',
          trigger: `${prefix}tiktok https://vt.tiktok.com/...`,
          action: 'Fetches HD watermark-free MP4 via tikwm.com API and sends the video with title, author, and duration.',
          logs: [
            `[tiktok] Requesting https://www.tikwm.com/api/?url=...&hd=1`,
            `[tiktok] Downloaded HD MP4 buffer (6.4 MB)`,
            `[wa] Sent video/mp4 without watermark`,
          ],
          outputLabel: 'WhatsApp Caption',
          outputBody: `*Sunset Drive*\nAuthor: Creator Name\nDuration: 0:24`,
        };
      case 'dp-lookup':
        return {
          title: 'Friend DP Lookup',
          trigger: `${prefix}dp 0771234567 (or reply / @mention)`,
          action: 'Normalizes local Sri Lankan numbers (077... -> 9477...), fetches full-res profile picture via sock.profilePictureUrl(jid, "image"), and handles privacy-hidden DPs gracefully.',
          logs: [
            `[dp] Normalized 0771234567 -> 94771234567@s.whatsapp.net`,
            `[dp] Fetched high-resolution DP URL`,
            `[wa] Sent image with caption "+94771234567"`,
          ],
          outputLabel: 'Privacy Fallback',
          outputBody: 'Replies cleanly when WhatsApp returns 401/404 or item-not-found.',
        };
      case 'fulldp':
        return {
          title: 'Full Uncropped DP Setter',
          trigger: `${prefix}fulldp (replying to an image)`,
          action: 'Uses jimp v0.22.12 to place the uncropped image centered on a 640×640 blurred, darkened square copy of itself, then updates ownerJid DP.',
          logs: [
            `[fulldp] Downloaded quoted image buffer`,
            `[fulldp] Generated 640x640 blur-padded square JPEG via jimp`,
            `[fulldp] Owner profile picture updated successfully.`,
          ],
          outputLabel: 'Reply',
          outputBody: 'Profile picture updated with the full uncropped image.',
        };
      case 'vdo':
        return {
          title: 'Round Video Note Converter',
          trigger: `${prefix}vdo (replying to a video)`,
          action: 'Downloads the replied video and sends it back as a circular WhatsApp Video Note (ptv: true) with isForwarded: false.',
          logs: [
            `[vdo] Downloaded quoted video buffer`,
            `[vdo] Converted video to circular Video Note (ptv).`,
          ],
          outputLabel: 'Payload Flags',
          outputBody: `{ video: videoBuffer, ptv: true, mimetype: 'video/mp4', contextInfo: { isForwarded: false, forwardingScore: 0 } }`,
        };
      case 'anti-delete':
        return {
          title: 'Anti-Delete Message Recovery',
          trigger: 'protocolMessage (type === 0 / REVOKE)',
          action: 'Finds the original message in the 1000-entry FIFO Map cache and forwards text or media to ownerJid with Asia/Colombo timestamp.',
          logs: [
            `[anti-delete] Revoke received for chat 1203630...@g.us`,
            `[anti-delete] Recovered text message from Nimal Perera in Friends Group`,
          ],
          outputLabel: 'Forwarded Alert Header',
          outputBody: `*Deleted Message Detected*\nFrom: Nimal Perera (+94771234567)\nChat: Friends Group\nDeleted At: 29 Dec 2026, 09:15:42 pm\n\nSee you at 6pm!`,
        };
      case 'view-once':
        return {
          title: 'Auto View-Once Saver',
          trigger: 'viewOnceMessageV2 (imageMessage)',
          action: 'Detects all View-Once wrappers/flags from other users, downloads media immediately, and forwards as normal viewable media.',
          logs: [
            `[view-once] Saved image from Kavindi (+94711234567) in Private Chat`,
          ],
          outputLabel: 'Forwarded Caption',
          outputBody: `*Saved View-Once Media*\nFrom: Kavindi (+94711234567)\nChat: Private Chat`,
        };
      case 'status-image':
        return {
          title: 'Direct Status Play (Quoted)',
          trigger: 'remoteJid: status@broadcast',
          action: 'Forwards downloaded status image/video to ownerJid with { quoted: msg } so tapping the native Status header plays the live status directly.',
          logs: [
            `[status] Saved image status from Alex Silva (+94779876543) with { quoted: msg }`,
          ],
          outputLabel: 'Forwarded Preview',
          outputBody: `[Quoted Status • Alex Silva — Tap to open live status]\n\n*${config.statusCaptionHeader}*\nFrom: Alex Silva\nNumber: +94779876543`,
        };
      case 'pairing':
        return {
          title: 'Pairing Code Login',
          trigger: `PHONE_NUMBER=${cleanedPhone}`,
          action: 'Calls sock.requestPairingCode() and saves credentials into auth_info.',
          logs: [
            `[http] ${config.botName} uptime server listening on port ${config.port}`,
            `[auth] Pairing Code for +${cleanedPhone}: K8M2-P4XQ`,
            `[wa] ${config.botName} connected as ${cleanedPhone}@s.whatsapp.net`,
          ],
          outputLabel: 'Saved Credentials',
          outputBody: `Session written to ./${config.authFolder}/`,
        };
      case 'uptime':
        return {
          title: 'UptimeRobot HTTP Ping',
          trigger: `GET http://0.0.0.0:${config.port}/`,
          action: 'Returns HTTP 200 immediately so Render/Cloud stays awake.',
          logs: [`GET / -> 200 OK ("${config.healthMessage}")`],
          outputLabel: 'Response',
          outputBody: `HTTP 200: ${config.healthMessage}`,
        };
    }
  }

  const scenarios: { id: ScenarioId; label: string }[] = [
    { id: 'menu', label: `${prefix}menu` },
    { id: 'ping', label: `${prefix}ping` },
    { id: 'song-fallback', label: `${prefix}${songCmd}` },
    { id: 'tiktok', label: `${prefix}tiktok` },
    { id: 'dp-lookup', label: `${prefix}dp` },
    { id: 'fulldp', label: `${prefix}fulldp` },
    { id: 'vdo', label: `${prefix}vdo` },
    { id: 'status-image', label: 'Status Saver' },
    { id: 'anti-delete', label: 'Anti-Delete' },
    { id: 'view-once', label: 'View-Once' },
    { id: 'pairing', label: 'Pairing Code' },
    { id: 'uptime', label: 'GET / Ping' },
  ];

  const active = getScenario(selected);

  return (
    <div className="space-y-6">
      <div className="pb-5 border-b border-slate-200">
        <h2 className="text-xl font-semibold tracking-tight text-slate-900">
          Behavior Walkthrough
        </h2>
        <p className="text-sm text-slate-600 mt-1">
          Preview all 10 features, command responses, background savers, and container logs.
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
