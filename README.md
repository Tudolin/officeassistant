# Meeting Copilot

Assistente de reunião desktop (Windows) que fica visível apenas para você —
mesmo compartilhando a tela inteira no Teams, Google Meet ou Zoom — com
ajuda do Claude, transcrição/tradução ao vivo (PT/EN) e modo roteiro.

## ⬇️ Baixar o instalador (.exe)

O instalador Windows é gerado automaticamente pelo GitHub Actions (numa
máquina Windows real) a cada push nesta branch, e publicado na aba
**[Releases](../../releases/tag/latest-build)** deste repositório, sob a
tag `latest-build`:

**→ [github.com/Tudolin/officeassistant/releases/tag/latest-build](https://github.com/Tudolin/officeassistant/releases/tag/latest-build)**

Baixe o arquivo `Meeting Copilot Setup <versão>.exe` na seção "Assets" e
rode no Windows. Ele não é assinado digitalmente, então o **SmartScreen do
Windows** vai avisar "O Windows protegeu o computador" — clique em **Mais
informações > Executar assim mesmo**.

Se ainda não houver nenhum build lá (primeira vez), veja o progresso na aba
**[Actions](../../actions/workflows/build-windows.yml)** do repositório —
o build leva alguns minutos. Depois de instalado, siga o
[docs/SETUP.md](docs/SETUP.md) para configurar o Claude Code CLI e o
whisper.cpp (ou deixe o assistente de configuração do próprio app cuidar
disso no primeiro uso).

## 🧳 Versão portátil (só transcrição)

Para computadores onde não dá para instalar nada (ex.: máquina do trabalho):
**[Meeting Transcriber portátil](../../releases/tag/transcriber-portable)**.
É um ZIP (~1,1 GB, já com whisper.cpp e modelos): extraia, abra
`Meeting Transcriber.exe`, clique em **Gravar** e depois em **Parar e salvar**.
A reunião vira um `.md` em `Transcricoes/`, ao lado do `.exe`, revisado ao
final pelo modelo maior. O botão **Copiar para o Claude** copia um pedido de
resumo, decisões e próximos passos junto com a transcrição. Não usa Claude
CLI, overlay nem Obsidian, e não grava nada fora da própria pasta.

## Recursos

- **Overlay invisível ao compartilhar tela**: usa `setContentProtection`
  (Electron) para ficar oculto de qualquer gravação/compartilhamento de
  tela no Windows, mas 100% visível para você. Visual translúcido tipo
  "vidro fosco" (aero glass), para não tampar o que está atrás.
- **Roda só na bandeja do sistema**: nenhuma janela aparece na barra de
  tarefas (`skipTaskbar` em todas elas); o app fica acessível pelo ícone na
  bandeja (inclusive dentro do menu "mostrar ícones ocultos" do Windows).
- **Assistente de configuração inicial**: ao abrir pela primeira vez (ou a
  qualquer momento em Configurações > "Verificar requisitos..."), o app
  checa se o Claude CLI está instalado/logado e se o whisper.cpp está
  configurado, com botões para instalar/baixar automaticamente o que faltar.
- **Assistente com Claude Code**: pergunte algo e receba a resposta no
  popup, sem sair da chamada. A resposta aparece palavra a palavra enquanto
  o Claude escreve (primeiro texto em ~1,5s), em vez de esperar o fim.
- **Resposta antecipada (`Ctrl+Shift+J`)**: quando alguém te faz uma
  pergunta, o app já começa a respondê-la sozinho assim que a fala é
  transcrita. Ao apertar `Ctrl+Shift+Space` a resposta normalmente já está
  na tela (ou já está sendo escrita), em vez de começar do zero.
- **Contexto da reunião**: antes da call você informa empresa, seu papel,
  objetivo, participantes, histórico, perguntas prováveis e o vocabulário
  (nomes, siglas, jargão). Isso vira o prompt de sistema do assistente — ele
  já sabe de tudo antes da primeira pergunta e responde mais rápido e mais
  certo — e o vocabulário também é enviado ao whisper, que passa a acertar
  nomes próprios e siglas em vez de chutar palavras parecidas.
- **Print + pergunta (`Ctrl+Shift+A`)**: tira um print da tela, manda pro
  Claude e já traz a resposta/solução — ótimo para ajuda em livecoding ou
  para responder uma pergunta que apareceu no compartilhamento.
- **Transcrição local (whisper.cpp)**: transcreve a reunião em PT/EN sem
  enviar áudio para a nuvem, separando "Você" (microfone) de "Outros"
  (áudio do sistema). O corte é por fala, não por relógio: o trecho fecha
  ~0,5s depois que a pessoa para de falar, o modelo fica carregado em
  memória (whisper-server) e silêncio não vira chamada nenhuma — na prática
  ~1s entre a fala terminar e o texto aparecer, contra ~6-12s antes.
- **Transcrição refinada ao final**: com um modelo maior configurado
  (`large-v3-turbo`), ao salvar a reunião o app retranscreve tudo com ele e
  atualiza a nota do Obsidian e a avaliação. Medido em fala real em PT-BR
  com qualidade de chamada: ~28% de palavras erradas ao vivo (`small`) →
  ~18% na nota refinada, sem deixar o ao vivo mais lento.
- **Tradução automática ao vivo**: cada linha transcrita é traduzida
  automaticamente entre PT e EN.
- **Notas da reunião**: anote durante a call; tudo é salvo automaticamente
  por reunião e pode ser exportado em Markdown.
- **Modo roteiro (teleprompter)**: escreva os tópicos da apresentação antes
  e deixe rolando na tela para não se perder.
- **Layout customizável**: posição (arrastar livremente ou escolher um dos
  4 cantos) e transparência do vidro ficam salvas; cada painel (Assistente,
  Transcrição, Tradução, Roteiro, Notas, Contexto) pode ser ligado/desligado.
- **Idioma de transcrição por locutor**: dá pra fixar "Você" (microfone) e
  "Outros" (áudio do sistema) em idiomas diferentes — inclusive travar os
  dois em inglês, ou um em português e o outro em inglês, em vez de sempre
  usar detecção automática.

## Obsidian + agendas: seu "segundo cérebro" de reuniões

O ciclo completo de uma reunião/entrevista passa pelo seu vault do Obsidian
(configure em ⚙ > Obsidian e ⚙ > Agendas):

1. **Agenda (Outlook + Gmail)** — cole o link iCal secreto de cada agenda
   (Outlook: *Publicar um calendário > ICS*; Google: *Endereço secreto no
   formato iCal*). Os próximos 7 dias aparecem na aba **Contexto**, com
   reuniões recorrentes, fuso horário do Outlook e link do Teams/Meet/Zoom.
   Somente leitura, sem OAuth — o link fica só na sua máquina.
2. **Preparar no Obsidian** — cria `Meeting Copilot/Contextos/<data> - <evento>.md`
   já preenchida com participantes, pauta e link, e abre no Obsidian. Ali você
   escreve o briefing e **linka seu material** (`[[Minha arquitetura]]`,
   `[[Histórias STAR]]`, descrição da vaga...), esteja onde estiver no vault.
3. **Carregar / Iniciar reunião** — a nota vira o prompt de sistema do
   assistente, e o conteúdo das notas linkadas vai junto como material de
   referência. O glossário também alimenta o whisper.
4. **Salvar no Obsidian** — a reunião vira uma nota em
   `Meeting Copilot/Reuniões/` com propriedades (data, empresa, categoria,
   nota), link de volta para o contexto (os *backlinks* da nota da empresa
   listam todas as conversas com ela), anotações, respostas do assistente e
   a transcrição. Com "salvar ao clicar em Nova reunião" ligado, isso é
   automático.
5. **Avaliar minhas respostas** — o Claude (modelo mais forte, `sonnet` por
   padrão) lê a transcrição inteira contra o briefing e o seu material e
   escreve na nota: nota geral, pontos fortes/fracos, análise pergunta a
   pergunta com uma resposta melhor, o que estudar e próximos passos.
6. **Painel** — `Meeting Copilot/Painel.md` lista contextos, reuniões e a
   evolução das suas notas nas entrevistas (requer o plugin Dataview).

Um modelo de nota de contexto fica em `Contextos/_Modelo de contexto.md`.
Propriedades reconhecidas: `tipo`, `empresa`, `papel`, `objetivo`,
`participantes`, `glossario`, `idioma` (auto/pt/en), `material` e `evento`;
seções `## Perguntas prováveis` e `## Glossário` são lidas à parte e todo o
resto vira contexto.

## Stack

Electron + TypeScript, sem frameworks de UI (renderer em TS/HTML/CSS puro),
build com esbuild. Transcrição via whisper.cpp local; assistente/tradução
via Claude Code CLI local (sua própria assinatura, sem API key).

## Começando

Veja [docs/SETUP.md](docs/SETUP.md) para o passo a passo completo (instalar
o Claude Code CLI, baixar o whisper.cpp + modelo, rodar e empacotar o app).

```powershell
npm install
npm run dev
```

## Estrutura

```
src/
  main/           processo principal do Electron (janelas, atalhos, IPC, serviços)
    services/      claudeCli, screenshot, whisper, audioPipeline, translation,
                    sessionStore, teleprompter
    windows/        overlayWindow (popup com content protection), audioCaptureWindow
  preload/        pontes contextBridge (overlay e captura de áudio)
  renderer/
    overlay/        UI do popup (abas: assistente, transcrição, tradução, roteiro, notas, config)
    audio/          janela oculta que captura microfone + loopback do sistema
  shared/         tipos e nomes de canais IPC compartilhados
```

## Privacidade

Transcrição roda 100% local via whisper.cpp — o áudio da reunião não sai da
sua máquina. Perguntas ao assistente e traduções são enviadas ao Claude via
Claude Code CLI usando a sua própria assinatura.
