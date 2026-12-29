import { useEffect, useMemo, useState } from 'react';
import {
  Container,
  Download,
  FileCode2,
  FileJson,
  FileText,
  Settings2,
} from 'lucide-react';
import { BotConfig, DEFAULT_BOT_CONFIG, GeneratedFile } from './types/botConfig';
import { generateAllFiles } from './data/botTemplates';
import { CodeViewer } from './components/CodeViewer';
import { ConfigPanel } from './components/ConfigPanel';
import { SimulatorView } from './components/SimulatorView';
import { DeployGuideView } from './components/DeployGuideView';
import { downloadProjectZip, formatBytes } from './utils/download';

type TabId = 'files' | 'configure' | 'simulator' | 'deploy';

const STORAGE_CONFIG_KEY = 'baileysbot-kit-config-v1';
const STORAGE_STEPS_KEY = 'baileysbot-kit-deploy-steps-v1';

function loadSavedConfig(): BotConfig {
  try {
    const raw = localStorage.getItem(STORAGE_CONFIG_KEY);
    if (!raw) return DEFAULT_BOT_CONFIG;
    return { ...DEFAULT_BOT_CONFIG, ...(JSON.parse(raw) as Partial<BotConfig>) };
  } catch {
    return DEFAULT_BOT_CONFIG;
  }
}

