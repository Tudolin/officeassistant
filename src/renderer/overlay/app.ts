import type { MeetingCopilotApi } from '../../preload/preload';
import type {
  AppSettings,
  AssistantMessage,
  AssistantStreamEvent,
  MeetingContext,
  OverlayPositionPreset,
  PanelVisibility,
  PoppablePanelId,
  TranscriptLine,
  WhisperLang,
} from '../../shared/types';

declare global {
  interface Window {
    meetingCopilot: MeetingCopilotApi;
  }
}

const api = window.meetingCopilot;

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

// ---------- Panel ownership ----------
// If this window was opened with ?pop=<panelId>, it's a popped-out window
// dedicated to exactly that one panel - no tab bar, always active. Otherwise
// it's the main overlay, which owns every panel except whichever ones are
// currently popped out elsewhere.
const POPPABLE_PANELS: PoppablePanelId[] = ['assistant', 'transcript', 'translation', 'teleprompter', 'notes', 'context'];
const popParam = new URLSearchParams(location.search).get('pop') as PoppablePanelId | null;
const isPoppedWindow = popParam !== null;
const poppedElsewhere = new Set<PoppablePanelId>();

function owns(panelId: PoppablePanelId): boolean {
  return isPoppedWindow ? panelId === popParam : !poppedElsewhere.has(panelId);
}

// Panel-content events arrive broadcast to every window (main + all popped
// windows) - only the window that owns a given panel should touch its DOM,
// otherwise a panel hidden in the main window (because it's popped out
// elsewhere) would keep growing its log forever in the background.
const hydrators: Partial<Record<PoppablePanelId, () => void>> = {};
function hydrate(panelId: PoppablePanelId): void {
  hydrators[panelId]?.();
}

// ---------- Tabs ----------
let applyPanelVisibility: (panels: PanelVisibility) => void = () => undefined;

function initTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'));
  const panels = Array.from(document.querySelectorAll<HTMLElement>('.panel'));

  function tabHideEl(tab: HTMLButtonElement): HTMLElement {
    return (tab.closest('.tab-wrap') as HTMLElement | null) ?? tab;
  }

  function activate(panelId: string) {
    for (const tab of tabs) tab.classList.toggle('active', tab.dataset.panel === panelId);
    for (const panel of panels) panel.classList.toggle('active', panel.dataset.panel === panelId);
  }

  if (isPoppedWindow) {
    // A popped-out window only ever shows the one panel it was opened for -
    // no tab bar, nothing else to switch to.
    $('tabs').hidden = true;
    activate(popParam as string);
    return;
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => activate(tab.dataset.panel as string));
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.pop-btn'))) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      api.overlay.popOut(btn.dataset.panel as PoppablePanelId);
    });
  }

  let lastPanelVisibility: PanelVisibility | null = null;

  function recomputeTabVisibility(panelVisibility: PanelVisibility): void {
    for (const tab of tabs) {
      const id = tab.dataset.panel as keyof PanelVisibility | 'settings';
      if (id === 'settings') continue; // always reachable, so the user can turn panels back on
      tabHideEl(tab).hidden = !panelVisibility[id] || poppedElsewhere.has(id);
    }
    const activeTab = tabs.find((t) => t.classList.contains('active'));
    if (activeTab && tabHideEl(activeTab).hidden) {
      const fallback = tabs.find((t) => !tabHideEl(t).hidden) ?? tabs.find((t) => t.dataset.panel === 'settings');
      if (fallback) activate(fallback.dataset.panel as string);
    }
  }

  applyPanelVisibility = (panelVisibility) => {
    lastPanelVisibility = panelVisibility;
    recomputeTabVisibility(panelVisibility);
  };

  api.overlay.onShowPanel((panelId) => activate(panelId));

  api.overlay.onPopStateChanged(({ panelId, popped }) => {
    if (popped) poppedElsewhere.add(panelId);
    else poppedElsewhere.delete(panelId);
    if (lastPanelVisibility) recomputeTabVisibility(lastPanelVisibility);
    // Docked back in: this window owns the panel again and needs to catch up
    // on whatever happened while it was popped out elsewhere.
    if (!popped) hydrate(panelId);
  });

  api.settings.get().then((settings) => {
    for (const id of POPPABLE_PANELS) {
      if (settings.poppedPanels[id]?.popped) poppedElsewhere.add(id);
    }
    applyPanelVisibility(settings.panels);
  });
}

