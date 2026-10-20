import type { MeetingCopilotApi } from '../../preload/preload';
import type {
  AppSettings,
  AssistantMessage,
  AssistantStreamEvent,
  CalendarEvent,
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

  const hint = $('notesHint');
  const setHint = (text: string, isError = false) => {
    hint.textContent = text;
    hint.classList.toggle('error', isError);
  };

  $('btnObsExport').addEventListener('click', async () => {
    const result = await api.obsidian.exportMeeting();
    if (!result.ok) return setHint(result.message ?? 'Falha ao salvar no Obsidian.', true);
    setHint(`Salvo em ${result.path}.`);
    api.obsidian.open(result.path);
  });

  const reviewBtn = $<HTMLButtonElement>('btnReview');
  reviewBtn.addEventListener('click', async () => {
    reviewBtn.disabled = true;
    const started = Date.now();
    const ticker = window.setInterval(() => {
      setHint(`O Claude está avaliando a reunião... ${Math.round((Date.now() - started) / 1000)}s`);
    }, 1000);
    setHint('O Claude está avaliando a reunião...');
    try {
      const result = await api.obsidian.reviewMeeting();
      if (!result.ok) return setHint(result.message ?? 'Falha na avaliação.', true);
      if (result.path) {
        setHint(`Avaliação salva na nota ${result.path}.`);
        api.obsidian.open(result.path);
      } else {
        await navigator.clipboard.writeText(result.review ?? '');
        setHint('Avaliação copiada para a área de transferência (configure o Obsidian em ⚙ para salvar como nota).');
      }
    } finally {
      clearInterval(ticker);
      reviewBtn.disabled = false;
    }
  });

  api.session.onReset(() => setHint(''));
}

