import { spawn } from 'child_process';
import fs from 'fs';
import { systemPreferences } from 'electron';
import { getSettings } from '../config';
import { askClaude } from './claudeCli';

export type RequirementId = 'claude-cli' | 'claude-login' | 'whisper-binary' | 'whisper-model' | 'whisper-refine-model' | 'microphone';

export interface RequirementStatus {
  id: RequirementId;
  label: string;
  ok: boolean;
  detail: string;
}

function runVersionCheck(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, shell: process.platform === 'win32' });
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        child.kill();
        reject(new Error('timeout'));
      }
    }, 8000);
    child.on('error', (err) => {
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`exit code ${code}`));
    });
  });
}

export async function checkClaudeCli(): Promise<RequirementStatus> {
  const settings = getSettings();
  try {
    await runVersionCheck(settings.claudeCliPath, ['--version']);
    return { id: 'claude-cli', label: 'Claude Code CLI instalado', ok: true, detail: 'Encontrado no PATH.' };
  } catch {
    return {
      id: 'claude-cli',
      label: 'Claude Code CLI instalado',
      ok: false,
      detail: `Não foi possível executar "${settings.claudeCliPath} --version".`,
    };
  }
}

export async function checkClaudeLogin(): Promise<RequirementStatus> {
  try {
    const out = await askClaude('Responda apenas com a palavra: ok', { timeoutMs: 20000 });
    const ok = /\bok\b/i.test(out);
    return {
      id: 'claude-login',
      label: 'Login no Claude ativo',
      ok,
      detail: ok ? 'Respondeu corretamente.' : `Resposta inesperada: "${out.slice(0, 120)}"`,
    };
  } catch (err) {
    return {
      id: 'claude-login',
      label: 'Login no Claude ativo',
      ok: false,
      detail: (err as Error).message,
    };
  }
}

export function checkWhisperBinary(): RequirementStatus {
  const settings = getSettings();
  const ok = !!settings.whisperBinaryPath && fs.existsSync(settings.whisperBinaryPath);
  return {
    id: 'whisper-binary',
    label: 'Binário whisper.cpp configurado',
    ok,
    detail: ok ? settings.whisperBinaryPath : 'Não configurado ou arquivo não encontrado.',
  };
}

// tiny/base garble Portuguese badly enough that a meeting transcript becomes
// unusable (and the assistant answers questions nobody asked), so having one
// configured is reported as a problem, with the download buttons to fix it.
const WEAK_MODEL = /ggml-(tiny|base)(\.en)?(-q\d_\d)?\.bin$/i;

export function checkWhisperModel(): RequirementStatus {
  const settings = getSettings();
  const exists = !!settings.whisperModelPath && fs.existsSync(settings.whisperModelPath);
  const weak = exists && WEAK_MODEL.test(settings.whisperModelPath);
  return {
    id: 'whisper-model',
    label: 'Modelo whisper (.bin) configurado',
    ok: exists && !weak,
    detail: !exists
      ? 'Não configurado ou arquivo não encontrado.'
      : weak
        ? `${settings.whisperModelPath} - modelo pequeno demais: transcreve português com muitos erros. Baixe o "small".`
        : settings.whisperModelPath,
  };
}

export function checkWhisperRefineModel(): RequirementStatus {
  const settings = getSettings();
  const ok = !!settings.whisperRefineModelPath && fs.existsSync(settings.whisperRefineModelPath);
  return {
    id: 'whisper-refine-model',
    label: '(Opcional) Modelo maior para refinar a transcrição ao final',
    ok,
    detail: ok
      ? settings.whisperRefineModelPath
      : 'Não configurado. Com ele, a nota da reunião é retranscrita com bem menos erros (medido: ~28% -> ~20% de palavras erradas).',
  };
}

export function checkMicrophone(): RequirementStatus {
  try {
    const status = systemPreferences.getMediaAccessStatus('microphone');
    const ok = status === 'granted' || status === 'unknown';
    return {
      id: 'microphone',
      label: 'Permissão de microfone',
      ok,
      detail:
        status === 'denied'
          ? 'Bloqueada. Ative em Configurações do Windows > Privacidade > Microfone.'
          : `Status: ${status}.`,
    };
  } catch {
    return {
      id: 'microphone',
      label: 'Permissão de microfone',
      ok: true,
      detail: 'Não foi possível verificar automaticamente; será solicitada no primeiro uso.',
    };
  }
}

export async function checkAllRequirements(): Promise<RequirementStatus[]> {
  const [claudeCli, claudeLogin] = await Promise.all([checkClaudeCli(), checkClaudeLogin()]);
  return [claudeCli, claudeLogin, checkWhisperBinary(), checkWhisperModel(), checkWhisperRefineModel(), checkMicrophone()];
}
