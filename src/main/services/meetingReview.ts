import { getSettings } from '../config';
import { askClaude } from './claudeCli';
import { transcriptForReview } from './obsidianMarkdown';
import type { MeetingContext, MeetingSession } from '../../shared/types';

/**
 * Post-meeting coaching: Claude reads the whole transcript against the
 * briefing and the user's own study notes and grades how the user answered.
 * Runs after the call, so it uses the stronger review model and has minutes,
 * not seconds, to answer.
 */

const REVIEW_SYSTEM_PROMPT = [
  'You are a senior interview and meeting coach reviewing the transcript of a meeting the user just had.',
  'Be specific and honest: quote what the user actually said, point out exactly what was weak, and show a better answer.',
  'Judge only the user (lines marked VOCÊ). The transcript is raw speech-to-text: ignore transcription noise and misheard words, and do not penalize the user for them.',
  'Write in Brazilian Portuguese, in Obsidian-flavored Markdown. Use only ### and #### headings (the note already has its own # and ## headings).',
].join('\n');

function briefingBlock(context: MeetingContext): string {
  const lines: string[] = [];
  const field = (label: string, value: string) => {
    if (value.trim()) lines.push(`${label}: ${value.trim()}`);
  };
  field('Empresa/cliente', context.company);
  field('Papel do usuário', context.role);
  field('Objetivo', context.goal);
  field('Participantes', context.participants);
  field('Contexto', context.background);
  field('Perguntas esperadas', context.likelyQuestions);
  if (context.reference.trim()) lines.push('Material de estudo do usuário (notas dele):', context.reference.trim());
  return lines.join('\n');
}

export function buildReviewPrompt(session: MeetingSession, context: MeetingContext): string {
  const briefing = briefingBlock(context);
  return [
    briefing ? `<briefing>\n${briefing}\n</briefing>` : '<briefing>(nenhum)</briefing>',
    '',
    session.notes.trim() ? `<anotacoes_do_usuario>\n${session.notes.trim()}\n</anotacoes_do_usuario>\n` : '',
    `<transcricao>\n${transcriptForReview(session)}\n</transcricao>`,
    '',
    'Avalie o desempenho do usuário nesta reunião. Responda exatamente nesta estrutura:',
    '',
    '**Nota geral: X/10** - uma frase justificando.',
    '',
    '### Pontos fortes',
    '- 2 a 4 itens concretos, citando falas.',
    '',
    '### Pontos a melhorar',
    '- 2 a 5 itens concretos e acionáveis.',
    '',
    '### Pergunta a pergunta',
    'Para cada pergunta relevante feita ao usuário:',
    '#### <a pergunta, resumida>',
    '- **O que você respondeu:** resumo fiel em 1-2 frases.',
    '- **Avaliação:** o que faltou ou estava errado (técnico, estrutura, clareza, exemplos).',
    '- **Resposta melhor:** como responder (use o material de estudo do usuário quando se aplicar; para comportamentais, use STAR).',
    '',
    '### O que estudar',
    '- Lacunas de conhecimento que apareceram, em ordem de prioridade.',
    '',
    '### Próximos passos',
    '- Follow-ups combinados, pendências e o que preparar para a próxima conversa com essa empresa.',
  ].join('\n');
}

export async function reviewMeeting(session: MeetingSession, context: MeetingContext): Promise<string> {
  if (!session.transcript.some((line) => line.speaker === 'you')) {
    throw new Error('Não há falas suas na transcrição desta reunião para avaliar.');
  }
  const review = await askClaude(buildReviewPrompt(session, context), {
    model: getSettings().reviewModel || undefined,
    systemPrompt: REVIEW_SYSTEM_PROMPT,
    // A full meeting transcript is far past Windows' 32k command-line limit.
    promptViaStdin: true,
    timeoutMs: 5 * 60_000,
  });
  if (!review.trim()) throw new Error('O Claude não retornou nenhuma avaliação.');
  return review.trim();
}
