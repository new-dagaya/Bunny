import { useMemo, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { GeneratedFile } from '../types/botConfig';
import { copyTextToClipboard, downloadSingleFile, formatBytes } from '../utils/download';

interface CodeViewerProps {
  file: GeneratedFile;
}

interface Token {
  text: string;
  className: string;
}

const JS_KEYWORDS = new Set([
  'import',
  'export',
  'from',
  'const',
  'let',
  'var',
  'function',
  'async',
  'await',
  'return',
  'if',
  'else',
  'for',
  'of',
  'in',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'true',
  'false',
  'null',
  'undefined',
  'continue',
  'break',
  'typeof',
  'instanceof',
]);

const DOCKER_KEYWORDS = new Set([
  'FROM',
  'RUN',
  'COPY',
  'WORKDIR',
  'ENV',
  'EXPOSE',
  'CMD',
  'ENTRYPOINT',
  'ARG',
  'LABEL',
]);

function tokenizeLine(line: string, language: GeneratedFile['language']): Token[] {
  const trimmed = line.trimStart();

  if (language === 'dockerfile' || language === 'plaintext') {
    if (trimmed.startsWith('#')) {
      return [{ text: line, className: 'text-slate-500 italic' }];
    }
    if (language === 'dockerfile') {
      const match = line.match(/^([A-Z]+)(\s+.*)?$/);
      if (match && DOCKER_KEYWORDS.has(match[1])) {
        return [
          { text: match[1], className: 'text-sky-400 font-medium' },
          { text: match[2] || '', className: 'text-slate-200' },
        ];
      }
    }
    if (language === 'plaintext' && line.includes('=')) {
      const idx = line.indexOf('=');
      return [
        { text: line.slice(0, idx), className: 'text-sky-300' },
        { text: '=', className: 'text-slate-500' },
        { text: line.slice(idx + 1), className: 'text-emerald-300' },
      ];
    }
    return [{ text: line, className: 'text-slate-200' }];
  }

  if (language === 'markdown') {
    if (trimmed.startsWith('#')) {
      return [{ text: line, className: 'text-sky-300 font-semibold' }];
    }
    if (trimmed.startsWith('```')) {
      return [{ text: line, className: 'text-slate-500' }];
    }
    if (trimmed.startsWith('- ') || /^\d+\.\s/.test(trimmed)) {
      return [{ text: line, className: 'text-slate-200' }];
    }
    return [{ text: line, className: 'text-slate-300' }];
  }

  if (language === 'json') {
    const tokens: Token[] = [];
    const regex = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|\b\d+(?:\.\d+)?\b/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-400' });
      }
      if (match[1]) {
        if (match[2]) {
          tokens.push({ text: match[1], className: 'text-sky-300' });
          tokens.push({ text: match[2], className: 'text-slate-400' });
        } else {
          tokens.push({ text: match[1], className: 'text-emerald-300' });
        }
      } else if (match[3]) {
        tokens.push({ text: match[3], className: 'text-amber-300' });
      } else {
        tokens.push({ text: match[0], className: 'text-amber-300' });
      }
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < line.length) {
      tokens.push({ text: line.slice(lastIndex), className: 'text-slate-400' });
    }
    return tokens.length > 0 ? tokens : [{ text: line, className: 'text-slate-200' }];
  }

  // JavaScript lightweight tokenizer (safe React spans, no HTML injection)
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  ) {
    return [{ text: line, className: 'text-slate-500 italic' }];
  }

  const tokens: Token[] = [];
  const regex =
    /(\/\/.*$|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b\d+(?:_\d+)*(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ text: line.slice(lastIndex, match.index), className: 'text-slate-300' });
    }
    const part = match[0];
    if (part.startsWith('//')) {
      tokens.push({ text: part, className: 'text-slate-500 italic' });
    } else if (part.startsWith("'") || part.startsWith('"') || part.startsWith('`')) {
      tokens.push({ text: part, className: 'text-emerald-300' });
    } else if (/^\d/.test(part)) {
      tokens.push({ text: part, className: 'text-amber-300' });
    } else if (JS_KEYWORDS.has(part)) {
      tokens.push({ text: part, className: 'text-sky-400' });
    } else {
      tokens.push({ text: part, className: 'text-slate-200' });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ text: line.slice(lastIndex), className: 'text-slate-300' });
  }
  return tokens.length > 0 ? tokens : [{ text: line, className: 'text-slate-200' }];
}

export function CodeViewer({ file }: CodeViewerProps) {
  const [copied, setCopied] = useState(false);

  const lines = useMemo(() => file.content.split('\n'), [file.content]);
  const byteSize = useMemo(() => formatBytes(file.content), [file.content]);
  const tokenizedLines = useMemo(
    () => lines.map((line) => tokenizeLine(line, file.language)),
    [lines, file.language]
  );

  async function handleCopy() {
    const ok = await copyTextToClipboard(file.content);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  }

  return (
    <div className="flex flex-col border border-slate-200 rounded-xl overflow-hidden bg-[#0b1120]">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-slate-900 border-b border-slate-800">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 text-sm">
            <span className="font-mono font-medium text-white truncate">{file.filename}</span>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <span className="text-xs font-mono tabular-nums text-slate-400 whitespace-nowrap">
              {lines.length} lines
            </span>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <span className="text-xs font-mono tabular-nums text-slate-400 whitespace-nowrap">
              {byteSize}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-0.5 truncate">{file.summary}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                Copy
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => downloadSingleFile(file.filename, file.content)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-emerald-700 text-white hover:bg-emerald-600 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            <Download className="w-3.5 h-3.5" />
            Save File
          </button>
        </div>
      </div>

      <div className="code-scroll overflow-auto max-h-[68vh] text-[13px] leading-6 font-mono">
        <table className="w-full border-collapse">
          <tbody>
            {tokenizedLines.map((tokens, index) => (
              <tr key={index} className="hover:bg-slate-900/60">
                <td
                  aria-hidden="true"
                  className="select-none text-right pr-4 pl-4 py-0 text-slate-600 tabular-nums align-top w-12"
                >
                  {index + 1}
                </td>
                <td className="pr-6 py-0 whitespace-pre align-top">
                  {tokens.map((token, tokenIdx) => (
                    <span key={tokenIdx} className={token.className}>
                      {token.text}
                    </span>
                  ))}
                  {tokens.length === 0 ? ' ' : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