// ---------- Titlebar ----------
function initTitlebar(): void {
  $('btnHide').addEventListener('click', () => api.overlay.hide());
  $('btnClickThrough').addEventListener('click', () => api.overlay.toggleClickThrough());
  api.overlay.onClickThroughChanged((enabled) => {
    $('statusDot').style.background = enabled ? '#ffd27c' : '';
  });

  if (isPoppedWindow) {
    $('btnHide').hidden = true;
    const dockBtn = $('btnDock');
    dockBtn.hidden = false;
    dockBtn.addEventListener('click', () => api.overlay.dock(popParam as PoppablePanelId));
  }
}

// ---------- Assistant ----------
const MSG_PREFIX: Record<AssistantMessage['kind'], string> = {
  question: 'Você',
  screenshot: 'Print',
  answer: 'Claude',
  auto: 'Claude (antecipado)',
  error: 'Erro',
};

// Answers arrive as a stream of deltas, so each message lives in its own element
// that keeps growing while Claude writes. Keyed by message id so a speculative
// answer and a user-triggered one can never overwrite each other's text.
const streamingElements = new Map<string, HTMLElement>();

function messageElement(kind: AssistantMessage['kind']): HTMLElement {
  const div = document.createElement('div');
  div.className = `msg ${kind}`;
  const prefix = document.createElement('span');
  prefix.className = 'msg-prefix';
  prefix.textContent = `${MSG_PREFIX[kind]}: `;
  const text = document.createElement('span');
  text.className = 'msg-text';
  div.appendChild(prefix);
  div.appendChild(text);
  return div;
}