// ---------- Meeting context (briefing) ----------
function initContext(): void {
  const fields: Record<keyof Omit<MeetingContext, 'answerLanguage' | 'reference' | 'sourceNote'>, HTMLInputElement | HTMLTextAreaElement> = {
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
  const obsSelect = $<HTMLSelectElement>('obsContextSelect');
  const obsHint = $('obsContextHint');
  // Loaded from Obsidian, not editable in the panel - carried through saves untouched.
  let loaded: Pick<MeetingContext, 'reference' | 'sourceNote'> = { reference: '', sourceNote: '' };

  function setObsHint(text: string, isError = false): void {
    obsHint.textContent = text;
    obsHint.classList.toggle('error', isError);
  }

  function describeSource(): string {
    if (!loaded.sourceNote) return '';
    const size = loaded.reference.length;
    return `Briefing da nota ${loaded.sourceNote}${size ? ` + ${(size / 1000).toFixed(1)}k caracteres de material vinculado` : ''}.`;
  }

  function fill(context: MeetingContext): void {
    for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
      fields[key].value = context[key];
    }
    answerLanguage.value = context.answerLanguage;
    loaded = { reference: context.reference ?? '', sourceNote: context.sourceNote ?? '' };
    if (loaded.sourceNote) {
      obsSelect.value = loaded.sourceNote;
      setObsHint(describeSource());
    }
  }

  async function refreshObsidianNotes(): Promise<void> {
    const result = await api.obsidian.listContexts();
    obsSelect.innerHTML = '';
    if (!result.ok) {
      obsSelect.add(new Option('(Obsidian não configurado)', ''));
      setObsHint(result.message ?? '', true);
      return;
    }
    const notes = result.notes ?? [];
    obsSelect.add(new Option(notes.length ? 'Escolha uma nota de contexto...' : '(nenhuma nota em Contextos/)', ''));
    for (const note of notes) {
      const label = [note.title, note.kind && `· ${note.kind}`].filter(Boolean).join(' ');
      obsSelect.add(new Option(label, note.path));
    }
    if (loaded.sourceNote) obsSelect.value = loaded.sourceNote;
    setObsHint(describeSource() || (notes.length ? '' : 'Crie notas a partir de "_Modelo de contexto" na pasta Contextos do vault.'));
  }

  hydrators.context = () => {
    api.context.get().then(fill);
    refreshObsidianNotes();
    refreshCalendar(false);
  };

  $('btnObsRefresh').addEventListener('click', () => refreshObsidianNotes());
  $('btnObsLoad').addEventListener('click', async () => {
    if (!obsSelect.value) {
      // Empty choice = detach the briefing from its note and drop the linked material.
      if (!loaded.sourceNote) return setObsHint('Escolha uma nota primeiro.', true);
      loaded = { reference: '', sourceNote: '' };
      await api.context.set(collect());
      return setObsHint('Briefing desvinculado da nota do Obsidian (material de referência removido).');
    }
    const result = await api.obsidian.loadContext(obsSelect.value);
    if (!result.ok || !result.context) return setObsHint(result.message ?? 'Falha ao carregar a nota.', true);
    fill(result.context);
    savedHint.textContent = `Contexto carregado às ${new Date().toLocaleTimeString('pt-BR')} - já vale para a próxima pergunta.`;
  });
  $('btnObsOpenNote').addEventListener('click', async () => {
    const result = await api.obsidian.open(obsSelect.value || undefined);
    if (!result.ok) setObsHint(result.message ?? 'Falha ao abrir o Obsidian.', true);
  });

  // ----- Calendar -----
  const calendarList = $('calendarList');
  const calendarHint = $('calendarHint');

  function formatWhen(event: CalendarEvent): string {
    const start = new Date(event.start);
    const today = new Date();
    const tomorrow = new Date(Date.now() + 86_400_000);
    const time = start.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const end = new Date(event.end).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const day =
      start.toDateString() === today.toDateString()
        ? 'Hoje'
        : start.toDateString() === tomorrow.toDateString()
          ? 'Amanhã'
          : start.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
    return `${day} ${time}–${end} · ${event.source}`;
  }

  function button(label: string, title: string, onClick: () => void, primary = false): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = primary ? 'primary-btn' : 'secondary-btn';
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener('click', onClick);
    return btn;
  }

  async function refreshCalendar(force: boolean): Promise<void> {
    const settings = await api.settings.get();
    if (!settings.calendarIcsUrls.trim()) {
      calendarList.innerHTML = '';
      calendarHint.textContent = 'Adicione os links iCal do Outlook/Gmail em ⚙ > Agendas para ver seus próximos compromissos aqui.';
      return;
    }
    calendarHint.textContent = 'Carregando agenda...';
    const { events, errors } = await api.calendar.upcoming(force);
    calendarList.innerHTML = '';
    const now = Date.now();
    for (const event of events.slice(0, 8)) {
      const li = document.createElement('li');
      if (event.start - 15 * 60_000 <= now && event.end >= now) li.classList.add('now');
      const title = document.createElement('span');
      title.className = 'event-title';
      title.textContent = event.title;
      const meta = document.createElement('span');
      meta.className = 'event-meta';
      meta.textContent = formatWhen(event);
      const actions = document.createElement('div');
      actions.className = 'toolbar';
      actions.append(
        button('Preparar no Obsidian', 'Cria (ou abre) a nota de contexto deste evento no Obsidian', async () => {
          const result = await api.calendar.prepare(event);
          if (!result.ok) return setObsHint(result.message ?? 'Falha ao criar a nota.', true);
          await refreshObsidianNotes();
          setObsHint(`Nota de contexto: ${result.path}. Preencha no Obsidian e depois clique em Carregar.`);
        }),
        button('Iniciar reunião', 'Nova reunião com o contexto deste evento', async () => {
          if (!confirm(`Iniciar uma nova reunião para "${event.title}"? A atual fica salva.`)) return;
          const result = await api.calendar.startMeeting(event);
          savedHint.textContent = result.message ?? '';
        }, true)
      );
      if (event.joinUrl) {
        actions.append(button('Entrar', event.joinUrl, () => api.calendar.join(event.joinUrl)));
      }
      li.append(title, meta, actions);
      calendarList.append(li);
    }
    calendarHint.textContent = [events.length ? '' : 'Nenhum compromisso nos próximos 7 dias.', ...errors].filter(Boolean).join(' ');
    calendarHint.classList.toggle('error', errors.length > 0);
  }

  $('btnCalRefresh').addEventListener('click', () => refreshCalendar(true));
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
      ...loaded,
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
  const fields: Record<keyof Pick<AppSettings, 'claudeCliPath' | 'claudeModel' | 'whisperBinaryPath' | 'whisperModelPath' | 'whisperRefineModelPath' | 'dataDir'>, HTMLInputElement> = {
    claudeCliPath: $('cfgClaudeCli'),
    claudeModel: $('cfgClaudeModel'),
    whisperBinaryPath: $('cfgWhisperBin'),
    whisperModelPath: $('cfgWhisperModel'),
    whisperRefineModelPath: $('cfgWhisperRefineModel'),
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
  const obsidianVault = $<HTMLInputElement>('cfgObsidianVault');
  const obsidianFolder = $<HTMLInputElement>('cfgObsidianFolder');
  const obsidianAutoExport = $<HTMLInputElement>('cfgObsidianAutoExport');
  const reviewModel = $<HTMLInputElement>('cfgReviewModel');
  const calendarUrls = $<HTMLTextAreaElement>('cfgCalendarUrls');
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
      fields.whisperRefineModelPath.value = settings.whisperRefineModelPath;
      fields.dataDir.value = settings.dataDir;
      langYou.value = settings.whisperLanguageYou;
      langOthers.value = settings.whisperLanguageOthers;
      keepAudio.checked = settings.keepAudioChunks;
      for (const key of Object.keys(latencyToggles) as Array<keyof typeof latencyToggles>) {
        latencyToggles[key].checked = settings[key];
      }
      obsidianVault.value = settings.obsidianVaultPath;
      obsidianFolder.value = settings.obsidianFolder;
      obsidianAutoExport.checked = settings.obsidianAutoExport;
      reviewModel.value = settings.reviewModel;
      calendarUrls.value = settings.calendarIcsUrls;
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
      whisperRefineModelPath: fields.whisperRefineModelPath.value.trim(),
      dataDir: fields.dataDir.value.trim(),
      whisperLanguageYou: langYou.value as WhisperLang,
      whisperLanguageOthers: langOthers.value as WhisperLang,
      keepAudioChunks: keepAudio.checked,
      whisperServerEnabled: latencyToggles.whisperServerEnabled.checked,
      fastWhisper: latencyToggles.fastWhisper.checked,
      fastClaudeMode: latencyToggles.fastClaudeMode.checked,
      autoAnswerEnabled: latencyToggles.autoAnswerEnabled.checked,
      obsidianVaultPath: obsidianVault.value.trim(),
      obsidianFolder: obsidianFolder.value.trim() || 'Meeting Copilot',
      obsidianAutoExport: obsidianAutoExport.checked,
      reviewModel: reviewModel.value.trim(),
      calendarIcsUrls: calendarUrls.value.trim(),
      glassOpacity: Number(opacity.value) / 100,
      panels,
    });
    applyPanelVisibility(panels);
    alert('Configurações salvas.');
  });

  $('btnOpenSetupWizard').addEventListener('click', () => api.settings.openSetupWizard());

  // Both act on the saved vault path, so save what's typed first.
  async function saveVaultPath(): Promise<void> {
    await api.settings.set({
      obsidianVaultPath: obsidianVault.value.trim(),
      obsidianFolder: obsidianFolder.value.trim() || 'Meeting Copilot',
    });
  }
  $('btnObsSetup').addEventListener('click', async () => {
    await saveVaultPath();
    const result = await api.obsidian.setup();
    alert(result.ok ? result.message : `Obsidian: ${result.message}`);
  });
  $('btnObsOpenDashboard').addEventListener('click', async () => {
    await saveVaultPath();
    const setup = await api.obsidian.setup();
    if (!setup.ok) return alert(`Obsidian: ${setup.message}`);
    await api.obsidian.open();
  });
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
