import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { BotConfig } from '../types/botConfig';
import { DEPLOY_CHECKLIST } from '../data/botTemplates';
import { copyTextToClipboard } from '../utils/download';

interface DeployGuideViewProps {
  config: BotConfig;
  completedSteps: string[];
  onToggleStep: (id: string) => void;
}

export function DeployGuideView({
  config,
  completedSteps,
  onToggleStep,
}: DeployGuideViewProps) {
  const [copiedEnv, setCopiedEnv] = useState(false);

  const cleanedPhone = config.pairingPhoneHint.replace(/\D/g, '') || '15551234567';
  const envSnippet = [
    `PHONE_NUMBER=${cleanedPhone}`,
    `PORT=${config.port}`,
    `AUTH_DIR=${config.authFolder.trim() || 'auth_info'}`,
    `COMMAND_PREFIX=${config.commandPrefix.trim() || '.'}`,
    `LOG_LEVEL=${config.logLevel}`,
  ].join('\n');

  async function handleCopyEnv() {
    const ok = await copyTextToClipboard(envSnippet);
    if (ok) {
      setCopiedEnv(true);
      setTimeout(() => setCopiedEnv(false), 1800);
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 pb-5 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">
            Render Docker Deployment Guide
          </h2>
          <p className="text-sm text-slate-600 mt-1">
            Follow these steps to run your bot continuously on Render with UptimeRobot pings.
          </p>
        </div>

        <div className="text-xs font-mono tabular-nums text-slate-600">
          {completedSteps.length} / {DEPLOY_CHECKLIST.length} steps checked
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        <div className="lg:col-span-7 space-y-3">
          {DEPLOY_CHECKLIST.map((step, index) => {
            const done = completedSteps.includes(step.id);
            return (
              <button
                key={step.id}
                type="button"
                onClick={() => onToggleStep(step.id)}
                className={`w-full text-left flex items-start gap-4 p-4 rounded-xl border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${
                  done
                    ? 'bg-emerald-50/60 border-emerald-200'
                    : 'bg-white border-slate-200 hover:border-slate-300'
                }`}
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs font-medium transition-colors ${
                    done
                      ? 'bg-emerald-700 border-emerald-700 text-white'
                      : 'border-slate-300 bg-white text-transparent'
                  }`}
                  aria-hidden="true"
                >
                  <Check className="w-3.5 h-3.5" />
                </span>

                <div className="min-w-0 space-y-1">
                  <div className="flex items-baseline gap-2">
                    <span className="text-xs font-mono tabular-nums text-slate-500">
                      0{index + 1}.
                    </span>
                    <span
                      className={`text-sm font-semibold ${
                        done ? 'text-emerald-950 line-through decoration-emerald-600/50' : 'text-slate-900'
                      }`}
                    >
                      {step.title}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">{step.detail}</p>
                  {step.tip && (
                    <p className="text-xs font-mono text-slate-500 pt-0.5">{step.tip}</p>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <div className="lg:col-span-5 space-y-6">
          <section className="border border-slate-200 rounded-xl overflow-hidden bg-[#0b1120]">
            <div className="flex items-center justify-between px-4 py-3 bg-slate-900 border-b border-slate-800">
              <span className="text-xs font-medium text-slate-200">
                Render Environment Variables
              </span>
              <button
                type="button"
                onClick={handleCopyEnv}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md bg-slate-800 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                {copiedEnv ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    Copy
                  </>
                )}
              </button>
            </div>
            <pre className="p-4 text-xs font-mono leading-6 text-emerald-300 overflow-x-auto">
              {envSnippet}
            </pre>
          </section>

          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-slate-900">UptimeRobot Monitor Settings</h3>
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-slate-100">
                <tr>
                  <td className="px-4 py-2.5 text-slate-500">Monitor Type</td>
                  <td className="px-4 py-2.5 font-mono text-right text-slate-900">HTTP(s)</td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 text-slate-500">Target URL</td>
                  <td className="px-4 py-2.5 font-mono text-right text-slate-900">
                    https://&lt;service&gt;.onrender.com/
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 text-slate-500">Interval</td>
                  <td className="px-4 py-2.5 font-mono tabular-nums text-right text-slate-900">
                    5 minutes
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 text-slate-500">Expected Status</td>
                  <td className="px-4 py-2.5 font-mono tabular-nums text-right text-slate-900">
                    200 OK
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 text-slate-500">Response Body</td>
                  <td className="px-4 py-2.5 font-mono text-right text-slate-900">
                    {config.healthMessage}
                  </td>
                </tr>
              </tbody>
            </table>
          </section>
        </div>
      </div>
    </div>
  );
}
