import { RotateCcw } from 'lucide-react';
import { BotConfig } from '../types/botConfig';

interface ConfigPanelProps {
  config: BotConfig;
  onChange: (next: BotConfig) => void;
  onReset: () => void;
}

export function ConfigPanel({ config, onChange, onReset }: ConfigPanelProps) {
  function update<K extends keyof BotConfig>(key: K, value: BotConfig[K]) {
    onChange({ ...config, [key]: value });
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Bot Configuration
          </h2>
          <p className="text-sm text-slate-600 mt-1">
            Changes update package.json, index.js, Dockerfile, and .env.example immediately.
          </p>
        </div>

        <button
          type="button"
          onClick={onReset}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Reset Defaults
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Identity & Auth */}
        <section className="space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Connection & Authentication</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Pairing code uses PHONE_NUMBER env var; leaving it empty prints a terminal QR.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Bot Display Name</span>
              <input
                type="text"
                value={config.botName}
                onChange={(e) => update('botName', e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">npm Package Name</span>
              <input
                type="text"
                value={config.packageName}
                onChange={(e) => update('packageName', e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Pairing Phone Example (.env)</span>
              <input
                type="text"
                inputMode="numeric"
                value={config.pairingPhoneHint}
                onChange={(e) => update('pairingPhoneHint', e.target.value)}
                placeholder="15551234567"
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Session Folder</span>
              <input
                type="text"
                value={config.authFolder}
                onChange={(e) => update('authFolder', e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Command Prefix</span>
              <input
                type="text"
                maxLength={3}
                value={config.commandPrefix}
                onChange={(e) => update('commandPrefix', e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Pino Log Level</span>
              <select
                value={config.logLevel}
                onChange={(e) => update('logLevel', e.target.value as BotConfig['logLevel'])}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              >
                <option value="silent">silent (recommended)</option>
                <option value="error">error</option>
                <option value="warn">warn</option>
                <option value="info">info</option>
              </select>
            </label>
          </div>
        </section>

        {/* Express & Docker */}
        <section className="space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Express Uptime & Docker</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Keeps Render free-tier web services responsive to UptimeRobot pings.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Default Port</span>
              <input
                type="number"
                min={80}
                max={65535}
                value={config.port}
                onChange={(e) => update('port', Math.max(80, Math.min(65535, Number(e.target.value) || 3000)))}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">GET / Response Text</span>
              <input
                type="text"
                value={config.healthMessage}
                onChange={(e) => update('healthMessage', e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>
          </div>

          <label className="flex items-start gap-3 p-4 bg-white border border-slate-200 rounded-xl cursor-pointer hover:border-slate-300 transition-colors">
            <input
              type="checkbox"
              checked={config.includeDeno}
              onChange={(e) => update('includeDeno', e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
            />
            <div>
              <div className="text-sm font-medium text-slate-900">
                Include Deno runtime in Dockerfile
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Recommended for modern yt-dlp releases to solve YouTube JavaScript challenges cleanly without extraction failures.
              </p>
            </div>
          </label>
        </section>

        {/* Song Downloader */}
        <section className="space-y-5 pt-6 border-t border-slate-200">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Song Downloader</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Uses yt-search + yt-dlp (via execFile) + ffmpeg for safe MP3 conversion.
              </p>
            </div>

            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={config.enableSongDownloader}
                onChange={(e) => update('enableSongDownloader', e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
              />
              Enabled
            </label>
          </div>

          <div
            className={`grid grid-cols-1 sm:grid-cols-3 gap-4 transition-opacity ${
              config.enableSongDownloader ? 'opacity-100' : 'opacity-45 pointer-events-none'
            }`}
          >
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Command Name</span>
              <input
                type="text"
                value={config.songCommand}
                onChange={(e) => update('songCommand', e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">MP3 Quality</span>
              <select
                value={config.audioQuality}
                onChange={(e) => update('audioQuality', e.target.value as BotConfig['audioQuality'])}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              >
                <option value="128K">128 kbps</option>
                <option value="192K">192 kbps</option>
                <option value="320K">320 kbps</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Max Minutes</span>
              <input
                type="number"
                min={1}
                max={60}
                value={config.maxSongMinutes}
                onChange={(e) =>
                  update('maxSongMinutes', Math.max(1, Math.min(60, Number(e.target.value) || 15)))
                }
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>
          </div>
        </section>

        {/* Auto Status Saver */}
        <section className="space-y-5 pt-6 border-t border-slate-200">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Auto Status Saver</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Forwards image and video updates from status@broadcast to sock.user.id.
              </p>
            </div>

            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={config.enableStatusSaver}
                onChange={(e) => update('enableStatusSaver', e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
              />
              Enabled
            </label>
          </div>

          <div
            className={`space-y-4 transition-opacity ${
              config.enableStatusSaver ? 'opacity-100' : 'opacity-45 pointer-events-none'
            }`}
          >
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700">Forwarded Caption Header</span>
              <input
                type="text"
                value={config.statusCaptionHeader}
                onChange={(e) => update('statusCaptionHeader', e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600"
              />
            </label>

            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={config.ignoreSelfStatus}
                onChange={(e) => update('ignoreSelfStatus', e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
              />
              <span className="text-sm text-slate-700">
                Ignore statuses posted by the bot owner (checks both JID and v7 LID)
              </span>
            </label>
          </div>
        </section>
      </div>
    </div>
  );
}
