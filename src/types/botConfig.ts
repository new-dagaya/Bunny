export interface BotConfig {
  botName: string;
  packageName: string;
  commandPrefix: string;
  songCommand: string;
  pairingPhoneHint: string;
  authFolder: string;
  port: number;
  healthMessage: string;
  enableSongDownloader: boolean;
  audioQuality: '128K' | '192K' | '320K';
  maxSongMinutes: number;
  enableStatusSaver: boolean;
  ignoreSelfStatus: boolean;
  statusCaptionHeader: string;
  includeDeno: boolean;
  logLevel: 'silent' | 'error' | 'warn' | 'info';
}

export const DEFAULT_BOT_CONFIG: BotConfig = {
  botName: 'Render WA Bot',
  packageName: 'whatsapp-render-bot',
  commandPrefix: '.',
  songCommand: 'song',
  pairingPhoneHint: '15551234567',
  authFolder: 'auth_info',
  port: 3000,
  healthMessage: 'Bot is Running!',
  enableSongDownloader: true,
  audioQuality: '192K',
  maxSongMinutes: 15,
  enableStatusSaver: true,
  ignoreSelfStatus: true,
  statusCaptionHeader: 'Saved Status Update',
  includeDeno: true,
  logLevel: 'silent',
};

export interface GeneratedFile {
  id: string;
  filename: string;
  language: 'json' | 'javascript' | 'dockerfile' | 'plaintext' | 'markdown';
  summary: string;
  required: boolean;
  content: string;
}

export interface DeployChecklistItem {
  id: string;
  title: string;
  detail: string;
  tip?: string;
}