function appendAssistantMessage(msg: AssistantMessage): HTMLElement {
  const log = $('assistantLog');
  const div = messageElement(msg.kind);
  // Tagged with the message id so an answer that was already streamed in isn't
  // rendered a second time when the same message comes back as a return value.
  div.dataset.msgId = msg.id;
  (div.querySelector('.msg-text') as HTMLElement).textContent = msg.text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

function showLatency(msg: AssistantMessage): void {
  if (msg.kind !== 'answer' && msg.kind !== 'auto') return;
  if (!msg.latencyMs) return;
  $('assistantLatency').textContent = `resposta em ${(msg.latencyMs / 1000).toFixed(1)}s`;
}

function initAssistant(): void {
  const input = $<HTMLInputElement>('assistantInput');
  const log = $('assistantLog');
  const autoToggle = $<HTMLInputElement>('toggleAutoAnswer');

  hydrators.assistant = () => {
    log.innerHTML = '';
    streamingElements.clear();
    api.session.getActive().then((session) => {
      for (const msg of session.assistantLog) appendAssistantMessage(msg);
    });
  };
  if (owns('assistant')) hydrate('assistant');

  // Prompts and answers are both broadcast from main (so a popped-out panel and
  // the main overlay stay in sync), which is why nothing is rendered locally
  // when the user submits.
  api.assistant.onDelta((event: AssistantStreamEvent) => {
    if (!owns('assistant')) return;

    if (!event.done) {
      let el = streamingElements.get(event.id);
      if (!el) {
        // First token of an answer: the "waiting" placeholder has served its
        // purpose and the real text takes over.
        removePlaceholder();
        el = appendAssistantMessage({ id: event.id, timestamp: Date.now(), kind: event.kind, text: '' });
        streamingElements.set(event.id, el);
      }
      const textEl = el.querySelector('.msg-text') as HTMLElement;
      textEl.textContent = (textEl.textContent ?? '') + event.delta;
      log.scrollTop = log.scrollHeight;
      return;
    }

    const existing = streamingElements.get(event.id);
    streamingElements.delete(event.id);
    const finished: AssistantMessage = {
      id: event.id,
      timestamp: Date.now(),
      kind: event.kind,
      text: event.text ?? '',
      latencyMs: event.latencyMs,
    };

    if (existing) {
      // An empty final text means the run was superseded (a newer question came
      // in) - drop the partial text instead of leaving it half-written.
      if (!finished.text) existing.remove();
      else (existing.querySelector('.msg-text') as HTMLElement).textContent = finished.text;
    } else if (finished.text) {
      removePlaceholder();
      appendAssistantMessage(finished);
    }
    showLatency(finished);
  });

  let placeholder: HTMLElement | null = null;
  function showPlaceholder(text: string): void {
    removePlaceholder();
    placeholder = appendAssistantMessage({ id: 'placeholder', timestamp: Date.now(), kind: 'question', text });
  }
  function removePlaceholder(): void {
    placeholder?.remove();
    placeholder = null;
  }

  async function ask() {
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    await api.assistant.ask(question);
  }

  async function screenshotAsk() {
    const question = input.value.trim();
    input.value = '';
    showPlaceholder('(capturando a tela...)');
    await api.assistant.screenshotAsk(question);
  }

  async function answerRecentQuestion() {
    showPlaceholder('(procurando a pergunta no áudio recente...)');
    const answer = await api.assistant.answerRecentQuestion();
    removePlaceholder();
    if (!answer?.text) return;
    // A speculative answer finished before the hotkey was pressed comes straight
    // back here, with its deltas long since rendered - so only render it if this
    // window hasn't already shown it.
    if (!log.querySelector(`[data-msg-id="${answer.id}"]`)) appendAssistantMessage(answer);
    showLatency(answer);
  }

  $('btnAsk').addEventListener('click', ask);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') ask();
  });
  $('btnScreenshot').addEventListener('click', screenshotAsk);

  api.assistant.getAutoAnswer().then((enabled) => (autoToggle.checked = enabled));
  autoToggle.addEventListener('change', () => api.assistant.setAutoAnswer(autoToggle.checked));
  api.overlay.onShortcutToggleAutoAnswer(() => {
    autoToggle.checked = !autoToggle.checked;
    api.assistant.setAutoAnswer(autoToggle.checked);
    $('assistantLatency').textContent = autoToggle.checked
      ? 'resposta antecipada ligada'
      : 'resposta antecipada desligada';
  });

  api.overlay.onShortcutAskClaude(() => {
    if (!isPoppedWindow) api.overlay.showPanel('assistant');
    answerRecentQuestion();
  });
  api.overlay.onShortcutScreenshotAsk(() => {
    if (!isPoppedWindow) api.overlay.showPanel('assistant');
    screenshotAsk();
  });
}

// ---------- Transcript / Translation ----------
const transcriptElements = new Map<string, HTMLElement>();

