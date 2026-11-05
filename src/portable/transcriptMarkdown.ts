import type { TranscriptLine } from '../shared/types';

/**
 * The portable transcriber's only output: one Markdown file per meeting, laid
 * out to be pasted into a chat assistant. Kept free of Electron/IO so it can be
 * exercised directly (see scripts/test-portable.js).
 */

/** Consecutive lines from one speaker closer than this become one paragraph. */
const MERGE_GAP_MS = 20_000;

export interface TranscriptMeta {
  startedAt: number;
  endedAt: number;
  /** Set once the post-meeting pass with the bigger model has rewritten the lines. */
  refined: boolean;
  /** Names/acronyms the user typed in, kept so a reader knows the intended spelling. */
  glossary: string;
}

function hhmmss(ts: number): string {
  return new Date(ts).toLocaleTimeString('pt-BR', { hour12: false });
}

function speakerName(line: TranscriptLine): string {
  return line.speaker === 'you' ? 'Você' : 'Outros';
}

/** Paragraphs of consecutive same-speaker speech, each stamped with its first line's time. */
export function groupTranscript(lines: TranscriptLine[]): Array<{ timestamp: number; speaker: string; text: string }> {
  const groups: Array<{ timestamp: number; last: number; speaker: string; text: string }> = [];
  for (const line of [...lines].sort((a, b) => a.timestamp - b.timestamp)) {
    const prev = groups[groups.length - 1];
    if (prev && prev.speaker === speakerName(line) && line.timestamp - prev.last <= MERGE_GAP_MS) {
      prev.text += ` ${line.text}`;
      prev.last = line.timestamp;
    } else {
      groups.push({ timestamp: line.timestamp, last: line.timestamp, speaker: speakerName(line), text: line.text });
    }
  }
  return groups.map(({ timestamp, speaker, text }) => ({ timestamp, speaker, text }));
}

export function buildTranscriptMarkdown(lines: TranscriptLine[], meta: TranscriptMeta): string {
  const date = new Date(meta.startedAt).toLocaleDateString('pt-BR');
  const minutes = Math.max(1, Math.round((meta.endedAt - meta.startedAt) / 60_000));
  const out = [
    `# Transcrição da reunião - ${date} ${hhmmss(meta.startedAt).slice(0, 5)}`,
    '',
    `- Início: ${hhmmss(meta.startedAt)} · Duração: ~${minutes} min`,
    '- Locutores: **Você** (meu microfone) e **Outros** (áudio da reunião no computador)',
    `- Transcrição automática local (whisper.cpp${meta.refined ? ', revisada com modelo maior ao final' : ''}); pode conter erros, sobretudo em nomes próprios e siglas.`,
  ];
  if (meta.glossary.trim()) out.push(`- Grafia correta de nomes e siglas: ${meta.glossary.trim().replace(/\s*\n\s*/g, ', ')}`);
  out.push('', '---', '');
  for (const group of groupTranscript(lines)) {
    out.push(`**[${hhmmss(group.timestamp)}] ${group.speaker}:** ${group.text}`, '');
  }
  if (lines.length === 0) out.push('_(nenhuma fala transcrita)_', '');
  return out.join('\n');
}

/** What "Copiar para o Claude" puts on the clipboard: an instruction plus the transcript. */
export function buildAssistantPrompt(markdown: string): string {
  return [
    'Abaixo está a transcrição automática de uma reunião de trabalho da qual participei ("Você" sou eu; "Outros" são os demais participantes, misturados num só canal).',
    'A transcrição pode ter erros de reconhecimento: interprete pelo contexto e sinalize quando algo estiver ambíguo em vez de inventar.',
    '',
    'Por favor, me entregue:',
    '1. Resumo executivo (5-8 linhas)',
    '2. Principais pontos discutidos, por tema',
    '3. Decisões tomadas',
    '4. Próximos passos / pendências, com responsável e prazo quando mencionados',
    '5. Dúvidas em aberto e termos técnicos que vale eu pesquisar',
    '',
    markdown,
  ].join('\n');
}
