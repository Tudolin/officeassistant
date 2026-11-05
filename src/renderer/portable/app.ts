import type { PortableApi } from '../../preload/portablePreload';
import type { PortableState } from '../../portable/ipc';
import type { TranscriptLine } from '../../shared/types';

declare global {
  interface Window {
    transcriber: PortableApi;
  }
}

const api = window.transcriber;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const title = $<HTMLInputElement>('title');
const btnRecord = $<HTMLButtonElement>('btnRecord');
const transcript = $('transcript');
const statusEl = $('status');
const dot = $('dot');
const heartbeatText = $('heartbeatText');
const btnCopy = $<HTMLButtonElement>('btnCopy');
const btnOpenFile = $<HTMLButtonElement>('btnOpenFile');
const langYou = $<HTMLSelectElement>('langYou');
const langOthers = $<HTMLSelectElement>('langOthers');
const glossary = $<HTMLTextAreaElement>('glossary');

let current: PortableState | null = null;
let busy = false;

function time(ts: number): string {
  return new Date(ts).toLocaleTimeString('pt-BR', { hour12: false });
}

function appendLine(line: TranscriptLine): void {
  $('empty')?.remove();
  const p = document.createElement('p');
  p.className = `line ${line.speaker}`;
  const t = document.createElement('time');
  t.textContent = time(line.timestamp);
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = line.speaker === 'you' ? 'Você:' : 'Outros:';
  p.append(t, who, document.createTextNode(line.text));
  const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
  transcript.appendChild(p);
  if (atBottom) transcript.scrollTop = transcript.scrollHeight;
}

function appendLog(level: 'info' | 'error', message: string): void {
  const p = document.createElement('p');
  p.className = `log ${level}`;
  p.textContent = `[${time(Date.now())}] ${message}`;
  transcript.appendChild(p);
}

function render(state: PortableState, redrawTranscript = false): void {
  current = state;
  btnRecord.textContent = state.recording ? '■ Parar e salvar' : '● Gravar';
  btnRecord.classList.toggle('recording', state.recording);
  btnRecord.disabled = busy;
  title.disabled = state.recording;
  dot.classList.toggle('on', state.recording);
  if (!state.recording) heartbeatText.textContent = state.refining ? 'Revisando a transcrição...' : 'Parado';
  const hasFile = !!state.outFile && !state.recording;
  btnCopy.disabled = !hasFile;
  btnOpenFile.disabled = !hasFile;
  statusEl.textContent = state.status;
  statusEl.classList.toggle('busy', state.refining);
  $('models').textContent = state.refineModel
    ? `Modelo ao vivo: ${state.liveModel} · revisão ao final: ${state.refineModel}`
    : `Modelo: ${state.liveModel}`;
  if (redrawTranscript) {
    transcript.innerHTML = '';
    if (state.transcript.length === 0) transcript.innerHTML = '<p class="empty" id="empty">Nenhuma fala transcrita ainda.</p>';
    state.transcript.forEach(appendLine);
  }
}

btnRecord.addEventListener('click', async () => {
  busy = true;
  btnRecord.disabled = true;
  try {
    if (current?.recording) {
      btnRecord.textContent = 'Salvando...';
      render(await api.stop(), true);
    } else {
      transcript.innerHTML = '';
      render(await api.start(title.value), true);
    }
  } finally {
    busy = false;
    btnRecord.disabled = false;
  }
});

btnCopy.addEventListener('click', async () => {
  const ok = await api.copyForAssistant();
  btnCopy.textContent = ok ? 'Copiado ✓' : 'Arquivo não encontrado';
  setTimeout(() => (btnCopy.textContent = 'Copiar para o Claude'), 2_000);
});
btnOpenFile.addEventListener('click', () => api.openFile());
$('btnOpenFolder').addEventListener('click', () => api.openFolder());

$('btnSaveOptions').addEventListener('click', async () => {
  await api.setOptions({ languageYou: langYou.value, languageOthers: langOthers.value, glossary: glossary.value });
  $('optionsSaved').textContent = 'Salvo. Vale a partir da próxima frase.';
  setTimeout(() => ($('optionsSaved').textContent = ''), 3_000);
});

api.onLine((line) => {
  if (current?.recording) appendLine(line);
});
// A finished refinement rewrites the lines - redraw them from the new state.
api.onState((state) => render(state, !state.recording));
api.onStatus((message) => (statusEl.textContent = message));
api.onLog((entry) => appendLog(entry.level, entry.message));
api.onHeartbeat((info) => {
  if (!current?.recording) return;
  const who = info.speaker === 'you' ? 'Você' : 'Outros';
  const lag = info.latencyMs ? ` · ${(info.latencyMs / 1000).toFixed(1)}s de atraso` : '';
  heartbeatText.textContent = `Gravando · último trecho: ${who}${info.hadSpeech ? '' : ' (sem fala)'}${lag}`;
});

api.getOptions().then((options) => {
  langYou.value = options.languageYou;
  langOthers.value = options.languageOthers;
  glossary.value = options.glossary;
});
api.getState().then((state) => render(state, state.transcript.length > 0));