function renderTranscriptLine(line: TranscriptLine, container: HTMLElement, withTranslation: boolean): HTMLElement {
  const div = document.createElement('div');
  div.className = `transcript-line ${line.speaker}`;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${line.speaker === 'you' ? 'Você' : 'Outros'} · ${new Date(line.timestamp).toLocaleTimeString('pt-BR')}`;
  const text = document.createElement('div');
  text.textContent = line.text;
  div.appendChild(meta);
  div.appendChild(text);
  if (withTranslation && line.translation) {
    const tr = document.createElement('div');
    tr.className = 'translation';
    tr.textContent = line.translation;
    div.appendChild(tr);
  }
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

function initTranscription(): void {
  const toggle = $<HTMLInputElement>('toggleTranscription');
  const transcriptLog = $('transcriptLog');
  const translationLog = $('translationLog');
  const heartbeat = $('transcriptHeartbeat');

  const hydrateTranscription = () => {
    transcriptElements.clear();
    transcriptLog.innerHTML = '';
    translationLog.innerHTML = '';
    api.session.getActive().then((session) => {
      for (const line of session.transcript) {
        const el = renderTranscriptLine(line, transcriptLog, false);
        transcriptElements.set(line.id, el);
        if (line.translation) renderTranscriptLine(line, translationLog, true);
      }
    });
  };
  hydrators.transcript = hydrateTranscription;
  hydrators.translation = hydrateTranscription;
  if (owns('transcript') || owns('translation')) hydrateTranscription();

  api.transcription.getState().then((enabled) => (toggle.checked = enabled));

  toggle.addEventListener('change', () => api.transcription.setEnabled(toggle.checked));
  api.overlay.onShortcutToggleTranscription(() => {
    toggle.checked = !toggle.checked;
    api.transcription.setEnabled(toggle.checked);
    if (!isPoppedWindow) api.overlay.showPanel('transcript');
  });

  api.transcription.onLine((line) => {
    if (!owns('transcript')) return;
    const el = renderTranscriptLine(line, transcriptLog, false);
    transcriptElements.set(line.id, el);
  });

  // Proves the pipeline is alive even when a chunk had no speech to show -
  // otherwise "enabled but nothing appears" looks identical to "broken".
  api.transcription.onHeartbeat((info) => {
    if (!owns('transcript')) return;
    const who = info.speaker === 'you' ? 'Você' : 'Outros';
    const time = new Date(info.timestamp).toLocaleTimeString('pt-BR');
    const lag = info.latencyMs ? ` · ${(info.latencyMs / 1000).toFixed(1)}s de atraso` : '';
    heartbeat.textContent = info.hadSpeech
      ? `Último trecho: ${who} às ${time}${lag}`
      : `Último trecho: ${who} às ${time} (sem fala detectada)`;
  });

  api.diagnostics.onEvent((event) => {
    if (!owns('transcript')) return;
    const div = document.createElement('div');
    div.className = `msg ${event.level}`;
    div.textContent = `[${new Date(event.timestamp).toLocaleTimeString('pt-BR')}] ${event.message}`;
    transcriptLog.appendChild(div);
    transcriptLog.scrollTop = transcriptLog.scrollHeight;
  });

  api.translation.onUpdate((line) => {
    if (!line.translation) return;
    if (owns('translation')) renderTranscriptLine(line, translationLog, true);
    if (owns('transcript')) {
      const existing = transcriptElements.get(line.id);
      if (existing && !existing.querySelector('.translation')) {
        const tr = document.createElement('div');
        tr.className = 'translation';
        tr.textContent = line.translation;
        existing.appendChild(tr);
      }
    }
  });

  const toggleTranslation = $<HTMLInputElement>('toggleTranslation');
  toggleTranslation.addEventListener('change', () => api.translation.setEnabled(toggleTranslation.checked));
  api.overlay.onShortcutToggleTranslation(() => {
    toggleTranslation.checked = !toggleTranslation.checked;
    api.translation.setEnabled(toggleTranslation.checked);
    if (!isPoppedWindow) api.overlay.showPanel('translation');
  });
}

// ---------- Teleprompter ----------
function initTeleprompter(): void {
  const titleInput = $<HTMLInputElement>('teleprompterTitle');
  const edit = $<HTMLTextAreaElement>('teleprompterEdit');
  const view = $('teleprompterView');
  const playBtn = $<HTMLButtonElement>('btnTeleprompterPlay');
  const speed = $<HTMLInputElement>('teleprompterSpeed');

  let scrolling = false;
  let rafId = 0;

  hydrators.teleprompter = () => {
    api.teleprompter.get().then((script) => {
      titleInput.value = script.title;
      edit.value = script.content;
    });
  };
  if (owns('teleprompter')) hydrate('teleprompter');

  function save() {
    api.teleprompter.set({ title: titleInput.value, content: edit.value });
  }
  titleInput.addEventListener('change', save);
  edit.addEventListener('change', save);

  function tick() {
    if (!scrolling) return;
    view.scrollTop += Number(speed.value) / 50;
    rafId = requestAnimationFrame(tick);
  }

  playBtn.addEventListener('click', () => {
    scrolling = !scrolling;
    if (scrolling) {
      view.textContent = edit.value;
      view.hidden = false;
      edit.hidden = true;
      playBtn.textContent = '⏸ Pausar';
      rafId = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(rafId);
      view.hidden = true;
      edit.hidden = false;
      playBtn.textContent = '▶ Rolar';
    }
  });
}

// ---------- Notes ----------
function initNotes(): void {
  const notes = $<HTMLTextAreaElement>('notesEdit');

  hydrators.notes = () => {
    api.session.getActive().then((session) => {
      notes.value = session.notes;
    });
  };
  if (owns('notes')) hydrate('notes');

  let saveTimer = 0;
  notes.addEventListener('input', () => {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => api.session.updateNotes(notes.value), 500);
  });

  $('btnNewMeeting').addEventListener('click', async () => {
    if (!confirm('Iniciar uma nova reunião? A anterior fica salva em disco.')) return;
    // Clearing every window's panels happens via api.session.onReset below,
    // fired from main for every window (this one included) once the new
    // session is created - so no local DOM clearing needed here.
    await api.session.newMeeting();
  });

  $('btnExport').addEventListener('click', async () => {
    const markdown = await api.session.exportMarkdown();
    await navigator.clipboard.writeText(markdown);
    alert('Markdown da reunião copiado para a área de transferência.');
  });
}

// ---------- Meeting context (briefing) ----------
function initContext(): void {
  const fields: Record<keyof Omit<MeetingContext, 'answerLanguage'>, HTMLInputElement | HTMLTextAreaElement> = {
    company: $('ctxCompany'),
    role: $('ctxRole'),
    goal: $('ctxGoal'),
    participants: $('ctxParticipants'),
    background: $('ctxBackground'),
    likelyQuestions: $('ctxLikelyQuestions'),
    glossary: $('ctxGlossary'),
  };
  const answerLanguage = $<HTMLSelectElement>('ctxAnswerLanguage');
  const savedHint = $('contextSavedHint');

  function fill(context: MeetingContext): void {
    for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
      fields[key].value = context[key];
    }
    answerLanguage.value = context.answerLanguage;
  }

  hydrators.context = () => {
    api.context.get().then(fill);
  };
  if (owns('context')) hydrate('context');

  // Edited in a popped-out window, read here (or vice versa).
  api.context.onUpdate((context) => {
    if (owns('context')) fill(context);
  });

  function collect(): MeetingContext {
    return {
      company: fields.company.value,
      role: fields.role.value,
      goal: fields.goal.value,
      participants: fields.participants.value,
      background: fields.background.value,
      likelyQuestions: fields.likelyQuestions.value,
      glossary: fields.glossary.value,
      answerLanguage: answerLanguage.value as MeetingContext['answerLanguage'],
    };
  }

  $('btnSaveContext').addEventListener('click', async () => {
    await api.context.set(collect());
    savedHint.textContent = `Contexto salvo às ${new Date().toLocaleTimeString('pt-BR')} - já vale para a próxima pergunta.`;
  });
}

// ---------- Settings ----------
function applyGlassOpacity(opacity: number): void {
  document.documentElement.style.setProperty('--glass-bg', `rgba(22, 24, 32, ${opacity})`);
  document.documentElement.style.setProperty('--glass-bg-strong', `rgba(22, 24, 32, ${Math.min(1, opacity + 0.2)})`);
}

function initSettings(): void {
  const fields: Record<keyof Pick<AppSettings, 'claudeCliPath' | 'claudeModel' | 'whisperBinaryPath' | 'whisperModelPath' | 'dataDir'>, HTMLInputElement> = {
    claudeCliPath: $('cfgClaudeCli'),
    claudeModel: $('cfgClaudeModel'),
    whisperBinaryPath: $('cfgWhisperBin'),
    whisperModelPath: $('cfgWhisperModel'),
    dataDir: $('cfgDataDir'),
  };
  const langYou = $<HTMLSelectElement>('cfgWhisperLangYou');
  const langOthers = $<HTMLSelectElement>('cfgWhisperLangOthers');
  const keepAudio = $<HTMLInputElement>('cfgKeepAudio');
  const latencyToggles: Record<'whisperServerEnabled' | 'fastWhisper' | 'fastClaudeMode' | 'autoAnswerEnabled', HTMLInputElement> = {
    whisperServerEnabled: $('cfgWhisperServer'),
    fastWhisper: $('cfgFastWhisper'),
    fastClaudeMode: $('cfgFastClaude'),
    autoAnswerEnabled: $('cfgAutoAnswer'),
  };
  const position = $<HTMLSelectElement>('cfgOverlayPosition');
  const opacity = $<HTMLInputElement>('cfgGlassOpacity');
  const panelToggles: Record<keyof PanelVisibility, HTMLInputElement> = {
    assistant: $('cfgPanelAssistant'),
    transcript: $('cfgPanelTranscript'),
    translation: $('cfgPanelTranslation'),
    teleprompter: $('cfgPanelTeleprompter'),
    notes: $('cfgPanelNotes'),
    context: $('cfgPanelContext'),
  };

  function loadSettingsIntoForm(): void {
    api.settings.get().then((settings) => {
      fields.claudeCliPath.value = settings.claudeCliPath;
      fields.claudeModel.value = settings.claudeModel;
      fields.whisperBinaryPath.value = settings.whisperBinaryPath;
      fields.whisperModelPath.value = settings.whisperModelPath;
      fields.dataDir.value = settings.dataDir;
      langYou.value = settings.whisperLanguageYou;
      langOthers.value = settings.whisperLanguageOthers;
      keepAudio.checked = settings.keepAudioChunks;
      for (const key of Object.keys(latencyToggles) as Array<keyof typeof latencyToggles>) {
        latencyToggles[key].checked = settings[key];
      }
      position.value = settings.overlayPositionPreset;
      opacity.value = String(Math.round(settings.glassOpacity * 100));
      applyGlassOpacity(settings.glassOpacity);
      for (const key of Object.keys(panelToggles) as Array<keyof PanelVisibility>) {
        panelToggles[key].checked = settings.panels[key];
      }
    });
  }

  loadSettingsIntoForm();

  // The setup wizard (a separate window) can change these paths - e.g. after
  // downloading whisper.cpp - while the overlay stays open in the background.
  // Without this, the form would still hold the stale values it loaded at
  // startup and "Salvar" would silently overwrite the wizard's changes.
  document.querySelector<HTMLButtonElement>('.tab[data-panel="settings"]')?.addEventListener('click', loadSettingsIntoForm);
  api.overlay.onShowPanel((panelId) => {
    if (panelId === 'settings') loadSettingsIntoForm();
  });

  // Live preview while dragging the slider; the actual save happens on "Salvar".
  opacity.addEventListener('input', () => applyGlassOpacity(Number(opacity.value) / 100));

  position.addEventListener('change', () => {
    api.overlay.setPositionPreset(position.value as OverlayPositionPreset);
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    const panels: PanelVisibility = {
      assistant: panelToggles.assistant.checked,
      transcript: panelToggles.transcript.checked,
      translation: panelToggles.translation.checked,
      teleprompter: panelToggles.teleprompter.checked,
      notes: panelToggles.notes.checked,
      context: panelToggles.context.checked,
    };
    await api.settings.set({
      claudeCliPath: fields.claudeCliPath.value.trim() || 'claude',
      claudeModel: fields.claudeModel.value.trim(),
      whisperBinaryPath: fields.whisperBinaryPath.value.trim(),
      whisperModelPath: fields.whisperModelPath.value.trim(),
      dataDir: fields.dataDir.value.trim(),
      whisperLanguageYou: langYou.value as WhisperLang,
      whisperLanguageOthers: langOthers.value as WhisperLang,
      keepAudioChunks: keepAudio.checked,
      whisperServerEnabled: latencyToggles.whisperServerEnabled.checked,
      fastWhisper: latencyToggles.fastWhisper.checked,
      fastClaudeMode: latencyToggles.fastClaudeMode.checked,
      autoAnswerEnabled: latencyToggles.autoAnswerEnabled.checked,
      glassOpacity: Number(opacity.value) / 100,
      panels,
    });
    applyPanelVisibility(panels);
    alert('Configurações salvas.');
  });

  $('btnOpenSetupWizard').addEventListener('click', () => api.settings.openSetupWizard());
}

initTabs();
initTitlebar();
initAssistant();
initTranscription();
initTeleprompter();
initNotes();
initContext();
initSettings();

// A new meeting clears every window's copy of the shared logs together -
// each window only rebuilds the panels it currently owns.
api.session.onReset(() => {
  for (const id of POPPABLE_PANELS) {
    if (owns(id)) hydrate(id);
  }
});