function loadSavedSteps(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_STEPS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function fileIcon(file: GeneratedFile) {
  if (file.language === 'json') return FileJson;
  if (file.language === 'dockerfile') return Container;
  if (file.language === 'javascript') return FileCode2;
  if (file.filename === '.env.example') return Settings2;
  return FileText;
}

const NAV_ITEMS: { id: TabId; label: string }[] = [
  { id: 'files', label: 'Files' },
  { id: 'configure', label: 'Configure' },
  { id: 'simulator', label: 'Simulator' },
  { id: 'deploy', label: 'Deploy Guide' },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('files');
  const [config, setConfig] = useState<BotConfig>(loadSavedConfig);
  const [selectedFileId, setSelectedFileId] = useState<string>('index.js');
  const [completedSteps, setCompletedSteps] = useState<string[]>(loadSavedSteps);
  const [isZipping, setIsZipping] = useState(false);

  const files = useMemo(() => generateAllFiles(config), [config]);
  const activeFile = useMemo(
    () => files.find((f) => f.id === selectedFileId) || files[0],
    [files, selectedFileId]
  );

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
    } catch {
      // Ignore storage quota issues
    }
  }, [config]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_STEPS_KEY, JSON.stringify(completedSteps));
    } catch {
      // Ignore storage quota issues
    }
  }, [completedSteps]);

  function handleToggleStep(id: string) {
    setCompletedSteps((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }

  async function handleDownloadZip() {
    setIsZipping(true);
    try {
      const archiveName =
        config.packageName
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9-_]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'whatsapp-render-bot';
      await downloadProjectZip(files, archiveName);
    } finally {
      setIsZipping(false);
    }
  }

  const totalLines = useMemo(
    () => files.reduce((sum, f) => sum + f.content.split('\n').length, 0),
    [files]
  );

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top Bar Contract: Brand wordmark — 4 single-line nav links — 1 primary CTA */}
      <header className="sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-slate-200">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => setActiveTab('files')}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 rounded"
          >
            BaileysBot Kit
          </button>

          <nav
            aria-label="Primary"
            className="hidden md:flex items-center gap-7 text-sm font-medium"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`py-1 whitespace-nowrap shrink-0 border-b-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 rounded-sm ${
                    isActive
                      ? 'border-emerald-700 text-slate-900'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={handleDownloadZip}
              disabled={isZipping}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 focus-visible:ring-offset-2"
            >
              <Download className="w-3.5 h-3.5" />
              {isZipping ? 'Preparing...' : 'Download ZIP'}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile navigation strip (non-sticky so sticky chrome stays compact) */}
      <nav
        aria-label="Mobile sections"
        className="md:hidden bg-white border-b border-slate-200 px-4 py-2 flex items-center gap-2 overflow-x-auto"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors ${
                isActive
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      <main className="flex-1 w-full max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {activeTab === 'files' && (
          <div className="space-y-8">
            <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-6 border-b border-slate-200">
              <div className="space-y-2 max-w-2xl">
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
                  Bunny WA Bot — Node 20 WhatsApp Bot Kit
                </h1>
                <p className="text-sm sm:text-[15px] text-slate-600 leading-relaxed">
                  Complete @whiskeysockets/baileys v7 bot with Pairing Code/QR auth, Express uptime route, quoted Status Saver, YouTube MP3 downloader, TikTok downloader, .dp/.pp lookup, .fulldp blur-pad setter, .vdo notes, Anti-Delete, View-Once Saver, .ping, and .menu.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono tabular-nums shrink-0">
                <span>Node 20</span>
                <span aria-hidden="true">·</span>
                <span>Baileys v7.3</span>
                <span aria-hidden="true">·</span>
                <span>{files.length} files</span>
                <span aria-hidden="true">·</span>
                <span>{totalLines} lines</span>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* File explorer sidebar */}
              <aside className="lg:col-span-3 space-y-6">
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-100 text-xs font-semibold text-slate-700">
                    Project Files
                  </div>
                  <div className="divide-y divide-slate-100">
                    {files.map((file) => {
                      const Icon = fileIcon(file);
                      const isActive = file.id === activeFile.id;
                      const lineCount = file.content.split('\n').length;
                      return (
                        <button
                          key={file.id}
                          type="button"
                          onClick={() => setSelectedFileId(file.id)}
                          className={`w-full text-left px-4 py-3 flex items-center justify-between gap-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-600 ${
                            isActive
                              ? 'bg-emerald-50 text-emerald-950'
                              : 'text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <Icon
                              className={`w-4 h-4 shrink-0 ${
                                isActive ? 'text-emerald-700' : 'text-slate-400'
                              }`}
                            />
                            <span
                              className={`text-sm font-mono truncate ${
                                isActive ? 'font-semibold' : 'font-medium'
                              }`}
                            >
                              {file.filename}
                            </span>
                          </div>
                          <span className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
                            {lineCount}L
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Live configuration summary (clean unboxed rows) */}
                <div className="space-y-3 px-1">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-slate-700">Active Settings</h2>
                    <button
                      type="button"
                      onClick={() => setActiveTab('configure')}
                      className="text-xs font-medium text-emerald-700 hover:text-emerald-800 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 rounded"
                    >
                      Edit
                    </button>
                  </div>
                  <dl className="divide-y divide-slate-200/80 text-xs">
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Auth folder</dt>
                      <dd className="font-mono text-slate-900 truncate">{config.authFolder}</dd>
                    </div>
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Uptime port</dt>
                      <dd className="font-mono tabular-nums text-slate-900">{config.port}</dd>
                    </div>
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Song command</dt>
                      <dd className="font-mono text-slate-900">
                        {config.enableSongDownloader
                          ? `${config.commandPrefix}${config.songCommand} (${config.audioQuality})`
                          : 'Disabled'}
                      </dd>
                    </div>
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Status saver</dt>
                      <dd className="font-mono text-slate-900">
                        {config.enableStatusSaver ? 'On' : 'Off'}
                      </dd>
                    </div>
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Deno runtime</dt>
                      <dd className="font-mono text-slate-900">
                        {config.includeDeno ? 'Included' : 'Omitted'}
                      </dd>
                    </div>
                    <div className="py-2 flex items-center justify-between gap-2">
                      <dt className="text-slate-500">Active file size</dt>
                      <dd className="font-mono tabular-nums text-slate-900">
                        {formatBytes(activeFile.content)}
                      </dd>
                    </div>
                  </dl>
                </div>
              </aside>

              {/* Code viewer */}
              <div className="lg:col-span-9 min-w-0">
                <CodeViewer file={activeFile} />
              </div>
            </div>
          </div>
        )}

        {activeTab === 'configure' && (
          <ConfigPanel
            config={config}
            onChange={setConfig}
            onReset={() => setConfig(DEFAULT_BOT_CONFIG)}
          />
        )}

        {activeTab === 'simulator' && <SimulatorView config={config} />}

        {activeTab === 'deploy' && (
          <DeployGuideView
            config={config}
            completedSteps={completedSteps}
            onToggleStep={handleToggleStep}
          />
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-4 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
          <span>Standalone bot files also included in /bot/ directory</span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setSelectedFileId('package.json');
                setActiveTab('files');
              }}
              className="hover:text-slate-900 transition-colors"
            >
              package.json
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => {
                setSelectedFileId('index.js');
                setActiveTab('files');
              }}
              className="hover:text-slate-900 transition-colors"
            >
              index.js
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => {
                setSelectedFileId('Dockerfile');
                setActiveTab('files');
              }}
              className="hover:text-slate-900 transition-colors"
            >
              Dockerfile
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
