import { useState } from 'react';
import { ArrowRight, Play } from 'lucide-react';
import { BotConfig } from '../types/botConfig';

interface SimulatorViewProps {
  config: BotConfig;
}

type ScenarioId =
  | 'menu'
  | 'ping'
  | 'update'
  | 'fb'
  | 'ig'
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
  const cleanedPhone = config.pairingPhoneHint.replace(/\D/g, '') || '15551234567';

  function getScenario(id: ScenarioId): ScenarioResult {
    switch (id) {
      case 'menu':
        return {
          title: 'Stylish Text-Only Menu',
          trigger: `${prefix}menu or ${prefix}sm`,
          action: 'Sends a decorative Unicode-bordered menu (no thumbnail image) with Asia/Colombo date/time/day, RAM, uptime, and all commands + background savers.',
          logs: [`[menu] Sent text-only command menu for ${config.botName}`],
          outputLabel: 'WhatsApp Message Preview',
          outputBody: `╔══════════════════════════╗\n║       BUNNY WA BOT       ║\n╚══════════════════════════╝\n\nGeneral: ${prefix}menu · ${prefix}sm · ${prefix}ping · ${prefix}update\nMedia: ${prefix}fb · ${prefix}ig · ${prefix}insta · ${prefix}tiktok · ${prefix}tt · ${prefix}vdo\nProfile: ${prefix}dp · ${prefix}pp · ${prefix}fulldp · ${prefix}setdp\nSavers: Auto Status Saver · Anti-Delete · Auto View-Once`,
        };
      case 'ping':
        return {
          title: 'Latency Check (.ping)',
          trigger: `${prefix}ping`,
          action: 'Measures round-trip latency in ms and edits the message with Pong! ⚡ <latency>ms and bot uptime.',
          logs: [`[ping] Measured round-trip latency: 128ms`],
          outputLabel: 'WhatsApp Reply',
          outputBody: `Pong! ⚡ 128ms\nUptime: 2h 14m 08s`,
        };
      case 'update':
        return {
          title: 'Owner-Only GitHub Self-Update',
          trigger: `${prefix}update (from owner)`,
          action: 'Downloads new-dagaya/Bunny main.zip into a temp dir, extracts Bunny-main/bot/, copies over cwd (preserving auth_info), runs npm install --legacy-peer-deps, and exits with code 0 so the wrapper restarts it.',
          logs: [
            `[update] Downloading https://github.com/new-dagaya/Bunny/archive/refs/heads/main.zip`,
            `[update] Extracted Bunny-main/bot/ (skipped auth_info, .env, node_modules)`,
            `[update] npm install --legacy-peer-deps succeeded`,
            `[update] Update complete. Exiting for automatic restart...`,
          ],
          outputLabel: 'WhatsApp Replies',
          outputBody: `1) 🔄 Updating bot from GitHub (\`new-dagaya/Bunny\`)...\n2) ✅ Update complete! Restarting bot now...`,
        };
      case 'fb':
        return {
          title: 'Facebook Video/Reel Downloader',
          trigger: `${prefix}fb https://www.facebook.com/...`,
          action: 'Tries api.siputzx.my.id first and falls back to api.agatz.xyz, prioritizing HD MP4 links.',
          logs: [
            `[fb] Requesting api.siputzx.my.id/api/d/fb...`,
            `[fb] Downloaded HD MP4 buffer`,
            `[wa] Sent video/mp4 to chat`,
          ],
          outputLabel: 'Fallback API Chain',
          outputBody: '1. api.siputzx.my.id/api/d/fb\n2. api.agatz.xyz/api/facebook',
        };
      case 'ig':
        return {
          title: 'Instagram Reels/Post Downloader',
          trigger: `${prefix}ig or ${prefix}insta https://www.instagram.com/reel/...`,
          action: 'Tries api.siputzx.my.id/api/d/igdl with fallback to api.agatz.xyz/api/instagram, detecting video vs image per item.',
          logs: [
            `[ig] Requesting api.siputzx.my.id/api/d/igdl...`,
            `[ig] Sending MP4 reel to chat`,
          ],
          outputLabel: 'Fallback API Chain',
          outputBody: '1. api.siputzx.my.id/api/d/igdl\n2. api.agatz.xyz/api/instagram',
        };
      case 'tiktok':
        return {
          title: 'TikTok No-Watermark Downloader',
          trigger: `${prefix}tiktok https://vt.tiktok.com/...`,
          action: 'Fetches HD watermark-free MP4 via tikwm.com API and sends it with title, author, and duration.',
          logs: [
            `[tiktok] Requesting tikwm.com/api/?url=...&hd=1`,
            `[wa] Sent video/mp4 without watermark`,
          ],
          outputLabel: 'WhatsApp Caption',
          outputBody: `*Sunset Drive*\nAuthor: Creator Name\nDuration: 0:24`,
        };
      case 'dp-lookup':
        return {
          title: 'Friend DP Lookup',
          trigger: `${prefix}dp 0771234567 (or reply / @mention)`,
          action: 'Normalizes Sri Lankan local numbers (077... -> 9477...), fetches full-res profile picture via sock.profilePictureUrl(jid, "image"), and handles privacy-hidden DPs gracefully.',
          logs: [
            `[dp] Normalized 0771234567 -> 94771234567@s.whatsapp.net`,
            `[wa] Sent image with caption "+94771234567"`,
          ],
          outputLabel: 'Privacy Fallback',
          outputBody: 'Replies cleanly if WhatsApp returns 401/404 or item-not-found.',
        };
      case 'fulldp':
        return {
          title: 'Full Uncropped DP Setter (Baileys v7+)',
          trigger: `${prefix}fulldp (replying to an image)`,
          action: 'Creates a 640×640 blurred background via jimp v0.22.12, composites the uncropped image centered on top, exports JPEG buffer, and updates jidNormalizedUser(sock.user.id).',
          logs: [
            `[fulldp] Generated 640x640 JPEG via jimp`,
            `[fulldp] Updated profile picture for 94771234567@s.whatsapp.net`,
          ],
          outputLabel: 'WhatsApp Reply',
          outputBody: 'Profile picture updated with the full uncropped 640x640 image.',
        };
      case 'vdo':
        return {
          title: 'Round Video Note Converter',
          trigger: `${prefix}vdo (replying to a video)`,
          action: 'Sends replied video as a circular WhatsApp Video Note (ptv: true) with isForwarded: false.',
          logs: [`[vdo] Converted video to circular Video Note (ptv).`],
          outputLabel: 'Payload Flags',
          outputBody: `{ video: videoBuffer, ptv: true, mimetype: 'video/mp4', contextInfo: { isForwarded: false, forwardingScore: 0 } }`,
        };
      case 'anti-delete':
        return {
          title: 'Anti-Delete Message Recovery',
          trigger: 'messages.upsert (type === 0) OR messages.update (stub 68 / message === null)',
          action: 'Looks up the message by msg.key.id in the 1000-entry FIFO Map cache, deduplicates alerts, and forwards recovered text/media to ownerJid with Asia/Colombo timestamp.',
          logs: [
            `[anti-delete] Triggered via messages.update (messageStubType === 68)`,
            `[anti-delete] Recovered text from Nimal Perera in Friends Group`,
          ],
          outputLabel: 'Forwarded Alert Header',
          outputBody: `*Deleted Message Detected*\nFrom: Nimal Perera (+94771234567)\nChat: Friends Group\nDeleted At: 29 Dec 2026, 09:42:10 pm\n\nSee you at 6pm!`,
        };
      case 'view-once':
        return {
          title: 'Auto View-Once Saver',
          trigger: 'Raw msg.message (checked BEFORE unwrapping)',
          action: 'Checks viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension, and imageMessage/videoMessage.viewOnce === true on incoming non-self messages.',
          logs: [`[view-once] Saved image from Kavindi (+94711234567) in Private Chat`],
          outputLabel: 'Forwarded Caption',
          outputBody: `*Saved View-Once Media*\nFrom: Kavindi (+94711234567)\nChat: Private Chat`,
        };
      case 'status-image':
        return {
          title: 'Direct Status Play (Quoted)',
          trigger: 'remoteJid: status@broadcast',
          action: 'Forwards downloaded status image/video to ownerJid with { quoted: msg } so tapping the native Status header plays the live status.',
          logs: [`[status] Saved image status from Alex Silva (+94779876543)`],
          outputLabel: 'Forwarded Preview',
          outputBody: `[Quoted Status • Alex Silva — Tap to open live status]\n\n*${config.statusCaptionHeader}*\nFrom: Alex Silva\nNumber: +94779876543`,
        };
      case 'pairing':
        return {
          title: 'Pairing Code Login',
          trigger: `PHONE_NUMBER=${cleanedPhone}`,
          action: 'Calls sock.requestPairingCode() and persists credentials inside auth_info.',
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
          action: 'Returns HTTP 200 immediately so cloud containers stay awake.',
          logs: [`GET / -> 200 OK ("${config.healthMessage}")`],
          outputLabel: 'Response',
          outputBody: `HTTP 200: ${config.healthMessage}`,
        };
    }
  }

  const scenarios: { id: ScenarioId; label: string }[] = [
    { id: 'menu', label: `${prefix}menu` },
    { id: 'ping', label: `${prefix}ping` },
    { id: 'update', label: `${prefix}update` },
    { id: 'fb', label: `${prefix}fb` },
    { id: 'ig', label: `${prefix}ig` },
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
          Preview commands, fallback API chains, fixed background savers, and container logs.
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
