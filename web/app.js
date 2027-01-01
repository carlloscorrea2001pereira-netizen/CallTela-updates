'use strict';

/* Call do Rato — call de voz + transmissão de tela até 4K.
   Modo servidor (LiveKit, 1.7.1) quando configurado; senão, modo
   direto ponto a ponto (WebRTC / PeerJS) de sempre, como fallback.
   1.7.1: servidor configurado NÃO inicia P2P/sonda/pré-aquecimento;
   peers registrados com teto e destruídos em todo cancelamento. */

const $ = (id) => document.getElementById(id);
/* 1.7.14: icones SVG do sprite do index.html (sem emoji como icone). */
function iconSvg(name, cls) {
  return '<svg class="' + (cls || 'ic') + '" aria-hidden="true">'
    + '<use href="#i-' + name + '"></use></svg>';
}
function setIcon(el, name) { if (el) el.innerHTML = iconSvg(name); }
/* 1.7.35: foto de quem esta na call nao some fora da call. A
   presenca sobrescrevia o profileHash antes da comparacao, entao o
   profile-request nunca saia e o lobby ficava so com a letra; agora
   o pedido compara com o hash APLICADO, a foto conhecida fica em
   cache entre sair/voltar e campo vazio nao apaga foto conhecida.
   1.7.34: segunda auditoria (roster sem loop, tetos em dado
   remoto, timestamps futuros, convite com espacos, ping velho
   nao fica, tile antigo nao duplica audio).
   1.7.33: clicar na live de outra pessoa abre ela no palco mesmo
   com a minha transmissao aberta (minha tela nao rouba o foco).
   1.7.32: soundboard nao duplica na live com audio do sistema.
   1.7.31: olho magico mostrar/ocultar senha em todos os campos de
   senha (login/criar conta e trocar senha). Volta a ocultar ao
   fechar as Configuracoes, trocar de aba e apos sucesso. */
const PASSWORD_FIELD_IDS = ['account-password-input',
  'account-current-password-input', 'account-new-password-input',
  'account-new-password2-input'];
function setPasswordVisible(id, visible) {
  const input = $(id);
  if (!input) return;
  input.type = visible ? 'text' : 'password';
  const eye = $(id + '-eye');
  if (eye) {
    const label = visible ? 'Ocultar senha' : 'Mostrar senha';
    eye.setAttribute('aria-label', label);
    eye.setAttribute('aria-pressed', visible ? 'true' : 'false');
    eye.setAttribute('title', label);
    eye.innerHTML = iconSvg(visible ? 'eye-off' : 'eye');
  }
}
function togglePasswordVisibility(id) {
  const input = $(id);
  if (!input) return;
  setPasswordVisible(id, input.type !== 'text');
}
function hideAllPasswords() {
  for (const id of PASSWORD_FIELD_IDS) setPasswordVisible(id, false);
}
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];
// Relay TURN público (Open Relay Project, autenticação temporária documentada
// pelo provedor). Ele só entra em ação quando a conexão direta entre as
// redes é bloqueada (NAT/CGNAT/firewall); a mídia continua criptografada
// de ponta a ponta (DTLS-SRTP), o relay não consegue ler áudio nem tela.
const TURN_HOST = 'staticauth.openrelay.metered.ca';
const TURN_SECRET = 'openrelayprojectsecret';
let cachedIceServers = null;

async function buildIceServers() {
  if (cachedIceServers) return cachedIceServers;
  try {
    // Credencial temporária coturn (use-auth-secret):
    // username = timestamp de expiração; credential = base64(HMAC-SHA1(secret, username))
    const username = String(Math.floor(Date.now() / 1000) + 24 * 60 * 60);
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(TURN_SECRET),
      { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username));
    const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
    cachedIceServers = STUN_SERVERS.concat([{
      urls: [
        'turn:' + TURN_HOST + ':80?transport=udp',
        'turn:' + TURN_HOST + ':80?transport=tcp',
        'turn:' + TURN_HOST + ':443?transport=udp',
        'turn:' + TURN_HOST + ':443?transport=tcp',
        'turns:' + TURN_HOST + ':443?transport=tcp'
      ],
      username: username,
      credential: credential
    }, {
      // Relay público do próprio PeerJS, como caminho alternativo extra.
      urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
      username: 'peerjs',
      credential: 'peerjsp'
    }]);
  } catch (e) {
    // Sem relay a call direta continua funcionando; não quebra a criação da sala.
    cachedIceServers = STUN_SERVERS.slice();
  }
  return cachedIceServers;
}

const state = {
  peer: null,
  myId: null,
  myName: '',
  isHost: false,
  roomCode: '',
  hostId: null,
  entryMode: 'room',       // 'room' (código avulso) ou 'group' (grupo fixo local)
  groupName: '',
  discoveryPeer: null,     // Peer extra que reabre a entrada do grupo
  discoveryConnId: null,   // id de descoberta do outro lado (não é participante)
  groupHostId: null,
  groupClaimTimer: null,
  groupDiscoveryState: 'none', // none|opener|claiming|discovery|other|unknown
  groupClaimAttempts: 0,
  groupClaimLastError: '',
  groupClaiming: false,
  groupClaimDeadline: 0,
  groupClaimAnnounced: false,
  groupClaimRetryMs: 3000,
  groupClaimNextTryAt: 0,    // backoff silencioso entre tentativas automáticas
  groupClaimBackoffMs: 20000,
  groupClaimPeerId: null,    // outra pessoa que anunciou estar reabrindo
  groupClaimPeerAt: 0,
  groupClaimAbort: false,    // ceder para quem tem prioridade na eleição
  discoveryNotice: '',       // ''|reopening|open|failed (chat só na transição)
  entryBannerShown: false,
  lastSystemChatText: '',
  lastSystemChatAt: 0,
  groupJoinAttemptTimeoutMs: 8000,
  groupJoinTotalMs: 90000,
  joinResolve: null,
  joinReject: null,
  joined: false,
  leaving: false,
  micStream: null,
  screenStream: null,
  muted: false,          // efetivo (manual ou push-to-talk solto)
  manualMuted: false,    // mute do botao/atalho
  pttHeld: false,        // tecla do push-to-talk segurada agora
  deafened: false,
  sharing: false,
  shareSessionId: null,    // id da MINHA transmissão atual (muda a cada start)
  shareSourceKind: '',     // 'screen' (tela inteira) ou 'window' (janela)
  stateSeq: 0,             // sequência das minhas mensagens de presença/tela
  localShareMutedTimer: null,
  participants: new Map(), // id -> {id, name, muted, sharing, shareSessionId, stateSeq, isHost, lastSeenAt, lastMediaAt}
  dataConns: new Map(),    // id -> DataConnection
  voiceCalls: new Map(),   // id -> MediaConnection
  screenOutCalls: new Map(), // id -> MediaConnection da MINHA tela para o outro
  screenInCalls: new Map(),  // id -> MediaConnection da tela do outro para mim
  screenOutAttempts: new Map(), // id -> info da MINHA tela p/ ele (modo/tentativas/motivo; fica após fechar)
  screenInInfo: new Map(),     // id -> info da tela DELE aqui (pull/push/tentativas/motivo; fica após fechar)
  dummyPullStream: null,       // stream mínimo p/ o espectador iniciar a chamada (pull)
  suppressedShares: new Map(),  // id -> sessionId cuja tela falhou (não recriar tile)
  shares: new Map(),       // ownerId -> {stream, name, local, sessionId, startedAt, overlay, framesSeen, ...}
  focusedShareId: null,
  shareAudioDuck: null, // 1.7.33 ducking do audio da live sob voz
  shareAudioDuckGain: 1,
  watchingShareIds: new Set(), // transmissões abertas por mim (clique p/ assistir)
  shareWatchers: new Map(), // ownerId -> Set(watcherId) quem assiste cada live (1.7.8)
  cssFullscreenOwnerId: null,
  fullscreenMode: null, // 'native' | 'css' | null
  fullscreenLastError: '',
  fullscreenBusy: false,
  analysers: new Map(),    // só o MEU microfone (nunca streams remotos)
  voiceRetries: new Map(),
  voiceInfo: new Map(),    // id -> {status, streamReceived, attempts, initiator, startedAt, connectedAt, lastBytesReceived, lastBytesAt, retryRequests}
  voiceTimers: new Map(),  // id -> {streamTimer, disconnectTimer, retryTimer, checkTimer}
  voiceStatusAnnounced: new Map(), // id -> último status anunciado no chat (evita spam)
  remoteAudioLevel: new Map(), // id -> nível 0..1 via getStats (inbound-rtp)
  micDeviceId: '',
  micDeviceLabel: '',
  appVersion: '',
  // Atualização automática (1.6.1+): versão nova detectada ao abrir.
  // Obrigatória bloqueia a entrada na sala até atualizar.
  updateRequired: null, // {version, notes, mandatory, applyFailed} ou null
  updateBypassed: false, // 1.7.37: entrou mesmo assim apos falha de troca
  updateApplying: false,
  audioCtx: null,
  joinTimer: null,
  joinRetryTimer: null,
  joinAttempt: 0,
  joinSettled: false,
  profile: null,           // meu perfil local (foto/banner/nome/@/status/cor)
  profileDraft: null,      // rascunho na tela de configurações
  settings: null,          // voz/aparência locais
  selectedGroupCode: '',
  groupDraft: null,        // foto/banner em edição do grupo
  micGainNode: null,
  micCompressorNode: null,
  micLimiterNode: null,
  micRawStream: null,
  micSourceNode: null,     // fonte WebAudio do ganho (quando processado)
  micProcessed: false,     // true = enviado via ganho/WebAudio; false = trilha crua direta
  micAudioCtx: null,       // contexto 48 kHz do microfone (RNNoise exige)
  micNoiseNode: null,      // AudioWorklet RNNoise quando supressao forte ativa
  micNoiseModeActive: 'nativa', // forte|nativa|desligada|crua (efetivo agora)
  micNoiseFallbackReason: '',
  micWorkletReady: false,
  micWorkletCtx: null,
  micForceRaw: false,      // watchdog detectou envio silencioso: enviar cru
  micLevel: 0,             // nível da trilha EXATA enviada (indicador)
  micRawLevel: 0,          // nível do microfone cru (watchdog/diagnóstico)
  micRawAnalyser: null,
  micSwitchPromise: null,
  micRecoveries: [],       // horários das recuperações automáticas
  micSilentSince: 0,
  micSilentWarnedAt: 0,
  micSendBaseline: new Map(), // id -> pacotes enviados quando começou a falar
  micLastSwitchAt: 0,
  micLastSwitchReason: '',
  soundPresence: new Set(), // ids já anunciados p/ som de entrar/sair (dedupe)
  ownJoinSoundPlayed: false,
  callSoundGain: null,      // ganho mestre dos sons de entrar/sair
  callSoundDest: null,      // destino p/ tocar no alto-falante escolhido
  callSoundAudio: null,
  profileRequests: new Map(), // id -> {hash, at} já pedido (retry apos 15s)
  profileCache: new Map(), // chave da pessoa -> ultimo perfil conhecido (foto fora da call)
  groupIdentityRequests: new Map(), // id -> hash da identidade já pedido
  groupJoinCycles: 0,       // ciclos guest/claim da última entrada no grupo
  groupJoinLastError: '',   // último erro tipado da entrada no grupo
  groupEntryLog: [],        // tentativas de entrada (principal/alternativas)
  // Entrada rápida (1.4.1): corrida paralela entre entradas guest e
  // reversa, caminho lembrado por grupo/canal e pré-aquecimento da
  // sinalização quando a sonda confirma gente na call.
  entryRace: null,          // corrida de entrada em andamento
  entryTimings: [],         // tempos por caminho da última entrada
  entryTimeline: [],        // linha do tempo da entrada (diagnóstico 2 lados)
  entryCycle: 0,
  entryNextRetryAt: 0,
  entryStartedAt: 0,
  entryStatusTimer: null,
  entryWinningPath: '',
  entryGuestFailQueue: [],  // peer-unavailable aguardando atribuição
  entryPrewarm: null,       // {key, peer, myId, at, timer}
  enteringGroupCode: '',    // grupo em processo de entrada (sonda espera)
  entryAttemptSeq: 0,       // cancela entrada em andamento (excluir/trocar)
  entryProbeFail: null,
  entrySelfProbeAt: 0,
  entryWatchdogLogAt: 0,
  peerRepairing: false,
  entryPeers: new Map(),    // slot -> Peer de entrada alternativa que eu seguro
  entrySlotNextTryAt: new Map(), // slot -> quando tentar reivindicar de novo
  entrySlotClaiming: new Set(),
  versionWarned: new Set(), // ids já avisados de versão diferente
  autoMergeAt: 0,           // última fusão automática de call duplicada
  // Presença fora da call (1.0.9): última lista conhecida de quem está
  // na call de cada grupo, obtida por sonda curta a quem segura a
  // entrada — sem entrar na call, sem mídia e sem virar participante.
  presenceProbes: new Map(), // código -> {status, roster, checkedAt, ...}
  presenceProbeSeq: 0,
  presenceServedCount: 0,    // sondas respondidas por mim (diagnóstico)
  presenceServedAt: 0,
  presenceProbeHits: [],     // horários p/ limite de sondas (antiabuso)
  // Entrada reversa (1.1.1): quem não consegue fechar a conexão de
  // dados iniciando (padrão Braus: iniciado por ele falha, iniciado
  // por quem já está dentro fecha) espera num slot de rendezvous
  // j1..j4 derivado do código; quem está na call varre os slots e
  // INICIA a conexão com quem espera.
  reverseJoin: null,         // {code, slot, peer, nonce, intent, acceptedFrom, acceptAt}
  joinSlotScanning: false,
  joinSlotLastScanAt: 0,
  joinSlotNextScanAt: 0,
  joinSlotScanTimer: null,
  joinSlotIdleScans: 0,      // varreduras seguidas sem ninguém esperando
  joinSlotHintAt: 0,         // último sinal de alguém querendo entrar
  joinSlotScanPausedUntil: 0,
  joinSlotScanLog: [],       // última varredura de slots (diagnóstico)
  joinSlotScanCount: 0,
  joinSlotLastScanMs: 0,
  joinSlotScanPending: false,
  joinSlotServedCount: 0,    // entradas reversas que eu iniciei
  slotCheckFail: null,       // callback p/ peer-unavailable da varredura
  slotCheckFailQueue: [],    // varredura paralela: um por slot vazio
  pendingJoinAnnounce: new Map(), // id -> anúncio de entrada aguardando confirmação
  dataInitiatorPref: new Map(), // id -> 'me'|'remote' (sentido de dados que fecha)
  activeTextChannel: 'geral', // 'geral' (conversa) ou 'logs' (sistema)
  logErrorCount: 0,
  voiceChannelId: 'geral', // canal de voz atual dentro do grupo
  voiceChannelName: 'Geral',
  callCode: '', // código efetivo da call (grupo + canal de voz)
  editingVoiceChannelId: null,
  pendingChannelSwitch: null,
  // Estabilidade (1.3.0): qualidade da tela + qualidade de conexão.
  screenQualityLevel: 0, // 0=4K 1=1080p 2=720p 3=480p (efetivo agora)
  screenQualityGoodChecks: 0,
  screenQualityBadChecks: 0,
  screenQualityChangedAt: 0,
  screenOutStats: new Map(), // id -> {bytes, frames, at, bitrateKbps}
  connectionQuality: new Map(), // id -> {label, rttMs, jitterMs, lossPct, at}
  // Manter grupo online (1.3.0): anfitrião mutado segurando a entrada.
  hostKeepOnlineCode: '', // grupo que deve ficar online neste PC
  hostOnlineActive: false,
  hostOnlineAttempts: 0,
  hostOnlineNextTryAt: 0,
  hostOnlineTimer: null,
  autoStartKnown: null,
  // Chat 1.4.0: arquivos/imagens, histórico local e notificações.
  chatScopeKey: '',
  chatEntryIds: new Set(),
  chatEntries: new Map(),   // id -> entry (reacoes/fixar/responder)
  replyTo: null,            // {id, author, text} respondendo agora
  chatSearchTerm: '',
  soundboardLastBy: new Map(), // remoteId -> ultimo som (anti-spam)
  soundboardLastSentAt: 0,
  customSounds: [],           // biblioteca local de audios personalizados
  customSoundsLoaded: false,
  soundboardPending: null,    // audio importado aguardando nome/salvar
  soundboardEditingId: '',    // audio proprio sendo renomeado
  soundboardSearch: '',
  soundboardActiveSources: new Set(), // fontes tocando neste PC (1.7.32)
  shortcutCapture: null,    // 'ptt'|'mute'|'deafen' aguardando tecla
  globalShortcutsOk: {},    // {mute:bool, deafen:bool} registrados
  declinedFileIds: new Set(), // arquivos recusados (1.7.3: sem envio de arquivo)
  lastNotifyAt: 0,
  // Fantasma/reentrada (1.5.2): sessao nova da mesma pessoa substitui
  // a antiga; queda de internet com retorno reentra sozinho na sala.
  mySessionId: '',
  ghostEvictions: [],       // {name, reason, at} p/ diagnostico
  sessionTakeovers: 0,
  netDroppedAt: 0,
  autoRejoinTimer: null,
  autoRejoining: false,
  wasInCallCode: '',
  // Modo servidor LiveKit (1.7.0): 'livekit' quando conectado ao
  // servidor configurado; 'p2p' no modo direto/fallback de sempre.
  transportMode: 'p2p',
  lkRoom: null,
  lkIdentity: '',
  lkRoomName: '',
  lkStatus: '',
  lkConnecting: false,
  lkMicPublication: null,
  lkMicStats: { packetsSent: null, bytesSent: null, audioLevel: null, at: 0 },
  lkTransport: null, // {localType, protocol, relayProtocol, jitterBufferMs, at}
  lkEntryMs: null,
  lkMicPublishError: '',
  lkScreenPublications: [],
  lkScreenPubs: new Map(), // identity -> {video: publication, audio: publication}
  lkRemoteScreenTracks: new Map(), // identity -> {video: track, audio: track}
  lkDataChunks: new Map(), // id -> {parts:[], total, from, at}
  lkSpeakingIds: new Set(),
  lkLobby: false, lkLobbyCode: '', lkLobbyTimer: null, lkLobbyHeartbeat: null,
  rosterTimer: null, rosterSentHash: '',
  // 1.7.1: registro/teto de peers P2P e trava do modo servidor.
  livePeers: new Set(),     // todo Peer criado e ainda não destruído
  peerStats: { created: 0, destroyed: 0, peak: 0, refused: 0 },
  lkFallbackArmed: false,   // LiveKit falhou NESTA entrada: P2P liberado 1x
  lkFallbackCount: 0,       // fallbacks da entrada atual (nunca alterna)
  lkEntrySeq: 0,            // cancela conexão LiveKit em andamento
  lkSettingsDirty: false,   // URLs digitadas e ainda não salvas
  entryReusePeer: null,     // {peer,myId,groupCode,channelId,timer}
  entrySlotsMaintaining: false,
  prewarmInFlight: null,
  pendingEnterAfterLeave: null, // grupo p/ reentrar ao terminar de sair
  leaveGeneration: 0,
  // 1.7.30: transferencia de call entre aparelhos da mesma conta.
  ownCallClaim: null,       // {account, deviceId, claimId, claimAt}
  lastSeenClaimAt: 0,
  handledTakeoverClaimIds: new Set(),
  rebroadcastTakeoverClaimIds: new Set(),
  callTakeoverCount: 0,
  lastCallTakeoverAt: 0,
  callTransferredNotice: '',
  // 1.7.30: identidade antiga da mesma pessoa (reconexao/duplicado)
  // nao duplica lista/log nem segura assinatura de audio.
  supersededIds: new Set(),
  announcedPeople: new Map(), // personKey -> {id, at}
  lkPendingVoice: new Map(),  // identity -> stream (assinada antes do joined)
  deafenMutedMic: false
};

/* ---------------- utilidades de UI ---------------- */

// Sem notificações flutuantes embaixo da janela (pedido do Carllos):
// avisos transitórios viram mensagem de sistema no chat da call ou
// status no lugar na tela inicial. Erros importantes continuam em
// banner/erro no lugar, com retry — nunca popup inferior.
function toast(msg) {
  if (!msg) return;
  if (state.joined) addLogMessage(msg, isErrorLogText(msg));
  else showStartStatus(msg);
}

function showStartError(msg) {
  const el = $('start-error');
  el.textContent = msg;
  el.hidden = !msg;
  $('start-status').hidden = true;
}
function showStartStatus(msg) {
  const el = $('start-status');
  el.textContent = msg;
  el.hidden = !msg;
  if (msg) $('start-error').hidden = true;
}
function showBanner(msg) {
  const el = $('call-banner');
  el.textContent = msg || '';
  el.hidden = !msg;
}
function setStartBusy(busy) {
  const nameInput = $('name-input');
  if (nameInput) nameInput.disabled = busy;
  const micSelect = $('mic-device-select');
  if (micSelect) micSelect.disabled = busy;
  const micTestBtn = $('mic-test-btn');
  if (micTestBtn) micTestBtn.disabled = busy;
  document.querySelectorAll('.group-action-btn').forEach((btn) => { btn.disabled = busy; });
  for (const id of ['group-overview-enter-btn', 'welcome-add-group-btn',
      'invite-btn']) {
    const btn = $(id);
    if (btn) btn.disabled = busy;
  }
}

function randomCode(len) {
  let out = '';
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
  return out;
}
function randomSuffix(len) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length];
  return out;
}
function hostPeerId(code) { return 'calltela-' + code.toLowerCase(); }

// Entradas alternativas do grupo (1.1.0): quem está na call e não segura
// a entrada principal reivindica uma entrada alternativa (e1/e2/e3) e
// responde hello/sonda igual a quem abriu. Quem entra pelo convite tenta
// a principal e depois as alternativas — se a conexão com quem abriu não
// fecha entre as redes (o caso do terceiro entrante), ele cai na mesma
// call pela entrada de outra pessoa, em vez de abrir uma call separada.
// Isto NÃO é limite de pessoas: qualquer quantidade de convidados pode
// entrar; as alternativas são só redundância de entrada.
const GROUP_ENTRY_SLOTS = 3;
function entrySlotPeerId(code, slot) {
  return hostPeerId(code) + '-e' + slot;
}
function groupEntryTargetIds(code) {
  const ids = [hostPeerId(code)];
  for (let slot = 1; slot <= GROUP_ENTRY_SLOTS; slot++) {
    ids.push(entrySlotPeerId(code, slot));
  }
  return ids;
}
function entryTargetLabel(code, targetId) {
  if (targetId === hostPeerId(code)) return 'entrada principal';
  const m = String(targetId || '').match(/-e(\d+)$/);
  return 'entrada alternativa ' + (m ? m[1] : '?');
}

// Slots de espera da entrada reversa (1.1.1): ids determinísticos
// derivados do código do grupo. Quem chega e não fecha a conexão
// iniciando reivindica o primeiro slot livre (j1..j4) e espera; quem
// já está na call varre os slots periodicamente e inicia a conexão
// com quem espera — o sentido que fecha entre redes em que o sentido
// contrário falha (diagnóstico da 1.0.3: iniciado pelo Carllos fecha,
// iniciado pelo Braus falha). Quatro slots = até quatro pessoas
// esperando ao mesmo tempo; não é limite de pessoas no grupo.
const GROUP_JOIN_SLOTS = 4;
function joinSlotPeerId(code, slot) {
  return hostPeerId(code) + '-j' + slot;
}

// Entrada rápida (1.4.1): o caminho que fechou da última vez neste
// grupo/canal (entrada principal, alternativa N, reversa ou abrir a
// call) fica lembrado neste PC e entra na corrida já no início, sem
// esperar os outros caminhos falharem em sequência.
const ENTRY_PATHS_KEY = 'calltela-entry-paths-v1';
function entryPathKey(groupCode, channelId) {
  return String(groupCode || '').toUpperCase() + ':'
    + (channelId || 'geral');
}
function loadEntryPathPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(ENTRY_PATHS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) { return {}; }
}
function entryPathPref(groupCode, channelId) {
  const pref = loadEntryPathPrefs()[entryPathKey(groupCode, channelId)];
  if (!pref || typeof pref.path !== 'string') return null;
  return pref;
}
function rememberEntryPath(groupCode, channelId, path, ms) {
  if (!groupCode || !path) return;
  try {
    const prefs = loadEntryPathPrefs();
    prefs[entryPathKey(groupCode, channelId)] = {
      path, ms: Math.max(0, Math.round(ms || 0)), at: Date.now()
    };
    const keys = Object.keys(prefs);
    if (keys.length > 40) {
      keys.sort((a, b) => (prefs[a].at || 0) - (prefs[b].at || 0));
      for (const key of keys.slice(0, keys.length - 40)) delete prefs[key];
    }
    localStorage.setItem(ENTRY_PATHS_KEY, JSON.stringify(prefs));
  } catch (e) { /* lembrar o caminho é otimização, não requisito */ }
}
function entryPathLabel(path) {
  if (path === 'reverse') return 'entrada reversa';
  if (path === 'open') return 'abrir a call';
  if (path === 'guest-main') return 'entrada principal';
  const m = String(path || '').match(/^guest-alt(\d+)$/);
  if (m) return 'entrada alternativa ' + m[1];
  return String(path || 'entrada');
}
// Linha do tempo da entrada (1.4.3): os dois lados registram com
// horário o que tentaram (guest, reversa, varredura, oferta, reparo),
// para comparar diagnósticos e ver onde a conexão parou.
function entryTimelineLog(text) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  state.entryTimeline.push(hh + ':' + mm + ':' + ss + ' ' + text);
  if (state.entryTimeline.length > 80) state.entryTimeline.shift();
}
function peerHealthLabel(peer) {
  if (!peer) return 'nenhum';
  if (peer.destroyed) return 'destruído';
  if (peer.disconnected) return 'desconectado do broker';
  if (peer.open === false) return 'registro não aberto';
  return 'registrado';
}
function recordEntryTiming(path, startedAt, result) {
  const ms = Math.max(0, Date.now() - startedAt);
  state.entryTimings.push({ path, ms, result, at: Date.now() });
  if (state.entryTimings.length > 24) state.entryTimings.shift();
  return ms;
}
/* Canais de voz: cada canal é uma call própria dentro do grupo.
   O canal Geral usa o código do grupo como sempre (compatível com
   versões antigas); canais novos derivam um código próprio
   (grupo + '-vc-' + id do canal), então entrada principal, entradas
   alternativas, slots de entrada reversa e sonda de presença valem
   por canal sem mudar o resto da máquina. */
function effectiveCallCode(groupCode, channelId) {
  const code = String(groupCode || '').toUpperCase();
  if (!channelId || channelId === 'geral') return code;
  return code + '-VC-' + String(channelId).toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}
function currentCallCode() {
  return state.callCode || state.roomCode || '';
}
function defaultVoiceChannels() {
  return [{ id: 'geral', name: 'Geral' }];
}
function sanitizeVoiceChannels(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw) continue;
    const id = String(raw.id || '').toLowerCase()
      .replace(/[^a-z0-9-]/g, '').slice(0, 24);
    const name = String(raw.name || '').trim().slice(0, 30);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
    if (out.length >= 20) break;
  }
  if (!seen.has('geral')) out.unshift({ id: 'geral', name: 'Geral' });
  return out;
}
function groupVoiceChannels(group) {
  // Sala Geral única (1.5.0): um canal de voz só, o Geral. Listas de
  // canais salvas/sincronizadas de versões com grupos ficam guardadas
  // no armazenamento (rollback), mas não viram canais nesta versão.
  return defaultVoiceChannels();
}
function voiceChannelById(group, channelId) {
  const channels = groupVoiceChannels(group);
  return channels.find((c) => c.id === channelId) || channels[0];
}
function presenceProbeKey(groupCode, channelId) {
  return String(groupCode || '') + '|' + (channelId || 'geral');
}
function isJoinSlotCheckConn(conn) {
  return !!(conn && conn.metadata
    && conn.metadata.calltela === 'join-slot-check');
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

/* ---------------- perfil e configurações (locais, sem conta) ---------------- */

const PROFILE_KEY = 'calltela-profile-v1';
const SETTINGS_KEY = 'calltela-settings-v1';
const SELECTED_GROUP_KEY = 'calltela-selected-group-v1';
const KNOWN_MEMBERS_KEY = 'calltela-known-members-v1';
const ACCENT_PALETTE = ['#5865f2', '#7b5cf2', '#248046', '#c2255c', '#e8590c',
  '#1971c2', '#0ca678', '#a61e4d', '#5f3dc4', '#087f5b'];

function derivedAccent(name) {
  const text = String(name || 'Call do Rato');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  return ACCENT_PALETTE[Math.abs(hash) % ACCENT_PALETTE.length];
}
function normalizeHexColor(value) {
  const text = String(value || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(text)) return '#' + text.toLowerCase();
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return '#' + text.split('').map((c) => c + c).join('').toLowerCase();
  }
  return '';
}
function hsvFromHex(value) {
  const hex = normalizeHexColor(value) || '#5865f2';
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b); const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max };
}
function hexFromHsv(h, s, v) {
  const hue = ((Number(h) % 360) + 360) % 360;
  const sat = Math.min(1, Math.max(0, Number(s) || 0));
  const val = Math.min(1, Math.max(0, Number(v) || 0));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  let rgb = [0, 0, 0];
  if (hue < 60) rgb = [c, x, 0];
  else if (hue < 120) rgb = [x, c, 0];
  else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c];
  else if (hue < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return '#' + rgb.map((n) => Math.round((n + m) * 255)
    .toString(16).padStart(2, '0')).join('');
}
/* Posicao da bolinha a partir do ponteiro: x = saturacao,
   y invertido = brilho; fora da area, prende na borda. */
function svFromPointer(rect, clientX, clientY) {
  const width = Math.max(1, rect.width || 1);
  const height = Math.max(1, rect.height || 1);
  const s = Math.min(1, Math.max(0, (clientX - rect.left) / width));
  const v = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / height));
  return { s, v, left: s * 100, top: (1 - v) * 100 };
}
function hueFromPointer(rect, clientX) {
  const width = Math.max(1, rect.width || 1);
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / width));
  return { h: ratio * 360, left: ratio * 100 };
}
function validAccent(value, fallbackName) {
  return normalizeHexColor(value) || derivedAccent(fallbackName);
}

/* Seletor de cor proprio (1.7.19): o input type=color nativo abria
   um popup branco do Windows sobre a tela escura, cobrindo o
   conteudo. Agora e um componente no tema do app: paleta pronta +
   campo hex + previa ao vivo. O valor continua guardado no input
   oculto com o mesmo id, entao salvar/sincronizar nao muda e cores
   antigas seguem validas. */
const COLOR_SWATCHES = ['#5865f2', '#7c5cff', '#4f7cff', '#22d3ee',
  '#0ca678', '#248046', '#94d82d', '#f0b232', '#e8590c', '#e5484d',
  '#c2255c', '#a61e4d', '#5f3dc4', '#1971c2', '#087f5b', '#868e96',
  '#343a40', '#f8f9fa'];
const colorPickerHandlers = {};
function colorPickerRoot(id) {
  if (!document.querySelector) return null;
  return document.querySelector('[data-color-picker="' + id + '"]');
}
function syncColorPicker(id) {
  const input = $(id);
  const rootEl = colorPickerRoot(id);
  if (!input || !rootEl || !rootEl.querySelector) return;
  const color = validAccent(input.value, id === 'group-accent-input'
    ? 'Sala Geral' : loadProfile().displayName);
  input.value = color;
  const preview = rootEl.querySelector('[data-color-preview]');
  if (preview) preview.style.background = color;
  const initialsEl = rootEl.querySelector('[data-color-initials]');
  if (initialsEl) {
    initialsEl.textContent = id === 'group-accent-input'
      ? initials('Sala Geral')
      : initials((state.profileDraft && state.profileDraft.displayName)
        || loadProfile().displayName || 'Você');
  }
  const hex = rootEl.querySelector('[data-color-hex]');
  if (hex && document.activeElement !== hex) {
    hex.value = color.slice(1).toUpperCase();
    hex.removeAttribute('aria-invalid');
  }
  const hint = rootEl.querySelector('[data-color-hint]');
  if (hint && document.activeElement !== hex) hint.hidden = true;
  const hsv = hsvFromHex(color);
  if (hsv.s > 0.02 && hsv.v > 0.02) rootEl.dataset.hue = String(hsv.h);
  const hue = Number(rootEl.dataset.hue || hsv.h);
  const area = rootEl.querySelector('[data-color-area]');
  if (area) {
    area.style.setProperty('--picker-hue', 'hsl(' + hue + ', 100%, 50%)');
    const thumb = rootEl.querySelector('[data-color-thumb]');
    if (thumb) {
      thumb.style.left = (hsv.s * 100) + '%';
      thumb.style.top = ((1 - hsv.v) * 100) + '%';
      thumb.style.background = color;
    }
  }
  const hueEl = rootEl.querySelector('[data-color-hue]');
  if (hueEl) {
    const hueThumb = rootEl.querySelector('[data-color-hue-thumb]');
    if (hueThumb) {
      hueThumb.style.left = (hue / 360 * 100) + '%';
      hueThumb.style.background = 'hsl(' + hue + ', 100%, 50%)';
    }
  }
  const swatches = rootEl.querySelector('[data-color-swatches]');
  if (swatches && swatches.children) {
    for (const btn of Array.from(swatches.children)) {
      const selected = btn.dataset && btn.dataset.color === color;
      if (btn.classList) btn.classList.toggle('selected', !!selected);
      if (btn.setAttribute) btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
  }
}
function setColorPickerValue(id, value, opts) {
  const input = $(id);
  if (!input) return '';
  const color = validAccent(value, id === 'group-accent-input'
    ? 'Sala Geral' : loadProfile().displayName);
  input.value = color;
  syncColorPicker(id);
  if (!opts || !opts.silent) {
    const handler = colorPickerHandlers[id];
    if (handler) handler(color);
  }
  return color;
}
const colorPickerCommitTimers = {};
function commitColorPicker(id, color, immediate) {
  const handler = colorPickerHandlers[id];
  if (!handler) return;
  clearTimeout(colorPickerCommitTimers[id]);
  if (immediate) { handler(color); return; }
  colorPickerCommitTimers[id] = setTimeout(() => handler(color), 180);
}
/* Arrastar/clicar na area: a bolinha segue o mouse em tempo real e
   a previa (avatar/destaque) acompanha; salvar/sincronizar e
   debounced durante o arrasto e imediato ao soltar. */
function applyColorAreaPointer(id, rect, clientX, clientY, hue, commit) {
  const rootEl = colorPickerRoot(id);
  const current = hsvFromHex($(id) ? $(id).value : '');
  const h = typeof hue === 'number' ? hue
    : Number((rootEl && rootEl.dataset.hue) || current.h);
  const pos = svFromPointer(rect, clientX, clientY);
  const color = hexFromHsv(h, pos.s, pos.v);
  if (rootEl) rootEl.dataset.hue = String(h);
  setColorPickerValue(id, color, { silent: true });
  if (id === 'profile-accent-input' || id === 'appearance-accent-input') {
    setColorPickerValue(id === 'profile-accent-input'
      ? 'appearance-accent-input' : 'profile-accent-input',
    color, { silent: true });
    syncProfileDraftFromInputs();
  }
  commitColorPicker(id, color, commit === true);
  return { color, s: pos.s, v: pos.v, left: pos.left, top: pos.top, h };
}
function applyColorHuePointer(id, rect, clientX, commit) {
  const rootEl = colorPickerRoot(id);
  const current = hsvFromHex($(id) ? $(id).value : '');
  const pos = hueFromPointer(rect, clientX);
  if (rootEl) rootEl.dataset.hue = String(pos.h);
  const s = current.s > 0.02 ? current.s : 0.75;
  const v = current.v > 0.02 ? current.v : 0.95;
  const color = hexFromHsv(pos.h, s, v);
  setColorPickerValue(id, color, { silent: true });
  if (id === 'profile-accent-input' || id === 'appearance-accent-input') {
    setColorPickerValue(id === 'profile-accent-input'
      ? 'appearance-accent-input' : 'profile-accent-input',
    color, { silent: true });
    syncProfileDraftFromInputs();
  }
  commitColorPicker(id, color, commit === true);
  return { color, h: pos.h, left: pos.left };
}
function bindColorDrag(el, onPointer) {
  if (!el || !el.addEventListener) return;
  let dragging = false;
  const update = (event, commit) => {
    if (!el.getBoundingClientRect) return;
    onPointer(el.getBoundingClientRect(), event.clientX, event.clientY, commit);
  };
  el.addEventListener('pointerdown', (event) => {
    dragging = true;
    if (el.setPointerCapture && event.pointerId !== undefined) {
      try { el.setPointerCapture(event.pointerId); } catch (e) {}
    }
    if (event.preventDefault) event.preventDefault();
    update(event, false);
  });
  el.addEventListener('pointermove', (event) => {
    if (!dragging && !(event.buttons & 1)) return;
    dragging = true;
    update(event, false);
  });
  const end = (event) => {
    if (!dragging) return;
    dragging = false;
    update(event, true);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}
function initColorPickers() {
  if (!document.querySelectorAll) return;
  document.querySelectorAll('[data-color-picker]').forEach((rootEl) => {
    const id = rootEl.dataset && rootEl.dataset.colorPicker;
    const input = id ? $(id) : null;
    if (!id || !input || rootEl.dataset.ready) return;
    rootEl.dataset.ready = '1';
    const swatches = rootEl.querySelector('[data-color-swatches]');
    if (swatches) {
      for (const color of COLOR_SWATCHES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'color-swatch';
        btn.dataset.color = color;
        btn.style.background = color;
        btn.title = color;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-label', 'Cor ' + color);
        btn.addEventListener('click', () => setColorPickerValue(id, color));
        swatches.appendChild(btn);
      }
    }
    const hex = rootEl.querySelector('[data-color-hex]');
    if (hex) {
      hex.addEventListener('input', () => {
        const color = normalizeHexColor(hex.value);
        const hint = rootEl.querySelector('[data-color-hint]');
        if (!color) {
          hex.setAttribute('aria-invalid', 'true');
          if (hint) hint.hidden = false;
          return;
        }
        hex.removeAttribute('aria-invalid');
        if (hint) hint.hidden = true;
        setColorPickerValue(id, color);
      });
      hex.addEventListener('blur', () => syncColorPicker(id));
    }
    bindColorDrag(rootEl.querySelector('[data-color-area]'),
      (rect, x, y, commit) => applyColorAreaPointer(id, rect, x, y, undefined, commit));
    bindColorDrag(rootEl.querySelector('[data-color-hue]'),
      (rect, x, y, commit) => applyColorHuePointer(id, rect, x, commit));
    const area = rootEl.querySelector('[data-color-area]');
    if (area) {
      area.addEventListener('keydown', (event) => {
        const hsv = hsvFromHex(input.value);
        const step = event.shiftKey ? 0.1 : 0.03;
        let { s, v } = hsv;
        if (event.key === 'ArrowLeft') s -= step;
        else if (event.key === 'ArrowRight') s += step;
        else if (event.key === 'ArrowUp') v += step;
        else if (event.key === 'ArrowDown') v -= step;
        else return;
        event.preventDefault();
        const color = hexFromHsv(Number(rootEl.dataset.hue || hsv.h), s, v);
        setColorPickerValue(id, color);
      });
    }
    syncColorPicker(id);
  });
}
const PROFILE_AVATAR_MAX_CHARS = 1400000; // ~1 MB de GIF/WebP animado
const PROFILE_BANNER_MAX_CHARS = 2800000; // ~2 MB de GIF/WebP animado
function validImageDataUrl(value, maxLength) {
  return typeof value === 'string'
    && value.length <= (maxLength || 400000)
    && /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value);
}
function isAnimatedImageDataUrl(value) {
  return /^data:image\/(gif|webp);base64,/.test(String(value || ''));
}
function sanitizeHandle(value) {
  return String(value || '').trim().replace(/^@+/, '').toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '').slice(0, 30);
}
function sanitizePresenceStatus(value) {
  return ['online', 'away', 'dnd'].includes(value) ? value : 'online';
}
function presenceStatusLabel(value) {
  return value === 'away' ? 'Ausente'
    : value === 'dnd' ? 'Não perturbe' : 'Online';
}
function defaultProfile() {
  return {
    displayName: '', handle: '', status: '', presenceStatus: 'online', accent: '',
    avatar: '', banner: '', avatarSync: '', bannerSync: '',
    personId: ''
  };
}
function loadProfile() {
  if (state.profile) return state.profile;
  let parsed = {};
  try { parsed = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}') || {}; } catch (e) {}
  const profile = Object.assign(defaultProfile(), parsed);
  profile.displayName = String(profile.displayName || '').slice(0, 30);
  profile.handle = sanitizeHandle(profile.handle);
  profile.status = String(profile.status || '').slice(0, 60);
  profile.presenceStatus = sanitizePresenceStatus(profile.presenceStatus);
  profile.accent = validAccent(profile.accent, profile.displayName || profile.handle);
  if (!validImageDataUrl(profile.avatar, PROFILE_AVATAR_MAX_CHARS)) profile.avatar = '';
  if (!validImageDataUrl(profile.banner, PROFILE_BANNER_MAX_CHARS)) profile.banner = '';
  if (!validImageDataUrl(profile.avatarSync, PROFILE_AVATAR_MAX_CHARS)) profile.avatarSync = profile.avatar;
  if (!validImageDataUrl(profile.bannerSync, PROFILE_BANNER_MAX_CHARS)) profile.bannerSync = profile.banner;
  // Id estável da pessoa neste PC: trocar foto/nome/handle nunca cria
  // um segundo membro na lista dos outros.
  if (!/^[a-z0-9]{8,32}$/.test(String(profile.personId || ''))) {
    profile.personId = randomSuffix(16);
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch (e) {}
  }
  state.profile = profile;
  return profile;
}
function saveProfile(profile) {
  state.profile = profile;
  try {
    // GIF animado: full e sync sao o mesmo arquivo; nao duplicar no
    // localStorage (loadProfile restaura sync a partir do full).
    const stored = Object.assign({}, profile);
    if (stored.avatarSync === stored.avatar) stored.avatarSync = '';
    if (stored.bannerSync === stored.banner) stored.bannerSync = '';
    localStorage.setItem(PROFILE_KEY, JSON.stringify(stored));
    scheduleAccountSync('perfil');
    return true;
  } catch (e) {
    toast('A foto/banner ficou grande demais para salvar neste PC. Tente uma imagem menor.');
    return false;
  }
}
function profileSyncPayload() {
  const profile = loadProfile();
  return {
    personId: profile.personId || '',
    displayName: profile.displayName || state.myName || '',
    handle: profile.handle || '',
    status: profile.status || '',
    presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
    accent: validAccent(profile.accent, profile.displayName),
    avatar: validImageDataUrl(profile.avatarSync, PROFILE_AVATAR_MAX_CHARS) ? profile.avatarSync : '',
    banner: validImageDataUrl(profile.bannerSync, PROFILE_BANNER_MAX_CHARS) ? profile.bannerSync : ''
  };
}
function profileHash(payload) {
  const text = JSON.stringify(payload || profileSyncPayload());
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return 'p' + (hash >>> 0).toString(36);
}
function sanitizeShortcut(value, fallback) {
  const v = value && typeof value === 'object' ? value : {};
  const code = /^[A-Za-z0-9]{2,20}$/.test(String(v.code || ''))
    ? String(v.code) : fallback.code;
  return { code, ctrl: v.ctrl === true, shift: v.shift === true,
    alt: v.alt === true };
}
function shortcutLabel(binding) {
  const b = sanitizeShortcut(binding, { code: 'KeyV' });
  const key = b.code.replace(/^Key/, '').replace(/^Digit/, '');
  return [b.ctrl ? 'Ctrl' : '', b.alt ? 'Alt' : '', b.shift ? 'Shift' : '', key]
    .filter(Boolean).join('+');
}
function shortcutAccelerator(binding) {
  const b = sanitizeShortcut(binding, { code: 'KeyM', ctrl: true });
  const key = b.code.replace(/^Key/, '').replace(/^Digit/, '');
  if (!/^[A-Z0-9]$/.test(key)) return '';
  return [b.ctrl ? 'CommandOrControl' : '', b.alt ? 'Alt' : '',
    b.shift ? 'Shift' : '', key].filter(Boolean).join('+');
}
function shortcutMatches(event, binding) {
  if (!event || !binding) return false;
  return event.code === binding.code
    && !!event.ctrlKey === !!binding.ctrl
    && !!event.shiftKey === !!binding.shift
    && !!event.altKey === !!binding.alt;
}
function defaultSettings() {
  return {
    micVolume: 2, micGainDefaultsVersion: 2, speakerVolume: 1, speakerDeviceId: '',
    callSounds: true, callSoundVolume: 0.7,
    echoCancellation: true, noiseSuppression: true,
    noiseMode: 'nativa', noiseIntensity: 'forte', autoGainControl: false,
    rnnoiseOptIn: false,
    sensitivity: 0.035, theme: 'dark', compactMembers: false,
    screenQuality: 'auto', autoStart: false, shareSystemAudio: true,
    autoOpenShare: false, streamVolumes: {}, desktopNotifications: true,
    // 1.7.15 pacote de funcionalidades
    userVolumes: {}, pinnedMessages: {},
    inputMode: 'open',
    pttKey: { code: 'KeyV', ctrl: false, shift: false, alt: false },
    muteKey: { code: 'KeyM', ctrl: true, shift: false, alt: false },
    deafenKey: { code: 'KeyD', ctrl: true, shift: false, alt: false },
    notifyJoin: true, notifyMention: true,
    soundboardEnabled: true, soundboardVolume: 0.7,
    // Modo servidor: URLs PÚBLICAS pré-configuradas do servidor no
    // PC do Carllos via Tailscale Funnel (sem cota do LiveKit Cloud),
    // para quem baixa não precisar digitar nada. Nenhum segredo fica
    // no app. Dá para trocar ou desligar em Configurações > Servidor.
    livekitEnabled: true,
    livekitWorkerUrl: 'https://carllos.taild5caba.ts.net:8443/calltela/token',
    livekitUrl: 'wss://carllos.taild5caba.ts.net:8443/calltela/livekit'
  };
}
function loadSettings() {
  if (state.settings) return state.settings;
  let parsed = {};
  try { parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}; } catch (e) {}
  state.settings = Object.assign(defaultSettings(), parsed);
  // 1.7.10: na 1.7.9 a voz subiu so um pouco, mas o Carllos subiu
  // o nivel de entrada no Windows e melhorou. Padrao moderado:
  // quem ficou num padrao antigo (100% ou 150%, ou nunca mexeu)
  // sobe uma vez para 200%; quem personalizou mantem. Teto de
  // 400% fica disponivel manual. Mexer no slider grava a versao 2,
  // entao voltar a 150% depois nao e desfeito.
  if (!(Number(parsed.micGainDefaultsVersion) >= 2)) {
    const savedVolume = Number(parsed.micVolume);
    if (!Number.isFinite(savedVolume)
        || Math.abs(savedVolume - 1) < 0.001
        || Math.abs(savedVolume - 1.5) < 0.001) {
      state.settings.micVolume = 2;
    }
    state.settings.micGainDefaultsVersion = 2;
  }
  const mv = Number(state.settings.micVolume);
  state.settings.micVolume = Number.isFinite(mv)
    ? Math.min(4, Math.max(0, mv)) : 2;
  state.settings.callSounds = state.settings.callSounds !== false;
  const csv = Number(state.settings.callSoundVolume);
  state.settings.callSoundVolume = Number.isFinite(csv)
    ? Math.min(1, Math.max(0, csv)) : 0.7;
  if (!['auto', '2160', '1080', '720', '480'].includes(state.settings.screenQuality)) {
    state.settings.screenQuality = 'auto';
  }
  state.settings.autoStart = state.settings.autoStart === true;
  state.settings.autoOpenShare = state.settings.autoOpenShare === true;
  state.settings.shareSystemAudio = state.settings.shareSystemAudio !== false;
  state.settings.desktopNotifications = state.settings.desktopNotifications !== false;
  if (!['forte', 'nativa', 'desligada'].includes(state.settings.noiseMode)) {
    state.settings.noiseMode = state.settings.noiseSuppression === false
      ? 'desligada' : 'nativa';
  }
  // Rollback 1.7.7: a 1.7.7 ligou RNNoise forte por padrao e a voz
  // quebrou em campo. Forte salvo sem opt-in explicito da 1.7.7 volta
  // para supressao nativa; RNNoise so entra se a pessoa escolher de
  // novo nas configuracoes (rnnoiseOptIn=true).
  state.settings.rnnoiseOptIn = state.settings.rnnoiseOptIn === true;
  if (state.settings.noiseMode === 'forte' && !state.settings.rnnoiseOptIn) {
    state.settings.noiseMode = 'nativa';
  }
  // 1.7.11: delay enorme na voz em campo. RNNoise (worklet) fora do
  // caminho uma vez, mesmo se foi escolhido antes: quem quiser de
  // novo escolhe 'forte' nas configuracoes (isso religa o opt-in).
  if (!(Number(parsed.noiseDefaultsVersion) >= 2)) {
    if (state.settings.noiseMode === 'forte') state.settings.noiseMode = 'nativa';
    state.settings.rnnoiseOptIn = false;
    state.settings.noiseDefaultsVersion = 2;
  }
  if (!['leve', 'media', 'forte'].includes(state.settings.noiseIntensity)) {
    state.settings.noiseIntensity = 'forte';
  }
  state.settings.autoGainControl = state.settings.autoGainControl === true;
  state.settings.noiseSuppression = state.settings.noiseMode !== 'desligada';
  state.settings.livekitEnabled = state.settings.livekitEnabled !== false;
  state.settings.livekitWorkerUrl = String(state.settings.livekitWorkerUrl || '').trim().slice(0, 300);
  state.settings.livekitUrl = String(state.settings.livekitUrl || '').trim().slice(0, 300);
  // Configuração salva é respeitada; só campo vazio/nunca salvo ganha
  // a URL pública pré-configurada (instalação nova entra pelo servidor).
  const preset = defaultSettings();
  // Migração 1.7.4: quem estava no preset antigo da nuvem (Worker +
  // LiveKit Cloud) passa para o servidor no PC via Funnel. URL
  // personalizada fora do preset e modo desligado são respeitados.
  if (state.settings.livekitWorkerUrl
      === 'https://calltela-token.carlloscorrea2001pereira.workers.dev') {
    state.settings.livekitWorkerUrl = preset.livekitWorkerUrl;
  }
  if (state.settings.livekitUrl === 'wss://discord-bn82eq8y.livekit.cloud') {
    state.settings.livekitUrl = preset.livekitUrl;
  }
  if (!state.settings.livekitWorkerUrl) {
    state.settings.livekitWorkerUrl = preset.livekitWorkerUrl;
  }
  if (!state.settings.livekitUrl) {
    state.settings.livekitUrl = preset.livekitUrl;
  }
  if (!state.settings.streamVolumes
      || typeof state.settings.streamVolumes !== 'object'
      || Array.isArray(state.settings.streamVolumes)) {
    state.settings.streamVolumes = {};
  }
  // 1.7.15: sanitiza o pacote novo sem tocar no resto.
  for (const key of ['userVolumes', 'pinnedMessages']) {
    if (!state.settings[key] || typeof state.settings[key] !== 'object'
        || Array.isArray(state.settings[key])) state.settings[key] = {};
  }
  if (!['open', 'ptt'].includes(state.settings.inputMode)) {
    state.settings.inputMode = 'open';
  }
  state.settings.pttKey = sanitizeShortcut(state.settings.pttKey,
    { code: 'KeyV', ctrl: false, shift: false, alt: false });
  state.settings.muteKey = sanitizeShortcut(state.settings.muteKey,
    { code: 'KeyM', ctrl: true, shift: false, alt: false });
  state.settings.deafenKey = sanitizeShortcut(state.settings.deafenKey,
    { code: 'KeyD', ctrl: true, shift: false, alt: false });
  const spv = Number(state.settings.speakerVolume);
  state.settings.speakerVolume = Number.isFinite(spv)
    ? Math.min(1, Math.max(0, spv)) : 1;
  const sens = Number(state.settings.sensitivity);
  state.settings.sensitivity = Number.isFinite(sens)
    ? Math.min(0.5, Math.max(0, sens)) : 0.035;
  state.settings.speakerDeviceId = String(
    state.settings.speakerDeviceId || '').slice(0, 200);
  if (!['dark', 'darker'].includes(state.settings.theme)) {
    state.settings.theme = 'dark';
  }
  state.settings.compactMembers = state.settings.compactMembers === true;
  state.settings.echoCancellation =
    state.settings.echoCancellation !== false;
  // Fixada salva adulterada/corrompida nao vira texto gigante nem
  // timestamp futuro eterno na barra.
  for (const scope of Object.keys(state.settings.pinnedMessages)) {
    const pin = state.settings.pinnedMessages[scope];
    if (!pin || typeof pin !== 'object' || !pin.id) {
      delete state.settings.pinnedMessages[scope];
    } else {
      state.settings.pinnedMessages[scope] = {
        id: String(pin.id).slice(0, 80),
        author: String(pin.author || 'Convidado').slice(0, 40),
        text: String(pin.text || '').slice(0, 200),
        at: Math.min(Math.max(0, Number(pin.at) || 0), Date.now())
      };
    }
  }
  state.settings.notifyJoin = state.settings.notifyJoin !== false;
  state.settings.notifyMention = state.settings.notifyMention !== false;
  state.settings.soundboardEnabled = state.settings.soundboardEnabled !== false;
  const sbv = Number(state.settings.soundboardVolume);
  state.settings.soundboardVolume = Number.isFinite(sbv)
    ? Math.min(1, Math.max(0, sbv)) : 0.7;
  return state.settings;
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(loadSettings())); } catch (e) {}
}
function applyAppearance() {
  const settings = loadSettings();
  document.body.classList.toggle('theme-darker', settings.theme === 'darker');
  document.body.classList.toggle('compact-members', !!settings.compactMembers);
}

/* ---------------- sons de entrar/sair da call ----------------
   Chimes gerados com WebAudio (sem arquivos de áudio): entrar = duas
   notas subindo ("plim" agradável), sair = duas notas descendo.
   Respeita o deafen e a configuração em Voz e vídeo > Sons da call. */

function routeCallSoundOutput() {
  const ctx = state.audioCtx;
  const gain = state.callSoundGain;
  if (!ctx || !gain) return;
  try { gain.disconnect(); } catch (e) {}
  const settings = loadSettings();
  const sink = $('audio-sink');
  if (settings.speakerDeviceId && sink
      && typeof HTMLMediaElement !== 'undefined'
      && 'setSinkId' in HTMLMediaElement.prototype) {
    // Toca pelo alto-falante escolhido: ganho -> stream -> <audio setSinkId>.
    if (!state.callSoundDest) {
      state.callSoundDest = ctx.createMediaStreamDestination();
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.dataset.callSound = '1';
      audio.srcObject = state.callSoundDest.stream;
      sink.appendChild(audio);
      state.callSoundAudio = audio;
    }
    gain.connect(state.callSoundDest);
    if (state.callSoundAudio) {
      state.callSoundAudio.setSinkId(settings.speakerDeviceId).catch(() => {});
      const played = state.callSoundAudio.play();
      if (played && played.catch) played.catch(() => {});
    }
  } else {
    gain.connect(ctx.destination);
  }
}

function ensureCallSoundOutput() {
  if (!state.audioCtx) {
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  const ctx = state.audioCtx;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (!state.callSoundGain) {
    state.callSoundGain = ctx.createGain();
    routeCallSoundOutput();
  }
  return ctx;
}

function primeCallSounds() {
  // Chamado em gestos do usuário (entrar na call, testar som) para o
  // AudioContext já estar liberado quando alguém entrar/sair.
  try { ensureCallSoundOutput(); } catch (e) { /* som é opcional */ }
}

function playCallSound(kind, opts) {
  const settings = loadSettings();
  const force = !!(opts && opts.force);
  if (!force && (settings.callSounds === false || state.deafened)) return false;
  try {
    const ctx = ensureCallSoundOutput();
    const master = state.callSoundGain;
    // Volume próprio dos sons (separado do alto-falante), com teto
    // modesto para não estourar/clipar.
    master.gain.setValueAtTime(settings.callSoundVolume * 0.45, ctx.currentTime);
    const notes = kind === 'leave'
      ? [[880, 0], [587.33, 0.14]]
      : [[659.25, 0], [987.77, 0.14]];
    const start = ctx.currentTime + 0.01;
    for (const [freq, offset] of notes) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      const env = ctx.createGain();
      const t = start + offset;
      env.gain.setValueAtTime(0.0001, t);
      env.gain.exponentialRampToValueAtTime(1, t + 0.018);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);
      osc.connect(env);
      env.connect(master);
      osc.start(t);
      osc.stop(t + 0.38);
    }
    return true;
  } catch (e) {
    return false; // falha de áudio nunca quebra a call
  }
}

// Marca a pessoa como presente para fins de som. Quem já estava na call
// quando EU entrei (lista welcome) é marcado em silêncio, sem rajada de
// sons; quem chega depois toca o som de entrar uma única vez.
function noteParticipantJoinedSound(remoteId) {
  if (!remoteId || remoteId === state.myId) return;
  const known = state.participants.get(remoteId);
  if (known && known.inCall === false) return; // so na sala: sem som
  if (state.soundPresence.has(remoteId)) return;
  state.soundPresence.add(remoteId);
  if (state.joined && !state.leaving) playCallSound('join');
}

function seedCallSoundPresence() {
  for (const [id, p] of state.participants) {
    if (p.inCall !== false) state.soundPresence.add(id);
  }
}

/* Anúncio de entrada com confirmação (1.1.1): o hello de quem chega
   pode alcançar quem está dentro mesmo quando a conexão de dados
   iniciada por quem chega não fecha de verdade (o welcome se perde e
   a conexão cai) — era o "entrou e depois saiu" na tela do Carllos
   quando o Braus tentava entrar. Então participante novo via hello
   só é anunciado (som de entrar + chat + peer-joined para os outros)
   depois que a entrada se confirma: uma segunda mensagem dele
   (perfil/estado/chat) ou a conexão de dados viva por alguns
   segundos. Se cair antes, sai da lista em silêncio, sem som de
   entrar nem de sair e sem spam no chat. */
function deferJoinAnnounce(remoteId, name, opts) {
  if (!remoteId || remoteId === state.myId) return;
  const known = state.participants.get(remoteId);
  if (known && known.inCall === false) return; // so na sala: nao anuncia
  if (state.soundPresence.has(remoteId)) return;
  if (state.pendingJoinAnnounce.has(remoteId)) return;
  const entry = {
    name: name || 'Convidado',
    broadcast: !!(opts && opts.broadcast),
    announced: false,
    createdAt: Date.now(),
    timer: null
  };
  state.pendingJoinAnnounce.set(remoteId, entry);
  const check = () => {
    if (state.pendingJoinAnnounce.get(remoteId) !== entry) return;
    if (!state.joined || state.leaving) return;
    const p = state.participants.get(remoteId);
    if (!p) { state.pendingJoinAnnounce.delete(remoteId); return; }
    const conn = state.dataConns.get(remoteId);
    const alive = (conn && conn.open)
      || (p.lastSeenAt && p.lastSeenAt > entry.createdAt + 400);
    if (alive) { confirmJoinAnnounce(remoteId); return; }
    // Ainda sem sinal de vida além do hello: espera mais um pouco;
    // se a conexão cair, removeParticipant limpa em silêncio.
    entry.timer = setTimeout(check, 3000);
  };
  entry.timer = setTimeout(check, 3500);
}
function confirmJoinAnnounce(remoteId, delayMs) {
  const entry = state.pendingJoinAnnounce.get(remoteId);
  if (!entry || entry.announced) return;
  const p = state.participants.get(remoteId);
  if (!p || p.inCall === false || !state.joined || state.leaving) return;
  if (delayMs) {
    // Segunda mensagem chegou: confirma só se a conexão continuar
    // viva um instante depois (hello que alcança e cai em seguida
    // não vira "entrou e saiu").
    if (entry.confirmTimer) return;
    entry.confirmTimer = setTimeout(() => {
      entry.confirmTimer = null;
      const conn = state.dataConns.get(remoteId);
      const person = state.participants.get(remoteId);
      if (person && ((conn && conn.open)
          || (person.lastSeenAt && person.lastSeenAt > entry.createdAt + 400))) {
        confirmJoinAnnounce(remoteId);
      }
    }, delayMs);
    return;
  }
  // Dedupe de anuncio e SO log/som: o peer-joined precisa sair
  // mesmo quando o "entrou" e suprimido (reconexao/duplicado),
  // senao os outros nunca aprendem que a pessoa esta na call.
  const announce = canAnnounceJoin(remoteId);
  entry.announced = true;
  if (announce) recordAnnouncedJoin(remoteId);
  clearTimeout(entry.timer);
  clearTimeout(entry.confirmTimer);
  state.pendingJoinAnnounce.delete(remoteId);
  if (announce) {
    noteParticipantJoinedSound(remoteId);
    addChatMessage('', (p.name || entry.name) + ' entrou na call.', true);
    notifyDesktop('Call do Rato', (p.name || entry.name) + ' entrou na call.', 'join');
  }
  if (entry.broadcast) {
    broadcast({
      type: 'peer-joined',
      peer: {
        id: remoteId, name: p.name, muted: p.muted, inCall: true,
        sharing: p.sharing, shareSessionId: p.shareSessionId || null,
        appVersion: p.appVersion || '', personId: p.personId || '',
        account: p.account || '', callClaim: p.callClaim || null
      }
    }, remoteId);
  }
}
function cancelPendingJoinAnnounce(remoteId) {
  const entry = state.pendingJoinAnnounce.get(remoteId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  clearTimeout(entry.confirmTimer);
  state.pendingJoinAnnounce.delete(remoteId);
  return !entry.announced;
}
function avatarEl(person) {
  const data = person || {};
  const el = document.createElement('div');
  el.className = 'avatar';
  el.style.background = validAccent(data.accent, data.displayName || data.name || data.handle);
  if (validImageDataUrl(data.avatar, PROFILE_AVATAR_MAX_CHARS)) {
    const img = document.createElement('img');
    img.src = data.avatar;
    img.alt = '';
    el.appendChild(img);
  } else {
    el.textContent = initials(data.displayName || data.name || '?');
  }
  return el;
}
// 1.7.18: mobile na sala (presenca inCall=false, sem microfone) nao
// esta na call. Ausencia do campo (desktop antigo) = comportamento
// atual: conectado pelo PC esta na call.
function isInCallPerson(person) {
  return !!person && person.inCall !== false && person.presence !== 'room';
}
function ownPerson() {
  const profile = loadProfile();
  return {
    id: state.myId, name: profile.displayName || state.myName || 'Seu nome',
    displayName: profile.displayName || state.myName || 'Seu nome',
    handle: profile.handle, status: profile.status,
    presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
    personId: profile.personId,
    accent: profile.accent, avatar: profile.avatar, banner: profile.banner,
    muted: state.muted, sharing: state.sharing, self: true,
    account: ownAccountKey(),
    callClaim: state.joined ? ownCallClaimPayload() : null,
    inCall: !!state.joined,
    hostOnline: !!state.hostOnlineActive,
    watching: watchingListPayload()
  };
}
function participantPerson(p) {
  const profile = (p && p.profile) || {};
  // 1.7.35: fora da call o participante e recriado so com nome/
  // presenca (lobby/sonda). Foto/banner/status conhecidos (cache da
  // sessao ou membro conhecido) completam o que veio vazio: campo
  // vazio nunca apaga a foto que a gente ja viu dentro da call.
  const known = (!profile.avatar || !profile.banner)
    ? knownProfileFor({
      personId: p.personId || profile.personId || '',
      account: p.account || (p.callClaim && p.callClaim.account) || '',
      handle: profile.handle || '',
      displayName: profile.displayName || p.name || '',
      name: p.name || ''
    }) : null;
  return {
    id: p.id, personId: p.personId || profile.personId || '',
    name: String(profile.displayName || p.name || '').slice(0, 30),
    displayName: String(profile.displayName || p.name || '').slice(0, 30),
    handle: sanitizeHandle(profile.handle || (known && known.handle)),
    status: String(profile.status || (known && known.status) || '').slice(0, 60),
    presenceStatus: sanitizePresenceStatus(p.presenceStatus || profile.presenceStatus),
    accent: profile.accent || (known && known.accent) || '',
    avatar: profile.avatar || (known && known.avatar) || '',
    banner: profile.banner || (known && known.banner) || '',
    account: p.account || (p.callClaim && p.callClaim.account) || '',
    callClaim: p.callClaim || null,
    inCall: p.inCall !== false,
    muted: p.inCall === false ? false : p.muted,
    sharing: p.inCall === false ? false : p.sharing,
    hostOnline: !!p.hostOnline,
    connectionQuality: (() => {
      const q = state.connectionQuality.get(p.id);
      return q && Date.now() - q.at <= 15000 ? q.label : '';
    })(),
    self: false
  };
}
function renderOwnPanel() {
  const person = ownPerson();
  const avatarBox = $('own-avatar');
  if (avatarBox) {
    avatarBox.textContent = '';
    avatarBox.appendChild(avatarEl(person));
    const dot = document.createElement('span');
    dot.id = 'own-status-dot';
    avatarBox.appendChild(dot);
  }
  const settingsAvatar = $('settings-avatar');
  if (settingsAvatar) { settingsAvatar.textContent = ''; settingsAvatar.appendChild(avatarEl(person)); }
  if ($('settings-display-name')) $('settings-display-name').textContent = person.displayName;
  // 1.7.23: painel inferior só foto+status; nome fica no tooltip.
  // 1.7.29: @handle nao e exibido em lugar nenhum (so nome/foto/status).
  const ownBtn = $('own-profile-btn');
  if (ownBtn) {
    const detail = person.status
      || presenceStatusLabel(person.presenceStatus);
    ownBtn.title = person.displayName + (detail ? ' — ' + detail : '')
      + ' · Ver meu perfil';
    ownBtn.setAttribute('aria-label', ownBtn.title);
  }
  const ownDot = $('own-status-dot');
  if (ownDot) {
    ownDot.className = 'own-status-dot presence-' + person.presenceStatus;
    ownDot.title = presenceStatusLabel(person.presenceStatus);
  }
  renderOwnConnectionQuality();
}
function profileCardEl(person, isSelf) {
  const card = document.createElement('div');
  card.className = 'profile-card';
  const banner = document.createElement('div');
  banner.className = 'profile-banner';
  if (validImageDataUrl(person.banner, PROFILE_BANNER_MAX_CHARS)) {
    const bannerImg = document.createElement('img');
    bannerImg.className = 'profile-banner-img';
    bannerImg.src = person.banner; // GIF/WebP animado anima no <img>
    bannerImg.alt = '';
    banner.appendChild(bannerImg);
  } else {
    banner.style.background = 'linear-gradient(120deg, '
      + validAccent(person.accent, person.displayName) + ', #7b5cf2)';
  }
  const body = document.createElement('div');
  body.className = 'profile-card-body';
  const avatarRow = document.createElement('div');
  avatarRow.className = 'profile-card-avatar-row';
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'profile-card-avatar';
  avatarWrap.appendChild(avatarEl(person));
  const dot = document.createElement('span');
  const inCall = isSelf || (isInCallPerson(person)
    && (person.presence === 'call' || state.participants.has(person.id)));
  const presenceStatus = sanitizePresenceStatus(person.presenceStatus);
  dot.className = 'profile-status-dot presence-' + presenceStatus
    + (inCall ? ' in-call' : ' away');
  dot.title = presenceStatusLabel(presenceStatus)
    + (inCall ? ' · na call' : ' · fora da call');
  avatarWrap.appendChild(dot);
  avatarRow.appendChild(avatarWrap);
  if (person.status) {
    const bubble = document.createElement('div');
    bubble.className = 'profile-status-bubble';
    bubble.textContent = person.status;
    avatarRow.appendChild(bubble);
  }
  body.appendChild(avatarRow);
  const name = document.createElement('div');
  name.className = 'profile-card-name';
  name.textContent = person.displayName || person.name || 'Sem nome';
  body.appendChild(name);
  // 1.7.29: sem subtitulo @handle no card de perfil (handle segue
  // nos dados/sync/mencoes, so nao aparece).
  const badges = document.createElement('div');
  badges.className = 'profile-badges';
  const addBadge = (text, live) => {
    const badge = document.createElement('span');
    badge.className = 'profile-badge' + (live ? ' live' : '');
    badge.textContent = text;
    badges.appendChild(badge);
  };
  if (person.presence === 'room' || person.inCall === false) {
    addBadge('Na sala · fora da call');
  } else if (person.presence === 'call') addBadge('Na call agora');
  else if (person.presence === 'away') addBadge('Fora da call');
  else if (state.joined) addBadge(isSelf || state.participants.has(person.id) ? 'Na call agora' : 'Fora da call');
  addBadge(presenceStatusLabel(sanitizePresenceStatus(person.presenceStatus)));
  if (inCall && person.muted) addBadge('Microfone silenciado');
  if (inCall && person.sharing) addBadge('Transmitindo tela', true);
  if (badges.children.length) body.appendChild(badges);
  if (!isSelf && person.id && isInCallPerson(person)) {
    body.appendChild(userVolumeControls(person));
  }
  if (isSelf) {
    const actions = document.createElement('div');
    actions.className = 'modal-actions modal-actions-left';
    const edit = document.createElement('button');
    edit.className = 'btn btn-primary profile-edit-btn';
    edit.type = 'button';
    edit.innerHTML = iconSvg('edit') + '<span>Editar perfil</span>';
    edit.addEventListener('click', () => {
      closeModal('profile-card-modal');
      openSettings('perfil');
    });
    actions.appendChild(edit);
    body.appendChild(actions);
  }
  card.append(banner, body);
  return card;
}
function showProfileCard(person, isSelf) {
  const content = $('profile-card-content');
  if (!content) return;
  content.textContent = '';
  content.appendChild(profileCardEl(person, isSelf));
  openModal('profile-card-modal');
}
function openModal(id) {
  const modal = $(id);
  if (modal) modal.hidden = false;
}
function closeModal(id) {
  const modal = $(id);
  if (modal) modal.hidden = true;
  if (id === 'settings-modal') { stopMicTest(); hideAllPasswords(); }
}
function processImageFile(file, width, height, syncWidth, syncHeight) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type || '')) {
      reject(new Error('Escolha um arquivo de imagem.'));
      return;
    }
    // GIF/WebP: preserva o arquivo ORIGINAL (animacao intacta, sem
    // passar pelo canvas que achataria no primeiro quadro). O corte
    // e visual: object-fit/object-position centraliza nos lugares.
    if (/^image\/(gif|webp)$/.test(file.type || '')) {
      const isBanner = width > height;
      const maxBytes = isBanner ? 2000000 : 1000000;
      if (file.size > maxBytes) {
        reject(new Error('Esse GIF/WebP tem ' + (file.size / 1000000).toFixed(1)
          + ' MB e o limite e ' + (maxBytes / 1000000) + ' MB para '
          + (isBanner ? 'banner' : 'foto') + ' animado. Escolha um menor.'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const probe = new Image();
        probe.onload = () => resolve({ full: dataUrl, sync: dataUrl, animated: true });
        probe.onerror = () => reject(new Error('Não foi possível ler essa imagem.'));
        probe.src = dataUrl;
      };
      reader.onerror = () => reject(new Error('Não foi possível ler essa imagem.'));
      reader.readAsDataURL(file);
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const render = (w, h) => {
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
          const sw = w / scale, sh = h / scale;
          const sx = (img.naturalWidth - sw) / 2, sy = (img.naturalHeight - sh) / 2;
          ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
          return canvas.toDataURL('image/jpeg', 0.82);
        };
        const full = render(width, height);
        const sync = render(syncWidth, syncHeight);
        URL.revokeObjectURL(url);
        resolve({ full, sync });
      } catch (e) { URL.revokeObjectURL(url); reject(e); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Não foi possível ler essa imagem.')); };
    img.src = url;
  });
}
function loadKnownMembers() {
  let parsed = {};
  try {
    parsed = JSON.parse(localStorage.getItem(KNOWN_MEMBERS_KEY) || '{}');
  } catch (e) { return {}; }
  if (!parsed || typeof parsed !== 'object') return {};
  // Migração: listas já duplicadas (ex.: Gabriel com foto e Gabriel
  // com letra) fundem numa entrada só, mantendo o perfil mais novo.
  let changed = false;
  for (const code of Object.keys(parsed)) {
    const before = Array.isArray(parsed[code]) ? parsed[code] : [];
    const after = mergeKnownMemberEntries(before);
    if (after.length !== before.length) changed = true;
    parsed[code] = after;
  }
  if (changed) {
    try { localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(parsed)); } catch (e) {}
  }
  return parsed;
}
function profileCacheKeys(person) {
  if (!person) return [];
  const keys = [];
  const account = String(person.account
    || (person.callClaim && person.callClaim.account) || '')
    .trim().toLowerCase();
  if (account) keys.push('acc:' + account);
  if (person.personId) keys.push('pid:' + String(person.personId));
  const handle = sanitizeHandle(person.handle);
  if (handle) keys.push('handle:' + handle);
  const name = String(person.displayName || person.name || '')
    .trim().toLowerCase();
  if (name) keys.push('name:' + name);
  return keys;
}
function cacheKnownProfile(person) {
  if (!person || (!person.avatar && !person.banner)) return;
  const entry = {
    displayName: String(person.displayName || person.name || '').slice(0, 30),
    handle: sanitizeHandle(person.handle),
    status: String(person.status || '').slice(0, 60),
    accent: person.accent || '',
    avatar: validImageDataUrl(person.avatar, PROFILE_AVATAR_MAX_CHARS)
      ? person.avatar : '',
    banner: validImageDataUrl(person.banner, PROFILE_BANNER_MAX_CHARS)
      ? person.banner : ''
  };
  if (!entry.avatar && !entry.banner) return;
  for (const key of profileCacheKeys(person)) {
    const old = state.profileCache.get(key) || {};
    state.profileCache.set(key, Object.assign({}, old, entry, {
      avatar: entry.avatar || old.avatar || '',
      banner: entry.banner || old.banner || ''
    }));
  }
  if (state.profileCache.size > 240) {
    const first = state.profileCache.keys().next().value;
    state.profileCache.delete(first);
  }
}
function knownProfileFor(person) {
  for (const key of profileCacheKeys(person)) {
    const hit = state.profileCache.get(key);
    if (hit && (hit.avatar || hit.banner)) return hit;
  }
  // Membro conhecido salvo (foto enxuta do roster): vale entre
  // sessoes e na sonda de presenca, onde a foto cheia nao vem.
  try {
    const code = memberRosterGroupCode();
    const list = code ? (loadKnownMembers()[code] || []) : [];
    const hit = list.find((m) => sameKnownMember(m, person)
      && (m.avatar || m.banner));
    if (hit) return hit;
  } catch (e) {}
  return null;
}
function rememberKnownMember(person, groupCodeOverride) {
  const groupCode = groupCodeOverride
    || (state.entryMode === 'group' ? state.roomCode : '');
  if (!groupCode || !person) return;
  if (person.self || (person.id && person.id === state.myId)) return;
  const name = String(person.displayName || person.name || '')
    .replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!name) return;
  // Eu nunca entro na minha própria lista de membros do grupo.
  const own = loadProfile();
  if (person.personId && own.personId && person.personId === own.personId) return;
  if (person.account && ownAccountKey() && person.account === ownAccountKey()) return;
  const ownKey = (own.handle || own.displayName || state.myName || '').toLowerCase();
  const personKey = (person.handle || name).toLowerCase();
  if (ownKey && personKey === ownKey && !person.personId) return;
  const all = loadKnownMembers();
  const list = Array.isArray(all[groupCode]) ? all[groupCode] : [];
  const entry = {
    name, displayName: name, handle: sanitizeHandle(person.handle),
    personId: /^[a-z0-9]{8,32}$/.test(String(person.personId || ''))
      ? String(person.personId) : '',
    account: String(person.account || '').trim().toLowerCase().slice(0, 60),
    status: String(person.status || '').slice(0, 60),
    presenceStatus: sanitizePresenceStatus(person.presenceStatus),
    accent: validAccent(person.accent, name),
    // Membro conhecido guarda copia enxuta (igual ao roster): foto/
    // banner animados em tamanho cheio por membro estouravam o
    // localStorage e a sonda de presenca.
    avatar: validImageDataUrl(person.avatar, 200000) ? person.avatar : '',
    banner: validImageDataUrl(person.banner, 400000) ? person.banner : '',
    lastSeen: Date.now()
  };
  const index = list.findIndex((m) => sameKnownMember(m, entry));
  if (index >= 0) {
    // Atualiza a entrada existente no lugar: trocar foto/nome/handle
    // nunca cria um segundo membro. Sonda sem foto não apaga a salva.
    const old = list[index];
    entry.avatar = entry.avatar || old.avatar || '';
    entry.banner = entry.banner || old.banner || '';
    entry.status = entry.status || old.status || '';
    entry.presenceStatus = sanitizePresenceStatus(entry.presenceStatus || old.presenceStatus);
    entry.accent = entry.accent || old.accent || '';
    entry.handle = entry.handle || old.handle || '';
    entry.personId = entry.personId || old.personId || '';
    entry.account = entry.account || old.account || '';
    list[index] = entry;
    // Remove qualquer duplicado restante da mesma pessoa.
    for (let i = list.length - 1; i > index; i--) {
      if (sameKnownMember(list[i], entry)) list.splice(i, 1);
    }
  } else list.push(entry);
  all[groupCode] = list.slice(-60);
  try { localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(all)); } catch (e) {}
}
function sendProfileTo(remoteId) {
  if (!remoteId || remoteId === state.myId) return;
  sendTo(remoteId, {
    type: 'profile', profile: profileSyncPayload(), profileHash: profileHash()
  });
}
function broadcastProfile() {
  broadcast({
    type: 'profile', profile: profileSyncPayload(), profileHash: profileHash()
  });
}

/* Roster do grupo (1.7.18, mesmo protocolo do mobile v4): a lista de
   membros conhecidos sincroniza pelo canal de dados existente, para
   PC e celular enxergarem o mesmo grupo mesmo com gente offline.
   {type:'member-roster-request'} e {type:'member-roster', version:1,
   sentAt, members:[{personId,displayName,handle,status,
   presenceStatus,accent,avatar,banner,lastSeen}]}, teto 60, merge
   sem loop (so republica se mudou), sem segredos. Cliente antigo
   ignora os tipos novos sem quebrar. */
const MEMBER_ROSTER_MAX = 60;
function sanitizeMemberRosterEntry(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.displayName || raw.name || '')
    .replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!name) return null;
  const at = Number(now) || Date.now();
  let lastSeen = Number(raw.lastSeen);
  if (!Number.isFinite(lastSeen) || lastSeen <= 0) lastSeen = at;
  lastSeen = Math.min(lastSeen, at + 5 * 60 * 1000);
  return {
    name, displayName: name,
    handle: sanitizeHandle(raw.handle),
    personId: /^[a-z0-9]{8,32}$/.test(String(raw.personId || ''))
      ? String(raw.personId) : '',
    account: String(raw.account || '').trim().toLowerCase().slice(0, 60),
    status: String(raw.status || '').slice(0, 60),
    presenceStatus: sanitizePresenceStatus(raw.presenceStatus),
    accent: validAccent(raw.accent, name),
    avatar: validImageDataUrl(raw.avatar, 200000) ? raw.avatar : '',
    banner: validImageDataUrl(raw.banner, 400000) ? raw.banner : '',
    lastSeen
  };
}
function isSelfRosterEntry(entry) {
  const own = loadProfile();
  if (!entry || !own) return false;
  if (entry.account && ownAccountKey()
      && entry.account === ownAccountKey()) return true;
  if (entry.personId && own.personId) return entry.personId === own.personId;
  const eh = sanitizeHandle(entry.handle);
  const oh = sanitizeHandle(own.handle);
  if (eh && oh) return eh === oh;
  return !entry.personId
    && entry.displayName.toLowerCase()
      === String(own.displayName || state.myName || '').trim().toLowerCase();
}
function mergeMemberRosterEntries(existing, incoming, opts) {
  const merged = [];
  const add = (raw) => {
    const entry = sanitizeMemberRosterEntry(raw, opts && opts.now);
    if (!entry) return;
    if (!(opts && opts.includeSelf) && isSelfRosterEntry(entry)) return;
    const index = merged.findIndex((m) => sameKnownMember(m, entry));
    if (index < 0) { merged.push(entry); return; }
    const old = merged[index];
    const newer = entry.lastSeen >= old.lastSeen ? entry : old;
    const older = newer === entry ? old : entry;
    merged[index] = {
      name: newer.displayName, displayName: newer.displayName,
      handle: newer.handle || older.handle || '',
      personId: newer.personId || older.personId || '',
      account: newer.account || older.account || '',
      status: newer.status || older.status || '',
      presenceStatus: sanitizePresenceStatus(
        newer.presenceStatus || older.presenceStatus),
      accent: newer.accent || older.accent || '',
      avatar: newer.avatar || older.avatar || '',
      banner: newer.banner || older.banner || '',
      lastSeen: Math.max(old.lastSeen || 0, entry.lastSeen || 0)
    };
  };
  (Array.isArray(existing) ? existing : []).forEach(add);
  (Array.isArray(incoming) ? incoming.slice(0, 100) : []).forEach(add);
  merged.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  return merged.slice(0, MEMBER_ROSTER_MAX);
}
function memberRosterGroupCode() {
  if (state.entryMode === 'group' && state.roomCode) return state.roomCode;
  const group = selectedGroup();
  return group ? group.code : '';
}
function buildMemberRosterMessage() {
  const now = Date.now();
  const profile = loadProfile();
  const code = memberRosterGroupCode();
  const known = code ? (loadKnownMembers()[code] || []) : [];
  const present = Array.from(state.participants.values())
    .map((part) => Object.assign(participantPerson(part),
      { lastSeen: Math.max(part.lastSeenAt || 0, now - 1000) }));
  const self = {
    personId: profile.personId || '',
    account: ownAccountKey(),
    displayName: profile.displayName || state.myName || '',
    handle: profile.handle || '', status: profile.status || '',
    presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
    accent: profile.accent || '',
    avatar: validImageDataUrl(profile.avatarSync, 200000)
      ? profile.avatarSync
      : (validImageDataUrl(profile.avatar, 200000) ? profile.avatar : ''),
    banner: validImageDataUrl(profile.bannerSync, 400000)
      ? profile.bannerSync
      : (validImageDataUrl(profile.banner, 400000) ? profile.banner : ''),
    lastSeen: now
  };
  return {
    type: 'member-roster', version: 1, sentAt: now,
    appVersion: ownAppVersion(),
    members: mergeMemberRosterEntries(known.concat(present), [self],
      { now, includeSelf: true })
  };
}
function rosterCanonical(members) {
  // lastSeen muda a cada envio (relogio): se entrar no hash/comparacao,
  // cada lado ve "mudou" e republica para o outro em loop a cada
  // ~900 ms, com foto/banner junto. Mudanca de verdade e o resto.
  return (Array.isArray(members) ? members : []).map((m) => {
    const copy = Object.assign({}, m);
    delete copy.lastSeen;
    return copy;
  });
}
function publishMemberRoster(destinationId) {
  if (!state.joined && !state.lkLobby && !destinationId) return false;
  const msg = buildMemberRosterMessage();
  if (!destinationId) {
    const hash = profileHash(rosterCanonical(msg.members));
    if (hash === state.rosterSentHash) return false;
    broadcast(msg);
    state.rosterSentHash = hash;
    return true;
  }
  return sendTo(destinationId, msg);
}
function scheduleMemberRosterPublish() {
  clearTimeout(state.rosterTimer);
  state.rosterTimer = setTimeout(() => publishMemberRoster(), 900);
}
function requestMemberRoster(destinationId) {
  const msg = { type: 'member-roster-request', appVersion: ownAppVersion() };
  if (destinationId) return sendTo(destinationId, msg);
  broadcast(msg);
  return true;
}
function applyMemberRoster(incoming) {
  const code = memberRosterGroupCode();
  if (!code || !Array.isArray(incoming)) return false;
  const all = loadKnownMembers();
  const before = mergeMemberRosterEntries([], all[code] || []);
  const after = mergeMemberRosterEntries(before, incoming);
  if (JSON.stringify(rosterCanonical(before))
      === JSON.stringify(rosterCanonical(after))) {
    // So o lastSeen avancou: atualiza em silencio, sem republicar
    // (era o loop de broadcast do roster em call ociosa).
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      all[code] = after;
      try {
        localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(all));
      } catch (e) {}
    }
    return false;
  }
  all[code] = after;
  try {
    localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(all));
  } catch (e) {
    try {
      all[code] = after.map((m) => Object.assign({}, m,
        { avatar: '', banner: '' }));
      localStorage.setItem(KNOWN_MEMBERS_KEY, JSON.stringify(all));
    } catch (e2) {}
  }
  renderParticipants();
  scheduleMemberRosterPublish();
  return true;
}
function maybeRequestProfile(remoteId, hash) {
  if (!remoteId || !hash) return;
  const p = state.participants.get(remoteId);
  // 1.7.35: compara com o hash do perfil APLICADO. Antes comparava
  // com p.profileHash, que a propria mensagem de presenca acabava de
  // sobrescrever com esse hash: o pedido nunca saia e quem estava
  // fora da call (lobby) ficava sem a foto de quem estava dentro.
  if (p && p.appliedProfileHash === hash && p.profile) return;
  const asked = state.profileRequests.get(remoteId);
  if (asked && asked.hash === hash && Date.now() - asked.at < 15000) return;
  state.profileRequests.set(remoteId, { hash, at: Date.now() });
  sendTo(remoteId, { type: 'profile-request' });
}
function requestProfileIfMissing(remoteId) {
  if (!remoteId || remoteId === state.myId) return;
  const p = state.participants.get(remoteId);
  if (p && p.profile && (p.profile.avatar || p.appliedProfileHash)) return;
  const asked = state.profileRequests.get(remoteId);
  if (asked && Date.now() - asked.at < 15000) return;
  state.profileRequests.set(remoteId,
    { hash: (p && p.profileHash) || '', at: Date.now() });
  sendTo(remoteId, { type: 'profile-request' });
}
function applyRemoteProfile(remoteId, payload, hash) {
  if (!payload || typeof payload !== 'object') return;
  const profile = {
    personId: /^[a-z0-9]{8,32}$/.test(String(payload.personId || ''))
      ? String(payload.personId) : '',
    displayName: String(payload.displayName || '').slice(0, 30),
    handle: sanitizeHandle(payload.handle),
    status: String(payload.status || '').slice(0, 60),
    presenceStatus: sanitizePresenceStatus(payload.presenceStatus),
    accent: validAccent(payload.accent, payload.displayName),
    avatar: validImageDataUrl(payload.avatar, PROFILE_AVATAR_MAX_CHARS) ? payload.avatar : '',
    banner: validImageDataUrl(payload.banner, PROFILE_BANNER_MAX_CHARS) ? payload.banner : ''
  };
  const p = upsertParticipant(remoteId, {
    name: profile.displayName || undefined
  });
  if (!p) return;
  p.profile = profile;
  if (profile.personId) p.personId = profile.personId;
  p.profileHash = hash || profileHash(profile);
  p.appliedProfileHash = p.profileHash;
  cacheKnownProfile(Object.assign({}, profile, {
    account: p.account || (p.callClaim && p.callClaim.account) || ''
  }));
  state.profileRequests.delete(remoteId);
  rememberKnownMember(participantPerson(p));
  renderParticipants();
}

/* ---------------- identidade do grupo (nome/foto/banner) ----------------
   Mesmo código de convite = mesma call, mas até a 1.0.7 nome/foto/banner
   eram só locais: quem entrava pelo convite via um grupo "novo", sem a
   foto de quem criou. Agora a identidade sincroniza pelo canal de dados
   (igual ao perfil): quem CRIOU o grupo é a autoridade do nome/foto/
   banner/cor; quem entrou pelo convite adota e salva a identidade, e
   nas próximas entradas já vê o grupo igual ao de quem criou. Sem
   contas/backend: a troca acontece dentro da call (hello/welcome e ao
   editar), imagens só na entrada/mudança (hash no heartbeat detecta
   diferença sem reenviar imagem). */

function groupIdentityHash(payload) {
  const text = JSON.stringify({
    name: payload.name || '', accent: payload.accent || '',
    icon: payload.icon || '', banner: payload.banner || ''
  });
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return 'g' + (hash >>> 0).toString(36);
}
function groupIdentityPayload(group) {
  if (!group) return null;
  const icon = validImageDataUrl(group.iconSync, 200000) ? group.iconSync
    : (validImageDataUrl(group.icon, 200000) ? group.icon : '');
  const banner = validImageDataUrl(group.bannerSync, 400000) ? group.bannerSync
    : (validImageDataUrl(group.banner, 400000) ? group.banner : '');
  const payload = {
    name: String(group.name || 'Grupo do convite').slice(0, 40),
    accent: validAccent(group.accent, group.name),
    icon, banner,
    owner: group.owner === true,
    updatedAt: Number(group.identityUpdatedAt) || 0,
    voiceChannels: groupVoiceChannels(group),
    channelsUpdatedAt: Number(group.channelsUpdatedAt) || 0
  };
  payload.hash = groupIdentityHash(payload);
  // Autoridade = identidade oficial: criada aqui, ou adotada de quem
  // criou (hash igual ao último sincronizado), ou grupo antigo (antes
  // da 1.0.8, sem marca de dono) que já tem foto/banner definidos.
  payload.authority = payload.owner
    || (!!group.identitySyncedHash && group.identitySyncedHash === payload.hash)
    || (group.owner == null && !!(icon || banner));
  // Edição local de quem entrou pelo convite: vale só neste PC e perde
  // para a identidade oficial na próxima sincronização.
  payload.localOverride = group.owner === false
    && !!group.identitySyncedHash && group.identitySyncedHash !== payload.hash;
  return payload;
}
function sanitizeGroupIdentity(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const clean = {
    name: String(payload.name || 'Grupo do convite').slice(0, 40),
    accent: validAccent(payload.accent, payload.name),
    icon: validImageDataUrl(payload.icon, 200000) ? payload.icon : '',
    banner: validImageDataUrl(payload.banner, 400000) ? payload.banner : '',
    owner: payload.owner === true,
    authority: payload.authority === true,
    localOverride: payload.localOverride === true,
    // Relogio adiantado nao congela a identidade: timestamp futuro
    // alem da tolerancia de 5 min e preso nela, senao nenhuma edicao
    // local posterior venceria a identidade velha.
    updatedAt: Math.min(Math.max(0, Number(payload.updatedAt) || 0),
      Date.now() + 5 * 60 * 1000),
    voiceChannels: sanitizeVoiceChannels(payload.voiceChannels),
    channelsUpdatedAt: Math.min(
      Math.max(0, Number(payload.channelsUpdatedAt) || 0),
      Date.now() + 5 * 60 * 1000)
  };
  clean.hash = groupIdentityHash(clean);
  return clean;
}
function groupIdentityCompleteness(payload) {
  return (payload.icon ? 2 : 0) + (payload.banner ? 2 : 0)
    + (payload.name && payload.name !== 'Meu grupo'
      && payload.name !== 'Grupo do convite' ? 1 : 0);
}
// 1 = remoto vence, -1 = local vence, 0 = mesma identidade.
// Ordem: edição local de convidado perde; identidade oficial vence;
// depois a mais recente (conflito de dois criadores do mesmo código);
// depois a mais completa (grupo antigo com foto vence o placeholder de
// quem acabou de adicionar); desempate final pelo hash — os dois lados
// calculam igual e convergem para a mesma identidade.
function compareGroupIdentity(remote, local) {
  if (!remote || !local) return 0;
  if (remote.hash === local.hash) return 0;
  if (!!remote.localOverride !== !!local.localOverride) {
    return remote.localOverride ? -1 : 1;
  }
  if (!!remote.authority !== !!local.authority) return remote.authority ? 1 : -1;
  if (remote.updatedAt !== local.updatedAt) {
    return remote.updatedAt > local.updatedAt ? 1 : -1;
  }
  const rc = groupIdentityCompleteness(remote);
  const lc = groupIdentityCompleteness(local);
  if (rc !== lc) return rc > lc ? 1 : -1;
  return remote.hash > local.hash ? 1 : -1;
}
function currentCallGroup() {
  if (state.entryMode !== 'group' || !state.roomCode) return null;
  return loadGroups().find((g) => g.code === state.roomCode) || null;
}
function groupIdentitySourceLabel(group) {
  if (!group) return 'sem sala';
  if (group.owner === true) return 'criador (você define foto/banner)';
  if (group.owner === false) return 'convidado (foto/banner de quem criou)';
  return 'sala migrada (dono definido na primeira sincronização)';
}
function ownAppVersion() {
  const v = state.appVersion || '';
  return v.indexOf('web-') === 0 || !v ? '1.7.42' : v;
}
// 1.7.30: PC e celular tem numeracao propria (desktop 1.7.x, mobile
// 0.x). Comparar os numeros entre plataformas gerava o aviso errado
// "mobile-0.9.0, atualizem para 1.7.29". Desktop compara com desktop;
// mobile so e avaliado pelo numero de protocolo comum, quando vier.
const CALL_PROTOCOL_VERSION = 2;
function appVersionPlatform(version) {
  const text = String(version || '').trim().toLowerCase();
  if (/^mobile-\d+\.\d+\.\d+/.test(text)) return 'mobile';
  if (/^web-\d+\.\d+\.\d+/.test(text)) return 'web';
  if (/^\d+\.\d+\.\d+$/.test(text)) return 'desktop';
  return '';
}
function checkRemoteVersion(remoteId, version, name, opts) {
  const platform = (opts && opts.platform)
    || appVersionPlatform(version);
  const protocol = opts && Number(opts.protocol);
  if (platform === 'mobile' || platform === 'web') {
    // Celular nunca e mandado atualizar para a numeracao do PC. Sem
    // protocolo comum informado nao da para julgar a versao mobile
    // daqui; com protocolo menor, o aviso e generico por aparelho.
    if (!Number.isFinite(protocol) || protocol >= CALL_PROTOCOL_VERSION) return;
  } else if (version && version === ownAppVersion()) return;
  const shown = version || 'antiga (anterior à 1.0.8)';
  const key = String(remoteId || name || '') + '|' + shown;
  if (state.versionWarned.has(key)) return;
  state.versionWarned.add(key);
  const msg = platform === 'mobile'
    ? (name || 'Outra pessoa') + ' está numa versão antiga do Call do Rato'
      + ' no celular (' + shown + '). Peça para atualizar o aplicativo'
      + ' no celular para a versão mais recente dele.'
    : (name || 'Outra pessoa') + ' está na versão ' + shown
      + ' do Call do Rato no computador e você na ' + ownAppVersion()
      + '. Atualizem o Call do Rato no computador para a versão mais'
      + ' recente (' + ownAppVersion() + ') para todo mundo entrar na'
      + ' mesma sala sem problema.';
  entryTimelineLog('versão diferente detectada: ' + (name || 'outra pessoa')
    + ' na ' + shown + ', eu na ' + ownAppVersion());
  if (opts && opts.banner) showBanner(msg);
  addLogMessage(msg, true);
  if (!state.joined) showStartStatus(msg);
}
// Impressão digital curta do código normalizado + id de entrada derivado.
// Serve para comparar diagnósticos dos dois lados sem revelar o código:
// impressão igual = mesmo código e mesma entrada; diferente = códigos
// diferentes (convite antigo/errado), mesmo que o nome do grupo seja igual.
function groupCodeFingerprint(code) {
  const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const text = clean + '|' + hostPeerId(clean);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36).padStart(7, '0').slice(0, 7);
}
function sendGroupIdentityTo(remoteId) {
  if (!remoteId || remoteId === state.myId) return;
  const group = currentCallGroup();
  if (!group) return;
  sendTo(remoteId, { type: 'group-identity', identity: groupIdentityPayload(group) });
}
function broadcastGroupIdentity() {
  const group = currentCallGroup();
  if (!group) return;
  broadcast({ type: 'group-identity', identity: groupIdentityPayload(group) });
}
function maybeRequestGroupIdentity(remoteId, hash) {
  if (!remoteId || !hash || state.entryMode !== 'group') return;
  const group = currentCallGroup();
  if (!group) return;
  if (groupIdentityPayload(group).hash === hash) return;
  if (state.groupIdentityRequests.get(remoteId) === hash) return;
  state.groupIdentityRequests.set(remoteId, hash);
  sendTo(remoteId, { type: 'group-identity-request' });
}
function applyRemoteGroupIdentity(remoteId, payload) {
  if (state.entryMode !== 'group' || !state.roomCode) return;
  const remote = sanitizeGroupIdentity(payload);
  if (!remote) return;
  state.groupIdentityRequests.delete(remoteId);
  const groups = loadGroups();
  let target = groups.find((g) => g.code === state.roomCode);
  if (!target) {
    target = {
      name: 'Grupo do convite', code: state.roomCode,
      accent: derivedAccent('Grupo do convite'), icon: '', banner: '',
      pendingInvite: true, pendingError: '', pendingAt: Date.now(),
      iconSync: '', bannerSync: '', owner: false,
      identityUpdatedAt: 0, identitySyncedHash: ''
    };
    groups.push(target);
  }
  const local = groupIdentityPayload(target);
  // Canais de voz: lista de quem criou (autoridade) e mais recente
  // vence, mesmo se nome/foto já estiverem sincronizados.
  if (remote.authority
      && remote.channelsUpdatedAt > (target.channelsUpdatedAt || 0)) {
    target.voiceChannels = remote.voiceChannels;
    target.channelsUpdatedAt = remote.channelsUpdatedAt;
    saveGroups(groups);
    renderGroups();
    addLogMessage('Canais de voz da sala atualizados: '
      + remote.voiceChannels.map((c) => c.name).join(', ') + '.', false);
  }
  const verdict = compareGroupIdentity(remote, local);
  if (verdict > 0) {
    // Identidade oficial chegou: adota e salva, para a próxima entrada
    // já mostrar o grupo com o nome/foto/banner de quem criou.
    target.name = remote.name;
    target.accent = remote.accent;
    target.icon = remote.icon;
    target.banner = remote.banner;
    target.iconSync = remote.icon;
    target.bannerSync = remote.banner;
    target.owner = false;
    target.identityUpdatedAt = remote.updatedAt;
    target.identitySyncedHash = remote.hash;
    target.voiceChannels = remote.voiceChannels;
    target.channelsUpdatedAt = remote.channelsUpdatedAt;
    saveGroups(groups);
    state.groupName = remote.name;
    renderGroups();
    toast('Sala sincronizada: a identidade oficial agora é "' + remote.name
      + '", com a foto e o banner de quem criou a sala.');
  } else if (verdict < 0) {
    // A minha identidade vence: se é grupo antigo sem dono marcado,
    // assumo como criador; e mando a identidade para o outro lado
    // adotar e os dois convergirem.
    if (target.owner == null) {
      target.owner = true;
      target.identitySyncedHash = local.hash;
      saveGroups(groups);
    }
    if (remoteId && remoteId !== state.discoveryConnId) {
      sendGroupIdentityTo(remoteId);
    }
  } else {
    // Mesma identidade: só acerta a marca de dono quando dá para saber.
    if (target.owner == null && remote.owner) {
      target.owner = false;
      target.identitySyncedHash = remote.hash;
      target.identityUpdatedAt = Math.max(target.identityUpdatedAt || 0, remote.updatedAt);
      saveGroups(groups);
    } else if (target.owner == null && remote.authority && !remote.owner) {
      // O outro lado só repassa a identidade adotada: o criador sou eu.
      target.owner = true;
      target.identitySyncedHash = local.hash;
      saveGroups(groups);
    }
  }
}

/* ---------------- participantes / chat ---------------- */

function upsertParticipant(id, info) {
  if (!id || id === state.myId) return null;
  let p = state.participants.get(id);
  const isNewParticipant = !p;
  const wasInCall = p ? p.inCall !== false : null;
  if (!p) {
    p = {
      id, name: String((info && info.name) || 'Convidado').slice(0, 30),
      muted: false,
      sharing: false, shareSessionId: null, stateSeq: null, isHost: false,
      joinedAt: Date.now(),
      lastSeenAt: Date.now() - ((info && info.lastSeenAgeMs) || 0),
      lastMediaAt: 0
    };
    state.participants.set(id, p);
  }
  if (info) {
    // Mensagem de presença antiga (chegou atrasada) não pode desfazer um
    // estado mais novo — ex.: heartbeat "não transmitindo" de antes do
    // share-start chegando depois que a tela já apareceu.
    const seq = (typeof info.stateSeq === 'number') ? info.stateSeq : null;
    const stale = seq !== null && p.stateSeq !== null && seq < p.stateSeq;
    if (!stale) {
      if (seq !== null) p.stateSeq = Math.max(p.stateSeq || 0, seq);
      if (info.name) p.name = String(info.name).slice(0, 30);
      if (info.appVersion) p.appVersion = String(info.appVersion).slice(0, 16);
      if (info.profileHash) {
        p.profileHash = String(info.profileHash).slice(0, 24);
      }
      if (/^[a-z0-9]{8,32}$/.test(String(info.personId || ''))) {
        p.personId = String(info.personId);
      }
      if (info.sessionId) p.sessionId = String(info.sessionId).slice(0, 40);
      if (info.account) {
        p.account = String(info.account).trim().toLowerCase().slice(0, 60);
      }
      const incomingClaim = sanitizeCallClaim(info.callClaim);
      if (incomingClaim) {
        p.callClaim = incomingClaim;
        p.account = incomingClaim.account;
        noteSeenCallClaim(incomingClaim);
      } else if (info.inCall === false) {
        p.callClaim = null;
      }
      if (info.handle || info.status || info.accent || info.presenceStatus) {
        p.profile = Object.assign({}, p.profile || {}, {
          handle: sanitizeHandle(info.handle || (p.profile && p.profile.handle)),
          status: String(info.status || (p.profile && p.profile.status) || '').slice(0, 60),
          presenceStatus: sanitizePresenceStatus(
            info.presenceStatus || (p.profile && p.profile.presenceStatus)),
          accent: validAccent(info.accent || (p.profile && p.profile.accent), p.name)
        });
        p.presenceStatus = p.profile.presenceStatus;
      }
      if (typeof info.muted === 'boolean') p.muted = info.muted;
      if (typeof info.sharing === 'boolean') p.sharing = info.sharing;
      if (typeof info.inCall === 'boolean') p.inCall = info.inCall;
      if (p.inCall === false) {
        // So na sala (mobile): sem microfone, sem tela, sem falando.
        p.muted = false; p.sharing = false; p.shareSessionId = null;
        state.soundPresence.delete(id);
        state.remoteAudioLevel.set(id, 0);
        cancelPendingJoinAnnounce(id);
      }
      if ('shareSessionId' in info) {
        p.shareSessionId = info.shareSessionId
          ? String(info.shareSessionId).slice(0, 80) : null;
      }
      if (typeof info.isHost === 'boolean') p.isHost = info.isHost;
      if (typeof info.hostOnline === 'boolean') p.hostOnline = info.hostOnline;
      if (Array.isArray(info.watching)) {
        p.watchingShares = info.watching.slice(0, 20)
          .map((id2) => String(id2).slice(0, 80));
        // Atualiza mapa de espectadores sem re-render recursivo aqui;
        // renderStage e chamado por quem recebe watch-state/state.
        for (const [ownerId, set] of state.shareWatchers) {
          set.delete(id); if (!set.size) state.shareWatchers.delete(ownerId);
        }
        for (const ownerId of p.watchingShares) {
          if (!state.shareWatchers.has(ownerId)) state.shareWatchers.set(ownerId, new Set());
          state.shareWatchers.get(ownerId).add(id);
        }
      }
    }
  }
  renderParticipants();
  // Reconciliação: estado sincronizado manda no tile. Se a pessoa diz que
  // não está transmitindo (ou trocou de sessão), tile antigo não fica.
  reconcileRemoteShare(id);
  // Duplicado da mesma pessoa entrando/saindo muda qual ajuste de
  // volume vale em cada aparelho: reaplica nos dois.
  applyRemoteVoiceVolume(id);
  for (const other of state.participants.values()) {
    if (other.id !== id
        && samePersonForDisplay(participantPerson(other),
          participantPerson(p))) {
      applyRemoteVoiceVolume(other.id);
    }
  }
  // Som de entrar: só pessoa nova de verdade, já dentro da call.
  // (welcome chega antes de joined=true e é semeado em silêncio.)
  if (!isNewParticipant && wasInCall === false && p.inCall !== false
      && state.joined && !state.leaving && canAnnounceJoin(id)) {
    // Estava so na sala e entrou na call agora: anuncia uma vez
    // (reconexao com fantasma da mesma pessoa nao duplica o log).
    recordAnnouncedJoin(id);
    noteParticipantJoinedSound(id);
    addChatMessage('', p.name + ' entrou na call.', true);
    notifyDesktop('Call do Rato', p.name + ' entrou na call.', 'join');
  }
  if (isNewParticipant && p.inCall !== false) {
    // Entrada ainda não confirmada (hello chegou mas a conexão pode
    // cair em seguida): o som/chat só vão na confirmação, para não
    // anunciar "entrou" + "saiu" de quem nem conseguiu entrar.
    if (!state.pendingJoinAnnounce.has(id)) noteParticipantJoinedSound(id);
    // Membro conhecido do grupo (fica na lista mesmo depois de sair);
    // o perfil sincronizado atualiza foto/@ depois, via applyRemoteProfile.
    rememberKnownMember(participantPerson(p));
  } else if (isNewParticipant) {
    rememberKnownMember(participantPerson(p));
  }
  return p;
}

function participantRow(person, className) {
  const li = document.createElement('li');
  const roomOnly = person.presence === 'room' || person.inCall === false;
  li.className = className
    + (person.presence === 'away' || roomOnly ? ' member-away' : '');
  li.dataset.peerId = person.id || '';
  if (person.presence) {
    const wrap = document.createElement('span');
    wrap.className = 'avatar-wrap';
    wrap.appendChild(avatarEl(person));
    const dot = document.createElement('span');
    dot.className = 'presence-dot presence-'
      + sanitizePresenceStatus(person.presenceStatus)
      + (person.presence === 'call' && !roomOnly ? ' in-call' : ' away');
    dot.title = presenceStatusLabel(person.presenceStatus)
      + (roomOnly ? ' · na sala, fora da call'
        : (person.presence === 'call' ? ' · na call' : ' · fora da call'));
    wrap.appendChild(dot);
    li.appendChild(wrap);
  } else {
    li.appendChild(avatarEl(person));
  }
  const names = document.createElement('div');
  names.className = 'participant-names';
  const nm = document.createElement('div');
  nm.className = 'participant-name';
  nm.textContent = person.displayName || person.name;
  if (person.self) {
    const you = document.createElement('span');
    you.className = 'you';
    you.textContent = ' (você)';
    nm.appendChild(you);
  }
  names.appendChild(nm);
  const hostLabel = person.hostOnline ? 'Online segurando a sala' : '';
  // 1.7.25: no painel de membros (direita) o status da pessoa manda;
  // na sidebar do canal de voz continua o nome do canal.
  const sub = roomOnly
    ? (person.status || 'Na sala · fora da call')
    : person.presence === 'away'
    ? ('Offline' + (person.lastSeenLabel ? ' · ' + person.lastSeenLabel : ''))
    : className === 'member'
    ? (person.status || hostLabel || 'Na call')
    : (hostLabel
      || (person.voiceChannelName || '')
      || person.status || '');
  if (sub) {
    const status = document.createElement('div');
    status.className = 'participant-status';
    status.textContent = sub;
    names.appendChild(status);
  }
  const icons = document.createElement('div');
  icons.className = 'participant-icons';
  if (!roomOnly && person.sharing) {
    const live = document.createElement('span');
    live.className = 'live';
    live.textContent = 'AO VIVO';
    icons.appendChild(live);
  }
  if (!roomOnly && person.muted) {
    const mic = document.createElement('span');
    mic.className = 'participant-mic-off';
    mic.innerHTML = iconSvg('mic-off', 'ic ic-sm');
    mic.title = 'Microfone silenciado';
    icons.appendChild(mic);
  }
  if (!roomOnly && person.connectionQuality) {
    const q = document.createElement('span');
    q.className = 'conn-quality conn-quality-' + person.connectionQuality;
    q.innerHTML = iconSvg('activity', 'ic ic-sm');
    const quality = state.connectionQuality.get(person.id) || {};
    q.title = 'Conexão ' + person.connectionQuality
      + (typeof quality.rttMs === 'number' ? ' · ping ' + quality.rttMs + ' ms' : '')
      + (typeof quality.lossPct === 'number' ? ' · perda ' + quality.lossPct + '%' : '');
    q.setAttribute('aria-label', q.title);
    icons.appendChild(q);
  }
  const localVolume = (!person.self && person.id)
    ? getUserVolume(person) : null;
  if (!roomOnly && localVolume && (localVolume.muted || localVolume.volume <= 0)) {
    // 1.7.30: mute/volume 0 persistido nunca fica invisivel (era um
    // caminho para "ninguem ouve ele" sem ninguem perceber). Chip
    // visivel na linha; botao direito / perfil desfaz na hora.
    const localMute = document.createElement('span');
    localMute.className = 'local-mute-chip';
    localMute.innerHTML = iconSvg('volume-x', 'ic ic-sm')
      + '<span>' + (localVolume.muted
        ? 'Silenciado só para você' : 'Volume 0% só para você') + '</span>';
    localMute.title = 'Você silenciou esta pessoa só neste aparelho. '
      + 'Botão direito nela para voltar a ouvir.';
    icons.appendChild(localMute);
  }
  li.append(names, icons);
  li.title = 'Ver perfil de ' + (person.displayName || person.name)
    + (person.self || roomOnly ? '' : ' · botão direito: volume desta pessoa');
  li.addEventListener('click', () => showProfileCard(person, !!person.self));
  if (!roomOnly && !person.self && person.id) {
    li.addEventListener('contextmenu', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      showUserVolumeMenu(person, e);
    });
  }
  return li;
}

/* ---------------- presença fora da call (sonda de lista) ----------------
   Quem saiu da call (ou ainda não entrou) quer saber se já tem gente
   lá, igual ao Discord. Sem contas/backend, a lista só existe dentro
   da call — então o programa faz uma SONDA curta: conecta só dados em
   quem segura a entrada do grupo (mesmo id derivado do convite, ou
   seja, só quem tem o convite consegue perguntar), pede a lista de
   quem está na call e desconecta. Não entra na call, não abre
   microfone/tela, não aparece como participante/fantasma e não toca
   som de entrar/sair para quem está dentro. Se a rede bloquear a
   sonda, o estado é "não deu para verificar" — nunca finge vazio. */

const PRESENCE_SELECTED_MS = 18000; // grupo selecionado: reverifica
const PRESENCE_RAIL_MS = 45000;     // outros grupos do trilho
const PRESENCE_PROBE_TIMEOUT_MS = 15000;

function presenceProbeState(code) {
  if (!code) return null;
  let probe = state.presenceProbes.get(code);
  if (!probe) {
    probe = {
      status: 'unknown', // unknown|checking|ok|empty|error
      roster: [], checkedAt: 0, lastSuccessAt: 0, error: '',
      inFlight: null, unavailableStreak: 0, nextDueAt: 0,
      identityHash: '', identityUpdatedAt: 0, reverse: ''
    };
    state.presenceProbes.set(code, probe);
  }
  return probe;
}
function formatClockTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function presenceFreshnessLabel(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 45000) return 'atualizado agora há pouco';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return 'atualizado há ' + minutes + ' min';
  return 'atualizado às ' + formatClockTime(ts);
}
function sanitizeRosterPerson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.displayName || raw.name || '').trim().slice(0, 30);
  if (!name) return null;
  return {
    id: String(raw.id || '').slice(0, 80),
    personId: /^[a-z0-9]{8,32}$/.test(String(raw.personId || ''))
      ? String(raw.personId) : '',
    name, displayName: name,
    handle: sanitizeHandle(raw.handle),
    status: String(raw.status || '').slice(0, 60),
    presenceStatus: sanitizePresenceStatus(raw.presenceStatus),
    accent: validAccent(raw.accent, name),
    avatar: validImageDataUrl(raw.avatar, 200000) ? raw.avatar : '',
    banner: validImageDataUrl(raw.banner, 400000) ? raw.banner : '',
    account: String(raw.account || '').trim().toLowerCase().slice(0, 60),
    platform: String(raw.platform || '').slice(0, 16),
    protocol: Number(raw.protocol) || 0,
    callClaim: sanitizeCallClaim(raw.callClaim),
    inCall: raw.inCall !== false,
    muted: raw.inCall !== false && raw.muted === true,
    sharing: raw.inCall !== false && raw.sharing === true,
    isHost: raw.isHost === true,
    hostOnline: raw.hostOnline === true,
    profileHash: String(raw.profileHash || '').slice(0, 24),
    appVersion: String(raw.appVersion || '').slice(0, 16),
    presence: raw.inCall === false ? 'room' : 'call'
  };
}
function rosterPersonPayload(person, extra) {
  return Object.assign({
    id: person.id || '', personId: person.personId || '',
    name: person.displayName || person.name,
    displayName: person.displayName || person.name,
    handle: person.handle || '', status: person.status || '',
    presenceStatus: sanitizePresenceStatus(person.presenceStatus),
    accent: person.accent || '',
    // Sonda responde a cada ~18 s: foto/banner vao enxutos (o lado
    // que recebe ja cortava em 200/400 mil; mandar o GIF cheio de
    // todo mundo era banda a toa).
    avatar: validImageDataUrl(person.avatar, 200000) ? person.avatar : '',
    banner: validImageDataUrl(person.banner, 400000) ? person.banner : '',
    account: person.account || '',
    callClaim: sanitizeCallClaim(person.callClaim),
    inCall: person.inCall !== false,
    muted: person.inCall !== false && !!person.muted,
    sharing: person.inCall !== false && !!person.sharing,
    hostOnline: !!person.hostOnline
  }, extra || {});
}
// Lista de quem está na call comigo agora (resposta da sonda e também
// o estado local quando eu estou dentro). Só nomes/perfil/estado —
// nada de chat, mídia ou histórico.
function buildRosterPayload() {
  if (!state.joined || state.leaving) return null;
  const profile = loadProfile();
  const now = Date.now();
  const people = [rosterPersonPayload({
    id: state.myId, personId: profile.personId,
    displayName: profile.displayName || state.myName,
    handle: profile.handle, status: profile.status,
    presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
    accent: profile.accent,
    avatar: validImageDataUrl(profile.avatarSync, 200000)
      ? profile.avatarSync
      : (validImageDataUrl(profile.avatar, 200000) ? profile.avatar : ''),
    banner: validImageDataUrl(profile.bannerSync, 400000)
      ? profile.bannerSync
      : (validImageDataUrl(profile.banner, 400000) ? profile.banner : ''),
    muted: state.muted, sharing: state.sharing, inCall: !!state.joined,
    account: ownAccountKey(),
    callClaim: state.joined ? ownCallClaimPayload() : null,
    hostOnline: !!state.hostOnlineActive
  }, {
    isHost: !!(state.isHost || state.discoveryPeer || state.entryPeers.size),
    profileHash: profileHash(), appVersion: ownAppVersion(),
    lastSeenAgeMs: 0
  })].concat(Array.from(state.participants.values())
    .filter((p) => p.id !== state.myId
      && now - Math.max(p.lastSeenAt || 0, p.lastMediaAt || 0)
        <= PARTICIPANT_STALE_MS)
    .map((p) => rosterPersonPayload(participantPerson(p), {
      isHost: !!p.isHost, profileHash: p.profileHash || '',
      appVersion: p.appVersion || '',
      lastSeenAgeMs: Math.max(0, now - (p.lastSeenAt || now))
    })));
  const group = state.entryMode === 'group' ? currentCallGroup() : null;
  const identity = group ? groupIdentityPayload(group) : null;
  const dedupedPeople = dedupeDisplayPeople(people);
  return {
    type: 'roster', appVersion: ownAppVersion(),
    count: dedupedPeople.filter((person) => person.inCall !== false).length,
    participants: dedupedPeople, checkedAt: now,
    groupIdentityHash: identity ? identity.hash : '',
    groupIdentityUpdatedAt: identity ? identity.updatedAt : 0,
    voiceChannels: identity ? identity.voiceChannels : defaultVoiceChannels(),
    channelsUpdatedAt: identity ? identity.channelsUpdatedAt : 0,
    channelsAuthority: identity ? identity.authority : false,
    voiceChannelId: state.voiceChannelId,
    voiceChannelName: state.voiceChannelName
  };
}
function isRosterProbeConn(conn) {
  return !!(conn && conn.metadata
    && conn.metadata.calltela === 'roster-probe');
}
// Quem segura a entrada responde a sonda sem adicionar participante,
// sem som, sem chat e sem mídia. Limite simples antiabuso: a sonda é
// periódica por grupo, então rajada é ignorada com erro tipado.
function handleRosterProbe(conn, msg) {
  const sendAndClose = (payload) => {
    const trySend = () => {
      if (conn.open) {
        try { conn.send(payload); } catch (e) {}
        setTimeout(() => { try { conn.close(); } catch (e) {} }, 300);
        return true;
      }
      return false;
    };
    if (!trySend()) conn.on('open', trySend);
  };
  const now = Date.now();
  state.presenceProbeHits = state.presenceProbeHits
    .filter((ts) => now - ts < 60000);
  if (state.presenceProbeHits.length >= 30) {
    sendAndClose({ type: 'roster-probe-error', reason: 'rate-limit' });
    return;
  }
  state.presenceProbeHits.push(now);
  if (!state.joined || state.leaving) {
    sendAndClose({ type: 'roster-probe-error', reason: 'not-in-call' });
    return;
  }
  const roster = buildRosterPayload();
  if (!roster) {
    sendAndClose({ type: 'roster-probe-error', reason: 'not-in-call' });
    return;
  }
  roster.probeId = msg && msg.probeId ? String(msg.probeId).slice(0, 40) : '';
  state.presenceServedCount += 1;
  state.presenceServedAt = now;
  sendAndClose(roster);
  // Sonda = alguém fora olhando o grupo: pode clicar para entrar já.
  // Varre os slots de espera agora, sem esperar o ciclo periódico.
  triggerJoinSlotScan('sonda de presença');
}
function setupRosterProbeConn(conn) {
  let answered = false;
  conn.on('data', (msg) => {
    if (answered || !msg || msg.type !== 'roster-probe') return;
    answered = true;
    handleRosterProbe(conn, msg);
  });
  conn.on('error', () => {});
}
const PRESENCE_ROSTER_TTL_MS = 75000;
// Eu mesmo nunca sou "outra pessoa na call": a lista da sonda/roster
// guardada enquanto eu estava dentro incluía meu nome e, ao sair (ou
// ao reconectar), minha foto continuava no canal de voz como fantasma.
function isSelfPerson(person) {
  if (!person) return false;
  const own = loadProfile();
  const personAccount = person.account
    || (person.callClaim && person.callClaim.account) || '';
  if (personAccount && ownAccountKey()
      && String(personAccount).toLowerCase() === ownAccountKey()) return true;
  if (person.id && state.myId && person.id === state.myId) return true;
  if (person.personId && own.personId
      && person.personId === own.personId) return true;
  return sameKnownMember(person, {
    personId: own.personId, handle: own.handle,
    displayName: own.displayName || state.myName,
    name: own.displayName || state.myName
  });
}
function scrubSelfFromPresence() {
  for (const probe of state.presenceProbes.values()) {
    if (probe && Array.isArray(probe.roster)) {
      probe.roster = probe.roster.filter((person) => !isSelfPerson(person));
      if (probe.status === 'ok' && !probe.roster.length) {
        probe.status = 'empty';
      }
    }
  }
}
function presenceRosterForGroup(code, channelId) {
  const probe = code
    ? state.presenceProbes.get(presenceProbeKey(code, channelId)) : null;
  if (!probe || !Array.isArray(probe.roster)) return [];
  // Lista velha nao vira fantasma: sem sonda nova ha mais de 75s,
  // nao afirmo quem esta dentro (a tela mostra que nao deu p/ verificar).
  if (!state.joined && probe.lastSuccessAt
      && Date.now() - probe.lastSuccessAt > PRESENCE_ROSTER_TTL_MS) return [];
  // Defesa na leitura (lista antiga guardada): sem eu mesmo, sem repetir.
  const seen = new Set();
  return probe.roster.filter((person) => {
    if (isSelfPerson(person)) return false;
    const key = memberKeyOf(person);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((person) => {
    // Sonda corta foto grande: completa com a foto conhecida.
    if (person.avatar && person.banner) return person;
    const known = knownProfileFor(person);
    if (!known) return person;
    return Object.assign({}, person, {
      avatar: person.avatar || known.avatar || '',
      banner: person.banner || known.banner || '',
      status: person.status || known.status || '',
      accent: person.accent || known.accent || ''
    });
  });
}
function applyPresenceRoster(group, payload, channelId) {
  const probe = presenceProbeState(presenceProbeKey(group.code, channelId));
  // Lista de canais de quem criou chega também pela sonda, fora da call.
  const channelsAt = Math.min(
    Math.max(0, Number(payload && payload.channelsUpdatedAt) || 0),
    Date.now() + 5 * 60 * 1000);
  if (payload && payload.channelsAuthority === true
      && channelsAt > (group.channelsUpdatedAt || 0)) {
    const groups = loadGroups();
    const saved = groups.find((g) => g.code === group.code);
    if (saved && channelsAt > (saved.channelsUpdatedAt || 0)) {
      saved.voiceChannels = sanitizeVoiceChannels(payload.voiceChannels);
      saved.channelsUpdatedAt = channelsAt;
      saveGroups(groups);
      renderGroups();
    }
  }
  const seen = new Set();
  const roster = [];
  const ownPersonId = (loadProfile() || {}).personId || '';
  for (const raw of ((payload && payload.participants) || []).slice(0, 64)) {
    const person = sanitizeRosterPerson(raw);
    if (!person) continue;
    // Eu nao sou fantasma de mim mesmo: a lista guardada NUNCA me
    // inclui (nem aplicada enquanto eu estava dentro), senão ao sair
    // minha foto continua no canal de voz como se eu estivesse lá.
    if (isSelfPerson(person)) continue;
    if (ownPersonId && person.personId === ownPersonId) continue;
    if (typeof raw.lastSeenAgeMs === 'number'
        && raw.lastSeenAgeMs > PARTICIPANT_STALE_MS) continue;
    const key = person.personId || person.id || memberKeyOf(person);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (person.appVersion !== ownAppVersion()) {
      checkRemoteVersion(person.id || key, person.appVersion, person.name,
        { protocol: person.protocol, platform: person.platform });
    }
    person.voiceChannelId = String(
      (payload && payload.voiceChannelId) || channelId || 'geral').slice(0, 40);
    person.voiceChannelName = String(
      (payload && payload.voiceChannelName) || '').slice(0, 40);
    roster.push(person);
    // Membro conhecido/lastSeen fica atual mesmo sem eu entrar.
    rememberKnownMember(person, group.code);
  }
  probe.roster = roster;
  probe.status = roster.length ? 'ok' : 'empty';
  probe.checkedAt = Date.now();
  probe.lastSuccessAt = probe.checkedAt;
  probe.error = '';
  probe.unavailableStreak = 0;
  probe.identityHash = String((payload && payload.groupIdentityHash) || '')
    .slice(0, 24);
  probe.identityUpdatedAt = Math.min(Math.max(0,
    Number(payload && payload.groupIdentityUpdatedAt) || 0),
    Date.now() + 5 * 60 * 1000);
  // Gente na call do grupo selecionado: pré-aquece a sinalização
  // para o clique em Entrar ser quase instantâneo.
  if (roster.some((person) => person.inCall !== false) && !state.joined) {
    maybePrewarmEntry(group, channelId || 'geral');
  }
  return probe;
}
function presenceNextDueMs(code) {
  const selected = selectedGroup();
  return Date.now() + (selected && selected.code === code
    ? PRESENCE_SELECTED_MS : PRESENCE_RAIL_MS);
}
function renderPresenceUi() {
  renderGroups();
  renderParticipants();
}
// Pré-aquecimento da entrada (1.4.1): a sonda confirmou gente na
// call do grupo selecionado, então já deixo a sinalização aberta
// (peer registrado no broker + credenciais ICE prontas). Clicar em
// Entrar reutiliza esse peer e pula a espera de registro. Não entra
// na call, não abre microfone, não vira participante nem toca som;
// expira sozinho e é descartado ao trocar de grupo/entrar em outro.
function destroyEntryPrewarm(reason) {
  const prewarm = state.entryPrewarm;
  state.entryPrewarm = null;
  if (!prewarm) return;
  if (prewarm.timer) clearTimeout(prewarm.timer);
  if (prewarm.peer && prewarm.peer !== state.peer) {
    try { destroyPeer(prewarm.peer); } catch (e) {}
  }
}
async function maybePrewarmEntry(group, channelId) {
  if (!group || !group.code || state.joined || state.leaving) return null;
  if (serverModeBlocksP2p()) return null; // servidor: sem pré-aquecer P2P
  if (state.enteringGroupCode) return null;
  if (state.prewarmInFlight) return state.prewarmInFlight;
  const run = maybePrewarmEntryInner(group, channelId);
  state.prewarmInFlight = run;
  try { return await run; } finally {
    if (state.prewarmInFlight === run) state.prewarmInFlight = null;
  }
}
async function maybePrewarmEntryInner(group, channelId) {
  const selected = selectedGroup();
  if (!selected || selected.code !== group.code) return null;
  const channel = channelId || 'geral';
  const key = entryPathKey(group.code, channel);
  const existing = state.entryPrewarm;
  if (existing && existing.key === key && existing.peer
      && !existing.peer.destroyed && !existing.peer.disconnected) {
    return existing;
  }
  destroyEntryPrewarm('troca de grupo/canal');
  const myId = 'calltela-u-' + randomSuffix(12);
  let peer = null;
  try {
    peer = await createPeer(myId);
    const prewarm = {
      key, groupCode: group.code, channelId: channel,
      peer, myId, at: Date.now(), timer: null
    };
    state.entryPrewarm = prewarm;
    setupPeerEvents(peer);
    await waitPeerOpen(peer, 8000);
    if (prewarm.taken) return prewarm; // entrada já adotou este peer
    if (state.entryPrewarm !== prewarm || state.joined
        || state.enteringGroupCode || serverModeBlocksP2p()) {
      // Substituído/expirado: destrói ESTE peer (antes ele vazava
      // quando outro pré-aquecimento tomava o lugar dele).
      if (state.entryPrewarm === prewarm) destroyEntryPrewarm('expirou');
      else destroyPeer(peer);
      return null;
    }
    prewarm.at = Date.now();
    prewarm.timer = setTimeout(() => {
      if (state.entryPrewarm === prewarm) destroyEntryPrewarm('expirou');
    }, 90000);
    return prewarm;
  } catch (err) {
    if (peer) { try { destroyPeer(peer); } catch (e) {} }
    if (state.entryPrewarm && state.entryPrewarm.peer === peer) {
      state.entryPrewarm = null;
    }
    return null;
  }
}
function takeEntryPrewarm(group, channelId) {
  const prewarm = state.entryPrewarm;
  if (!prewarm) return null;
  const key = entryPathKey(group && group.code, channelId || 'geral');
  if (prewarm.key !== key || !prewarm.peer || prewarm.peer.destroyed
      || prewarm.peer.disconnected) {
    destroyEntryPrewarm('não serve para esta entrada');
    return null;
  }
  state.entryPrewarm = null;
  prewarm.taken = true;
  if (prewarm.timer) clearTimeout(prewarm.timer);
  return prewarm;
}

// Sonda um grupo sem entrar: peer temporário descartável, só dados.
function probeGroupPresence(group, opts) {
  if (!group || !group.code) return Promise.resolve(null);
  if (serverModeBlocksP2p()) {
    // Modo servidor configurado: NENHUMA sonda P2P (nem fora nem
    // dentro da call) — ela mostraria a sala errada e criava peers
    // à toa. Quem está na call só aparece dentro dela.
    const probe0 = presenceProbeState(presenceProbeKey(group.code, 'geral'));
    probe0.nextDueAt = Date.now() + 60000;
    scrubSelfFromPresence();
    return Promise.resolve(probe0);
  }
  const channelId = (opts && opts.channelId) || 'geral';
  const callCode = effectiveCallCode(group.code, channelId);
  const probe = presenceProbeState(presenceProbeKey(group.code, channelId));
  if (state.joined && state.entryMode === 'group'
      && state.roomCode === group.code
      && state.voiceChannelId === channelId) {
    // Já estou dentro deste canal: a lista local é a verdade, sem sonda.
    const roster = buildRosterPayload();
    if (roster) applyPresenceRoster(group, roster, channelId);
    probe.nextDueAt = presenceNextDueMs(group.code);
    return Promise.resolve(probe);
  }
  if (state.enteringGroupCode === group.code) {
    // Estou entrando neste grupo agora: a sonda não compete com a entrada.
    return Promise.resolve(probe);
  }
  if (probe.inFlight) return probe.inFlight;
  if (!(opts && opts.force) && Date.now() < probe.nextDueAt) {
    return Promise.resolve(probe);
  }
  if (opts && opts.resetStreak) probe.unavailableStreak = 0;
  probe.status = probe.lastSuccessAt && probe.roster.length
    ? probe.status : 'checking';
  probe.error = '';
  renderPresenceUi();

  const run = new Promise((resolve) => {
    let peer = null;
    let conn = null;
    let slotWaiter = null;
    let settled = false;
    const finish = (apply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeConn(conn); conn = null;
      try { if (peer) destroyPeer(peer); } catch (e) {}
      try { if (slotWaiter && slotWaiter.peer) destroyPeer(slotWaiter.peer); } catch (e) {}
      probe.inFlight = null;
      // Grupo excluído ou eu entrei na call enquanto sondava: o
      // resultado da sonda não manda mais na tela.
      const stillExists = loadGroups().some((g) => g.code === group.code);
      if (!stillExists) {
        state.presenceProbes.delete(presenceProbeKey(group.code, channelId));
        resolve(null);
        return;
      }
      if (state.joined && state.roomCode === group.code
          && state.voiceChannelId === channelId) {
        const roster = buildRosterPayload();
        if (roster) applyPresenceRoster(group, roster, channelId);
      } else if (apply) {
        apply();
      }
      probe.nextDueAt = presenceNextDueMs(group.code);
      renderPresenceUi();
      resolve(probe);
    };
    const fail = (type) => finish(() => {
      probe.checkedAt = Date.now();
      if (type === 'peer-unavailable') {
        // Ninguém segura a entrada. Na primeira vez pode ser só a
        // entrada reabrindo (quem abriu saiu e quem ficou está
        // reivindicando): confirma de novo antes de dizer vazio.
        probe.unavailableStreak += 1;
        if (probe.unavailableStreak >= 2) {
          probe.roster = [];
          probe.status = 'empty';
          probe.lastSuccessAt = probe.checkedAt;
          probe.error = '';
        } else {
          probe.status = 'checking';
          probe.error = 'peer-unavailable';
          setTimeout(() => {
            if (!state.joined || state.roomCode !== group.code) {
              probeGroupPresence(group, { force: true, channelId });
            }
          }, 3500);
        }
        return;
      }
      // Rede bloqueada/timeout/versão antiga sem sonda: desconhecido,
      // mantendo a última lista conhecida com o horário dela.
      probe.status = 'error';
      probe.error = type || 'erro';
    });
    let timer = setTimeout(() => fail('timeout'),
      PRESENCE_PROBE_TIMEOUT_MS);
    (async () => {
      try {
        peer = await createPeer('calltela-probe-' + randomSuffix(14));
        if (settled) { try { destroyPeer(peer); } catch (e) {} return; }
        // peer-unavailable chega no peer e vale para a tentativa atual.
        let attemptFail = null;
        peer.on('error', (err) => {
          const type = (err && err.type) || 'erro';
          if (attemptFail) attemptFail(type);
          else fail(type);
        });
        await waitPeerOpen(peer, 8000);
        if (settled) return;
        // Tenta a entrada principal e as alternativas: a lista vem de
        // qualquer pessoa que esteja segurando uma entrada do grupo.
        let sawBlocked = false;
        let lastProbeError = '';
        for (const targetId of groupEntryTargetIds(callCode)) {
          if (settled) return;
          const outcome = await new Promise((resolveAttempt) => {
            let done = false;
            const finishAttempt = (result) => {
              if (done) return;
              done = true;
              clearTimeout(attemptTimer);
              attemptFail = null;
              resolveAttempt(result);
            };
            const attemptTimer = setTimeout(
              () => finishAttempt({ kind: 'timeout' }), 3500);
            attemptFail = (type) => finishAttempt({ kind: type });
            conn = peer.connect(targetId, {
              reliable: true,
              metadata: { calltela: 'roster-probe', appVersion: ownAppVersion() }
            });
            conn.on('open', () => {
              try {
                conn.send({
                  type: 'roster-probe',
                  probeId: 'probe-' + (++state.presenceProbeSeq),
                  appVersion: ownAppVersion()
                });
              } catch (e) { finishAttempt({ kind: 'send-failed' }); }
            });
            conn.on('data', (msg) => {
              if (!msg || typeof msg !== 'object') return;
              if (msg.type === 'roster') {
                finishAttempt({ kind: 'roster', msg });
              } else if (msg.type === 'roster-probe-error') {
                finishAttempt({ kind: msg.reason || 'probe-error' });
              }
            });
            conn.on('error', () => {
              // peer-unavailable chega no peer; sem resposta, o
              // timeout da tentativa decide e tenta a próxima entrada.
            });
          });
          if (outcome.kind === 'roster') {
            finish(() => applyPresenceRoster(group, outcome.msg, channelId));
            return;
          }
          try { if (conn) conn.close(); } catch (e) {}
          conn = null;
          if (outcome.kind === 'peer-unavailable') continue;
          sawBlocked = true;
          lastProbeError = outcome.kind;
        }
        // Sonda reversa (1.1.1): a lista não veio iniciando por mim
        // (rede bloqueada nesse sentido), mas quem está dentro pode
        // iniciar a conexão comigo num slot de espera e mandar a
        // lista. Só no grupo selecionado e sem competir com entrada
        // em andamento; se não vier, estado honesto de desconhecido.
        const selected = selectedGroup();
        if (sawBlocked && selected && selected.code === group.code
            && state.enteringGroupCode !== group.code && !state.joined) {
          probe.reverse = 'aguardando';
          clearTimeout(timer);
          timer = setTimeout(() => fail('reverse-timeout'), 24000);
          const probeMainId = peer ? peer.id : 'calltela-probe';
          try { if (peer) destroyPeer(peer); } catch (e) {}
          peer = null;
          try {
            slotWaiter = await claimJoinSlotWaiter(
              { code: callCode, name: group.name }, 'probe', probeMainId,
              (rosterMsg) => {
                probe.reverse = 'ok';
                finish(() => applyPresenceRoster(group, rosterMsg, channelId));
              });
          } catch (err) {
            slotWaiter = null;
          }
          if (settled) {
            // Sonda já encerrou (timeout/cancelamento) enquanto o slot
            // era reivindicado: destrói o waiter e o timer dele —
            // antes esse peer vazava vivo para sempre.
            if (slotWaiter) {
              if (slotWaiter.renewTimer) clearInterval(slotWaiter.renewTimer);
              destroyPeer(slotWaiter.peer);
              slotWaiter = null;
            }
            return;
          }
          if (slotWaiter) {
            // Espera a oferta de quem está dentro (varredura ~9s).
            await new Promise((resolve) => setTimeout(resolve, 20000));
            if (settled) return;
            probe.reverse = 'timeout';
          } else {
            probe.reverse = 'slots-ocupados';
          }
        }
        fail(sawBlocked ? (lastProbeError || 'timeout') : 'peer-unavailable');
      } catch (err) {
        fail((err && err.type) || 'signaling');
      }
    })();
  });
  probe.inFlight = run;
  return run;
}
function schedulePresenceProbe(group, delayMs, opts) {
  if (!group || !group.code) return;
  if (serverModeBlocksP2p()) { scrubSelfFromPresence(); return; }
  const selected = selectedGroup();
  const channels = selected && selected.code === group.code
    ? groupVoiceChannels(group) : defaultVoiceChannels();
  channels.forEach((channel, idx) => {
    const probe = presenceProbeState(
      presenceProbeKey(group.code, channel.id));
    if (opts && opts.resetStreak) probe.unavailableStreak = 0;
    const delay = Math.max(0, delayMs || 0) + idx * 1500;
    probe.nextDueAt = Math.min(probe.nextDueAt || Infinity,
      Date.now() + delay);
    setTimeout(() => {
      const fresh = loadGroups().find((g) => g.code === group.code);
      if (fresh) probeGroupPresence(fresh, { force: true, channelId: channel.id });
    }, delay);
  });
}
// Reverifica o grupo selecionado (~18s) e os do trilho (~45s), um por
// vez para não virar rajada de conexões.
let presenceSchedulerStarted = false;
function startPresenceScheduler() {
  if (presenceSchedulerStarted) return;
  presenceSchedulerStarted = true;
  setInterval(() => {
    if (serverModeBlocksP2p()) return; // servidor: sem sonda P2P
    // Sala Geral única: sonda só a sala, sem trilho de grupos.
    const selected = selectedGroup();
    const ordered = selected ? [selected] : [];
    let started = false;
    for (const group of ordered) {
      if (started) break;
      const channels = selected && selected.code === group.code
        ? groupVoiceChannels(group) : defaultVoiceChannels();
      for (const channel of channels) {
        if (state.joined && state.entryMode === 'group'
            && state.roomCode === group.code
            && state.voiceChannelId === channel.id) continue;
        const probe = presenceProbeState(
          presenceProbeKey(group.code, channel.id));
        if (!probe.inFlight && Date.now() >= probe.nextDueAt) {
          probeGroupPresence(group, { force: true, channelId: channel.id });
          started = true;
          break;
        }
      }
    }
  }, 4000);
}
function presencePeopleForGroup(group) {
  const people = [];
  for (const channel of groupVoiceChannels(group)) {
    for (const person of presenceRosterForGroup(group.code, channel.id)) {
      if (people.some((p) => sameKnownMember(p, person))) continue;
      people.push(Object.assign({}, person, {
        voiceChannelId: person.voiceChannelId || channel.id,
        voiceChannelName: person.voiceChannelName || channel.name
      }));
    }
  }
  return people;
}
function presenceAggregateForGroup(group) {
  const probes = groupVoiceChannels(group).map((channel) =>
    presenceProbeState(presenceProbeKey(group.code, channel.id)));
  const people = presencePeopleForGroup(group);
  const inCallCount = people.filter((person) => isInCallPerson(person)).length;
  return {
    people, count: inCallCount,
    status: inCallCount ? 'ok'
      : (probes.some((p) => p.status === 'error') ? 'error'
        : (people.length || probes.every((p) => p.status === 'empty')
          ? 'empty' : 'checking')),
    lastSuccessAt: Math.max(0, ...probes.map((p) => p.lastSuccessAt || 0)),
    checkedAt: Math.max(0, ...probes.map((p) => p.checkedAt || 0))
  };
}
function presenceNoteForGroup(group) {
  if (group && !state.joined && liveKitConfig().configured) {
    // 1.7.13 (pedido do Carllos): sem texto explicativo aqui.
    return { text: '', refresh: false };
  }
  if (!group) {
    return { text: 'Verificando quem está na call da Sala Geral…', refresh: true };
  }
  const probe = presenceAggregateForGroup(group);
  const count = probe.count;
  if (probe.status === 'ok' && count) {
    return {
      text: (count === 1 ? '1 pessoa na call agora' : count + ' pessoas na call agora')
        + ' · ' + presenceFreshnessLabel(probe.lastSuccessAt)
        + '. Clique em Entrar na call.',
      refresh: true
    };
  }
  if (probe.status === 'empty') {
    return {
      text: 'Ninguém na call agora. Clique em Entrar na call para abrir a Sala Geral.'
        + (probe.lastSuccessAt
          ? ' (' + presenceFreshnessLabel(probe.lastSuccessAt) + ')' : ''),
      refresh: true
    };
  }
  if (probe.status === 'error') {
    return {
      text: 'Não deu para verificar quem está na call agora'
        + (probe.lastSuccessAt
          ? ' — última verificação às ' + formatClockTime(probe.lastSuccessAt)
            + ': ' + (count === 1 ? '1 pessoa' : count + ' pessoas') + '.'
          : '. A conexão com quem está dentro pode estar bloqueada, ou '
            + 'a pessoa está numa versão antiga do Call do Rato.')
        + ' Clique em Entrar na call mesmo assim.',
      refresh: true
    };
  }
  return { text: 'Verificando quem está na call…', refresh: true };
}

function peopleInVoiceChannel(group, channel) {
  const people = [];
  const pushUnique = (person) => {
    if (!person) return;
    if (people.some((p) => sameKnownMember(p, person))) return;
    people.push(person);
  };
  if (state.joined && state.entryMode === 'group' && group
      && state.roomCode === group.code
      && state.voiceChannelId === channel.id) {
    // Dentro da call (entrada confirmada): eu apareço uma vez só.
    pushUnique(ownPerson());
    for (const p of state.participants.values()) {
      if (p.id !== state.myId && p.inCall !== false && !p.superseded) {
        pushUnique(participantPerson(p));
      }
    }
    return people;
  }
  if (state.joined && state.entryMode !== 'group' && channel.id === 'geral') {
    pushUnique(ownPerson());
    for (const p of state.participants.values()) {
      if (p.id !== state.myId && p.inCall !== false && !p.superseded) {
        pushUnique(participantPerson(p));
      }
    }
    return people;
  }
  // Fora da call / reconectando / entrada pendente: eu NÃO apareço no
  // canal de voz; só volto depois que a entrada é confirmada.
  if (state.lkLobby && group && state.roomCode === group.code) {
    const present = [];
    for (const p of state.participants.values()) {
      if (p.id !== state.myId && p.inCall !== false && !p.superseded) {
        present.push(Object.assign(participantPerson(p),
          { presence: 'call' }));
      }
    }
    // Outro aparelho da minha conta na call: uma entrada so, com
    // "(voce)", mesmo eu estando so na sala neste aparelho.
    if (present.some((person) => isSelfPerson(person))) {
      present.unshift(Object.assign(ownPerson(),
        { presence: 'room', inCall: false }));
    }
    return dedupeDisplayPeople(present)
      .filter((person) => isInCallPerson(person));
  }
  if (group) {
    for (const person of presenceRosterForGroup(group.code, channel.id)) {
      if (isSelfPerson(person) || !isInCallPerson(person)) continue;
      pushUnique(person);
    }
  }
  return people;
}
function joinVoiceChannel(group, channel) {
  // Sala Geral única: o único canal de voz é o Geral.
  const sala = group && group.code ? group : ensureSalaGeral();
  if (state.joined && state.entryMode === 'group'
      && state.roomCode === sala.code) {
    addLogMessage('Você já está na call da Sala Geral.', false);
    return;
  }
  if (state.joined) {
    addLogMessage('Saia da call atual para entrar na Sala Geral.', false);
    return;
  }
  enterGroup(sala, 'geral');
}
function renderVoiceChannels() {
  const box = $('voice-channel-list');
  if (!box) return;
  box.textContent = '';
  const group = state.joined && state.entryMode === 'group'
    ? (currentCallGroup() || selectedGroup()) : selectedGroup();
  const channels = group ? groupVoiceChannels(group) : defaultVoiceChannels();
  const createBtn = $('create-voice-channel-btn');
  if (createBtn) createBtn.hidden = true; // sala única: sem criar canal
  for (const channel of channels) {
    const wrap = document.createElement('div');
    wrap.className = 'voice-channel-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'channel-row voice-channel-row'
      + (state.joined && state.entryMode === 'group' && group
        && state.roomCode === group.code
        && state.voiceChannelId === channel.id ? ' active' : '');
    btn.dataset.channelId = channel.id;
    const hash = document.createElement('span');
    hash.className = 'channel-hash';
    hash.innerHTML = iconSvg('volume');
    const label = document.createElement('span');
    label.textContent = channel.name;
    const action = document.createElement('span');
    action.className = 'channel-action';
    action.textContent = state.joined && state.entryMode === 'group'
      && group && state.roomCode === group.code
      ? (state.voiceChannelId === channel.id ? 'Na call' : 'Entrar na call')
      : 'Entrar na call';
    btn.append(hash, label, action);
    btn.addEventListener('click', () => joinVoiceChannel(group, channel));
    wrap.appendChild(btn);
    box.appendChild(wrap);
    const people = peopleInVoiceChannel(group, channel);
    if (people.length) {
      const ul = document.createElement('ul');
      ul.className = 'voice-channel-people';
      ul.dataset.channelId = channel.id;
      for (const person of people) {
        ul.appendChild(participantRow(person, 'participant'));
      }
      box.appendChild(ul);
    }
  }
}
function openVoiceChannelModal(channelId) {
  // Sala Geral única (1.5.0): não há criar/renomear/excluir canal.
  toast('A Sala Geral tem um canal de voz só: o Geral.');
}
function saveVoiceChannel() {
  // Sala Geral única (1.5.0): não há criar/renomear/excluir canal.
  toast('A Sala Geral tem um canal de voz só: o Geral.');
}
function deleteVoiceChannel() {
  // Sala Geral única (1.5.0): não há criar/renomear/excluir canal.
  toast('A Sala Geral tem um canal de voz só: o Geral.');
}
function renderParticipants() {
  const group = selectedGroup();
  renderVoiceChannels();
  const note = $('voice-empty-note');
  const refreshBtn = $('presence-refresh-btn');
  if (state.joined) {
    if (note) note.hidden = true;
    if (refreshBtn) refreshBtn.hidden = true;
  } else {
    const info = presenceNoteForGroup(group);
    if (note) {
      note.textContent = info.text;
      note.hidden = !info.text;
    }
    if (refreshBtn) refreshBtn.hidden = !info.refresh;
  }
  renderMemberList();
  renderOwnPanel();
  renderCallStageGrid();
}

function memberKeyOf(person) {
  if (!person) return '';
  if (person.personId) return 'pid:' + String(person.personId).toLowerCase();
  return String(person.handle || person.displayName || person.name || '')
    .trim().toLowerCase();
}
// Duas entradas são a mesma pessoa se o id estável bate, ou o handle
// bate, ou o nome bate com um dos lados sem handle/id (registro antigo
// vindo da sonda, antes do perfil chegar). É isso que duplicava o
// Gabriel: primeiro entrava só com nome, depois com handle+foto.
function sameKnownMember(a, b) {
  if (!a || !b) return false;
  const aAcc = a.account || (a.callClaim && a.callClaim.account) || '';
  const bAcc = b.account || (b.callClaim && b.callClaim.account) || '';
  if (aAcc && bAcc) {
    return String(aAcc).toLowerCase() === String(bAcc).toLowerCase();
  }
  if (a.personId && b.personId) return a.personId === b.personId;
  const aHandle = sanitizeHandle(a.handle);
  const bHandle = sanitizeHandle(b.handle);
  if (aHandle && bHandle) return aHandle === bHandle;
  const aName = String(a.displayName || a.name || '').trim().toLowerCase();
  const bName = String(b.displayName || b.name || '').trim().toLowerCase();
  if (!aName || aName !== bName) return false;
  // Nome igual: mesmo membro se algum lado não tem handle/id para
  // distinguir, ou se o handle de um é o próprio nome do outro.
  return !aHandle || !bHandle || aHandle === bName || bHandle === aName;
}
function mergeKnownMemberEntries(list) {
  const merged = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || !(raw.name || raw.displayName)) continue;
    const entry = Object.assign({}, raw);
    entry.name = String(entry.displayName || entry.name).slice(0, 30);
    entry.displayName = entry.name;
    entry.handle = sanitizeHandle(entry.handle);
    entry.personId = /^[a-z0-9]{8,32}$/.test(String(entry.personId || ''))
      ? String(entry.personId) : '';
    entry.account = String(entry.account || '').trim().toLowerCase().slice(0, 60);
    entry.status = String(entry.status || '').slice(0, 60);
    entry.accent = validAccent(entry.accent, entry.name);
    entry.avatar = validImageDataUrl(entry.avatar, 200000) ? entry.avatar : '';
    entry.banner = validImageDataUrl(entry.banner, 400000) ? entry.banner : '';
    entry.lastSeen = Math.min(Math.max(0, Number(entry.lastSeen) || 0),
      Date.now() + 5 * 60 * 1000);
    const index = merged.findIndex((m) => sameKnownMember(m, entry));
    if (index < 0) { merged.push(entry); continue; }
    const old = merged[index];
    const newer = (entry.lastSeen || 0) >= (old.lastSeen || 0) ? entry : old;
    const older = newer === entry ? old : entry;
    merged[index] = {
      name: newer.name, displayName: newer.displayName,
      handle: newer.handle || older.handle || '',
      personId: newer.personId || older.personId || '',
      account: newer.account || older.account || '',
      status: newer.status || older.status || '',
      presenceStatus: sanitizePresenceStatus(newer.presenceStatus || older.presenceStatus),
      accent: newer.accent || older.accent || '',
      avatar: newer.avatar || older.avatar || '',
      banner: newer.banner || older.banner || '',
      lastSeen: Math.max(old.lastSeen || 0, entry.lastSeen || 0)
    };
  }
  return merged;
}

function formatLastSeen(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return 'visto agora mesmo';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return 'visto há ' + minutes + ' min';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return 'visto há ' + hours + 'h';
  const days = Math.floor(hours / 24);
  if (days === 1) return 'visto ontem';
  if (days < 7) return 'visto há ' + days + ' dias';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return 'visto em ' + pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear();
}

// 1.7.25 topo enxuto: sala + quantos online (na call ou na sala).
function renderTopbarOnline(count) {
  const el = $('topbar-online');
  if (!el) return;
  const n = Number(count) || 0;
  el.hidden = n <= 0;
  el.textContent = n === 1 ? '1 online' : n + ' online';
}
// 1.7.25 palco central: grade com a foto de quem está na call quando
// ninguém transmite. Com live, a transmissão mantém a prioridade e a
// grade some. Só apresentação: nenhum caminho de mídia muda.
function renderCallStageGrid() {
  const grid = $('call-stage-grid');
  const area = $('stage-area');
  if (!grid || !area) return;
  const hasShares = state.shares.size > 0;
  const people = [];
  if (state.joined && !hasShares) {
    people.push(Object.assign(ownPerson(), { presence: 'call' }));
    for (const p of state.participants.values()) {
      if (p.id === state.myId || p.inCall === false || p.superseded) continue;
      people.push(Object.assign(participantPerson(p), { presence: 'call' }));
    }
  }
  // 1.7.30: mesma conta em dois aparelhos = um tile so no palco.
  const stagePeople = dedupeDisplayPeople(people);
  people.length = 0;
  people.push(...stagePeople);
  grid.textContent = '';
  grid.hidden = people.length === 0;
  if (people.length) {
    grid.dataset.count = String(Math.min(people.length, 12));
    for (const person of people) {
      const tile = document.createElement('div');
      tile.className = 'call-tile';
      tile.dataset.peerId = person.id || '';
      const wrap = document.createElement('span');
      wrap.className = 'avatar-wrap call-tile-avatar';
      wrap.appendChild(avatarEl(person));
      const dot = document.createElement('span');
      dot.className = 'presence-dot presence-'
        + sanitizePresenceStatus(person.presenceStatus) + ' in-call';
      wrap.appendChild(dot);
      const nm = document.createElement('div');
      nm.className = 'call-tile-name';
      nm.textContent = (person.displayName || person.name)
        + (person.self ? ' (você)' : '');
      const sub = document.createElement('div');
      sub.className = 'call-tile-status';
      sub.textContent = person.muted ? 'Microfone silenciado'
        : (person.status || 'Na call');
      tile.append(wrap, nm, sub);
      tile.title = 'Ver perfil de ' + (person.displayName || person.name);
      tile.addEventListener('click', () => showProfileCard(person, !!person.self));
      if (!person.self && person.id) {
        tile.addEventListener('contextmenu', (e) => {
          if (e && e.preventDefault) e.preventDefault();
          showUserVolumeMenu(person, e);
        });
      }
      grid.appendChild(tile);
    }
  }
  if (!hasShares) {
    area.hidden = people.length === 0;
    const stage = $('stage');
    if (stage) stage.hidden = true;
  }
}
function renderMemberList() {
  const list = $('member-list');
  const title = $('member-list-title');
  const note = $('member-list-note');
  if (!list) return;
  list.textContent = '';

  // Painel da direita = membros do grupo (sem eu). Sem contas/backend
  // não existe presença online no app: "Na call" é quem está nesta
  // call agora e "Fora da call" é quem já entrou no grupo neste PC.
  const inGroup = state.entryMode === 'group' && !!state.roomCode;
  const group = selectedGroup();
  const groupCode = inGroup ? state.roomCode : (group && group.code);
  const own = loadProfile();
  const ownKey = memberKeyOf({
    personId: own.personId, handle: own.handle,
    displayName: own.displayName || state.myName
  });

  // 1.7.30: mesma pessoa em dois aparelhos (mesma conta/personId)
  // aparece UMA vez so. A entrada unica mostra "(voce)" neste
  // aparelho e o status "na call" acompanha o aparelho ativo,
  // inclusive depois da transferencia (eu na sala, outro na call).
  const present = [];
  if (state.joined || state.lkLobby) {
    for (const p of state.participants.values()) {
      if (p.id === state.myId || p.superseded) continue;
      present.push(Object.assign(participantPerson(p), {
        presence: p.inCall === false ? 'room' : 'call',
        inCall: p.inCall !== false,
        voiceChannelName: state.voiceChannelName
      }));
    }
  } else if (groupCode) {
    for (const person of presencePeopleForGroup(group || { code: groupCode })) {
      present.push(person);
    }
  }
  const samePersonPresent = present.some(
    (person) => isSelfPerson(person));
  if (state.joined || samePersonPresent) {
    present.unshift(Object.assign(ownPerson(), {
      presence: state.joined ? 'call' : 'room',
      inCall: !!state.joined
    }));
  }
  const dedupedPresent = dedupeDisplayPeople(present)
    .filter((person) => person.self || !isSelfPerson(person)
      || state.joined || samePersonPresent);
  const inCall = dedupedPresent.filter((person) => isInCallPerson(person));
  const inRoom = dedupedPresent.filter(
    (person) => !isInCallPerson(person) && person.presence === 'room');
  const presentKeys = new Set(dedupedPresent.map(memberKeyOf));
  let away = [];
  if (groupCode) {
    away = (loadKnownMembers()[groupCode] || [])
      .filter((m) => {
        const key = memberKeyOf(m);
        return key && key !== ownKey && !presentKeys.has(key)
          && !isSelfPerson(m)
          && !dedupedPresent.some((person) => samePersonForDisplay(person, m));
      })
      .slice().sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .map((m) => Object.assign({}, m, {
        id: '', presence: 'away', inCall: false,
        lastSeenLabel: formatLastSeen(m.lastSeen)
      }));
    away = dedupeDisplayPeople(away);
  }
  const total = inCall.length + inRoom.length + away.length;
  renderTopbarOnline(inCall.length + inRoom.length);
  if (title) {
    title.textContent = (groupCode ? 'Membros da Sala Geral' : 'Na call')
      + (total ? ' — ' + total : '');
  }

  const addSection = (label, people) => {
    if (!people.length) return;
    const head = document.createElement('li');
    head.className = 'member-section';
    head.textContent = label + ' — ' + people.length;
    list.appendChild(head);
    for (const person of people) {
      list.appendChild(participantRow(person, 'member'));
    }
  };
  addSection('Na call', inCall);
  addSection('Na sala', inRoom);
  addSection('Offline', away);

  if (note) {
    note.hidden = false;
    if (!groupCode && !state.joined) {
      note.textContent = 'Membros da Sala Geral aparecem aqui.';
    } else if (total === 0) {
      note.textContent = groupCode
        ? 'Nenhum outro membro ainda. Copie o convite da Sala Geral e mande '
          + 'para quem você quer chamar — quando a pessoa entrar na call, '
          + 'ela aparece aqui e fica na lista.'
        : 'Ninguém mais na call ainda. Passe o código da sala para quem '
          + 'você quer chamar.';
    } else if (!state.joined && groupCode) {
      const probe = presenceAggregateForGroup(group || { code: groupCode });
      if (probe.status === 'error') {
        note.textContent = 'Não deu para verificar quem está na call agora — a lista '
          + 'acima é da última verificação'
          + (probe.lastSuccessAt
            ? ' (' + presenceFreshnessLabel(probe.lastSuccessAt) + ')' : '')
          + '.';
      } else {
        // 1.7.13 (pedido do Carllos): sem texto explicativo aqui.
        note.textContent = '';
        note.hidden = true;
      }
    } else {
      // 1.7.10 (pedido do Carllos): sem texto explicativo aqui.
      note.textContent = '';
      note.hidden = true;
    }
  }
}

function isErrorLogText(text) {
  return /falhou|erro|bloquead|não foi possível|não consegui|ainda não reabriu|versão .* do Call do Rato|não conectou/i
    .test(String(text || ''));
}
// Canal # logs: tudo que é sistema/conexão/entrada/voz/tela/versão
// vai para cá, com horário. O # geral fica só para conversa das
// pessoas. Badge no canal Logs só para erros, nunca rotina.
function addLogMessage(text, isError) {
  if (!text) return;
  const box = $('log-messages');
  if (!box) return;
  const div = document.createElement('div');
  div.className = 'chat-msg system log-msg' + (isError ? ' log-error' : '');
  const time = document.createElement('span');
  time.className = 'log-time';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  time.textContent = pad(now.getHours()) + ':' + pad(now.getMinutes())
    + ':' + pad(now.getSeconds());
  div.appendChild(time);
  div.appendChild(document.createTextNode(text));
  box.appendChild(div);
  while (box.children.length > 300) box.children[0].remove();
  box.scrollTop = box.scrollHeight;
  if (isError && state.activeTextChannel !== 'logs') {
    state.logErrorCount += 1;
    renderLogsBadge();
  }
}
function renderLogsBadge() {
  const badge = $('logs-error-badge');
  if (!badge) return;
  badge.hidden = state.logErrorCount <= 0;
  badge.textContent = state.logErrorCount > 9 ? '9+' : String(state.logErrorCount || '!');
}
function renderTextChannel() {
  const logsActive = state.activeTextChannel === 'logs';
  const geralBtn = $('text-channel-btn');
  const logsBtn = $('logs-channel-btn');
  if (geralBtn) geralBtn.classList.toggle('active', !logsActive);
  if (logsBtn) logsBtn.classList.toggle('active', logsActive);
  const title = $('chat-channel-title');
  if (title) title.textContent = logsActive ? '# logs' : '# geral';
  const chatBox = $('chat-messages');
  const logBox = $('log-messages');
  const inputRow = $('chat-input-row');
  const clearBtn = $('clear-logs-btn');
  if (chatBox) chatBox.hidden = logsActive;
  if (logBox) logBox.hidden = !logsActive;
  if (inputRow) inputRow.hidden = logsActive;
  if (clearBtn) clearBtn.hidden = !logsActive;
  if (logsActive) {
    // Logs visíveis dentro e fora da call.
    $('start-screen').hidden = true;
    $('call-screen').hidden = false;
    if (logBox) logBox.scrollTop = logBox.scrollHeight;
  } else if (state.joined) {
    $('start-screen').hidden = true;
    $('call-screen').hidden = false;
  } else {
    $('call-screen').hidden = true;
    $('start-screen').hidden = false;
  }
  renderLogsBadge();
}
function selectTextChannel(channel) {
  state.activeTextChannel = channel === 'logs' ? 'logs' : 'geral';
  if (state.activeTextChannel === 'logs') state.logErrorCount = 0;
  renderTextChannel();
  if (state.activeTextChannel === 'geral' && state.joined) {
    const input = $('chat-input');
    if (input) input.focus();
  }
}
/* ---------------- chat: texto, GIF por link, historico ----------------
   1.7.3: envio de arquivo/imagem REMOVIDO do chat (pedido do
   Carllos, para nao gastar a cota do servidor). Sem botao de anexo,
   sem arrastar, sem colar imagem; colar texto continua normal.
   Arquivo vindo de versao antiga e recusado com aviso no # logs e
   um file-cancel de volta para o remetente parar de enviar. */
const CHAT_HISTORY_KEY = 'calltela-chat-history-v1';
const CHAT_HISTORY_MAX = 200;
function chatScopeKey() {
  if (state.entryMode === 'group' && state.roomCode) return 'group:' + state.roomCode + ':geral';
  if (state.roomCode) return 'room:' + state.roomCode + ':geral';
  const group = typeof selectedGroup === 'function' ? selectedGroup() : null;
  return group ? 'group:' + group.code + ':geral' : '';
}
function loadChatHistoryAll() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHAT_HISTORY_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) { return {}; }
}
function chatHistoryEntries(scope) {
  const list = loadChatHistoryAll()[scope || chatScopeKey()];
  return Array.isArray(list) ? list.filter((e) => e && e.id) : [];
}
function persistChatEntry(entry) {
  const scope = entry.scope || chatScopeKey();
  if (!scope || !entry.id) return false;
  const all = loadChatHistoryAll();
  const list = Array.isArray(all[scope]) ? all[scope] : [];
  if (list.some((e) => e.id === entry.id)) return false;
  list.push(entry);
  list.sort((a, b) => (a.at || 0) - (b.at || 0));
  all[scope] = list.slice(-CHAT_HISTORY_MAX);
  try { localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(all)); } catch (e) { return false; }
  return true;
}
function sanitizeReplyTo(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  return {
    id: String(raw.id).slice(0, 80),
    author: String(raw.author || 'Convidado').slice(0, 40),
    text: String(raw.text || '').slice(0, 160)
  };
}
const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
function sanitizeReactions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const emoji of REACTION_EMOJIS) {
    if (Array.isArray(raw[emoji])) {
      out[emoji] = Array.from(new Set(raw[emoji].map((k) => String(k).slice(0, 80)))).slice(0, 30);
    }
  }
  return out;
}
function myReactionKey() {
  const profile = loadProfile();
  return profile.personId ? 'person:' + profile.personId
    : 'name:' + String(state.myName || '').trim().toLowerCase();
}
function updatePersistedChatEntry(entry) {
  const scope = entry.scope || chatScopeKey();
  if (!scope || !entry.id) return false;
  const all = loadChatHistoryAll();
  const list = Array.isArray(all[scope]) ? all[scope] : [];
  const idx = list.findIndex((e) => e && e.id === entry.id);
  if (idx >= 0) list[idx] = entry; else list.push(entry);
  all[scope] = list.slice(-CHAT_HISTORY_MAX);
  try { localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(all)); } catch (e) { return false; }
  return true;
}
function mentionsMe(text) {
  const profile = loadProfile();
  const hay = ' ' + String(text || '').toLowerCase() + ' ';
  const names = [profile.handle, profile.displayName, state.myName]
    .filter(Boolean).map((n) => String(n).trim().toLowerCase());
  return names.some((n) => n
    && new RegExp('@' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      + '(?![a-z0-9_])').test(hay));
}
function clearChatHistory() {
  const scope = chatScopeKey();
  const all = loadChatHistoryAll();
  if (scope) delete all[scope];
  else for (const key of Object.keys(all)) delete all[key];
  try { localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(all)); } catch (e) {}
  state.chatEntryIds.clear();
  state.chatEntries.clear();
  state.replyTo = null;
  const settings = loadSettings();
  if (scope) delete settings.pinnedMessages[scope];
  else settings.pinnedMessages = {};
  saveSettings(settings);
  state.lastChatRender = null;
  const box = $('chat-messages');
  if (box) box.textContent = '';
  renderPinnedBar();
  addLogMessage('Histórico de conversa apagado neste PC.', false);
}
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace('.', ',') + ' KB';
  return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB';
}
function gifUrlInText(text) {
  const urls = String(text || '').match(/https:\/\/[^\s<>"']+/gi) || [];
  for (const raw of urls) {
    const url = raw.replace(/[),.]+$/, '');
    if (/\.gif(\?[^\s]*)?$/i.test(url)) return url;
  }
  return '';
}
function shouldNotifyDesktop() {
  const settings = loadSettings();
  if (settings.desktopNotifications === false) return false;
  if (state.deafened || state.hostOnlineActive) return false;
  const hidden = typeof document !== 'undefined' && document.hidden === true;
  const focused = typeof document !== 'undefined'
    && typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  return hidden || !focused;
}
function notifyDesktop(title, body, kind) {
  const settings = loadSettings();
  if (kind === 'join' && settings.notifyJoin === false) return false;
  if (kind === 'mention' && settings.notifyMention === false) return false;
  if (!shouldNotifyDesktop()) return false;
  if (typeof Notification === 'undefined') return false;
  try {
    if (Notification.permission === 'granted') {
      new Notification(title, { body: String(body || '').slice(0, 180) });
      state.lastNotifyAt = Date.now();
      return true;
    }
    if (Notification.permission === 'default'
        && typeof Notification.requestPermission === 'function') {
      Notification.requestPermission().catch(() => {});
    }
  } catch (e) {}
  return false;
}
function sendToPeer(remoteId, msg) {
  if (state.transportMode === 'livekit') {
    return lkSendData(msg, [remoteId]);
  }
  const conn = state.dataConns.get(remoteId);
  if (!conn || !conn.open || remoteId === state.discoveryConnId) return false;
  try { conn.send(msg); return true; } catch (e) { return false; }
}
function newChatEntryId() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}
function openImageLightbox(src) {
  const box = $('image-lightbox');
  const img = $('image-lightbox-img');
  if (!box || !img || !src) return;
  img.src = src;
  box.hidden = false;
}
function renderChatEntry(entry) {
  const box = $('chat-messages');
  if (!box || !entry || state.chatEntryIds.has(entry.id)) return null;
  entry.replyTo = sanitizeReplyTo(entry.replyTo);
  entry.reactions = sanitizeReactions(entry.reactions);
  state.chatEntryIds.add(entry.id);
  state.chatEntries.set(entry.id, entry);
  // 1.7.25: separador de dia + agrupamento por pessoa (mesmo autor em
  // até 5 min, sem citação): foto/nome só na primeira, hora no hover.
  const at = entry.at || Date.now();
  const dayKey = new Date(at).toDateString();
  const prev = state.lastChatRender || null;
  if (!prev || prev.dayKey !== dayKey) {
    const sep = document.createElement('div');
    sep.className = 'chat-day-sep';
    const today = new Date().toDateString();
    const yesterday = new Date(Date.now() - 86400000).toDateString();
    sep.textContent = dayKey === today ? 'Hoje'
      : dayKey === yesterday ? 'Ontem'
      : new Date(at).toLocaleDateString('pt-BR',
        { day: '2-digit', month: 'long', year: 'numeric' });
    box.appendChild(sep);
  }
  const grouped = !!prev && prev.dayKey === dayKey
    && prev.author === (entry.author || 'Convidado')
    && at - prev.at >= 0 && at - prev.at < 5 * 60 * 1000
    && !entry.replyTo;
  state.lastChatRender = { author: entry.author || 'Convidado', at, dayKey };
  const div = document.createElement('div');
  div.className = 'chat-msg' + (grouped ? ' chat-grouped' : '');
  if (div.dataset) div.dataset.entryId = entry.id;
  /* 1.7.14: mensagem com avatar, autor e horario (so apresentacao). */
  const authorName = entry.author || 'Convidado';
  const av = document.createElement('span');
  av.className = 'chat-avatar';
  av.textContent = authorName.trim().charAt(0).toUpperCase() || '?';
  let hue = 0;
  for (let i = 0; i < authorName.length; i += 1) {
    hue = (hue * 31 + authorName.charCodeAt(i)) % 360;
  }
  av.style.background = 'hsl(' + hue + ' 55% 42%)';
  const body = document.createElement('div');
  body.className = 'chat-body';
  const head = document.createElement('div');
  head.className = 'chat-head';
  const a = document.createElement('span');
  a.className = 'chat-author';
  a.textContent = authorName;
  head.appendChild(a);
  if (entry.at) {
    const time = document.createElement('span');
    time.className = 'chat-time';
    try {
      time.textContent = new Date(entry.at).toLocaleTimeString('pt-BR',
        { hour: '2-digit', minute: '2-digit' });
    } catch (e) { time.textContent = ''; }
    head.appendChild(time);
  }
  body.appendChild(head);
  if (grouped && entry.at) {
    const hoverTime = document.createElement('span');
    hoverTime.className = 'chat-hover-time';
    try {
      hoverTime.textContent = new Date(entry.at).toLocaleTimeString('pt-BR',
        { hour: '2-digit', minute: '2-digit' });
    } catch (e) { hoverTime.textContent = ''; }
    body.appendChild(hoverTime);
  }
  if (entry.replyTo) {
    const quote = document.createElement('div');
    quote.className = 'chat-quote';
    quote.textContent = entry.replyTo.author + ': ' + entry.replyTo.text;
    quote.title = 'Respondendo a esta mensagem';
    body.appendChild(quote);
  }
  if (entry.text) {
    const textEl = document.createElement('div');
    textEl.className = 'chat-text';
    textEl.textContent = entry.text;
    body.appendChild(textEl);
  }
  div.append(av, body);
  const gif = gifUrlInText(entry.text);
  if (gif) {
    const img = document.createElement('img');
    img.className = 'chat-gif';
    img.src = gif;
    img.alt = 'GIF compartilhado';
    img.addEventListener('click', () => openImageLightbox(gif));
    body.appendChild(img);
  }
  if (entry.kind === 'file' && entry.file) {
    // Cartao antigo do historico: so mostra que existiu. Sem baixar,
    // sem pedir para quem enviou (transferencia removida na 1.7.3).
    const file = entry.file;
    const wrap = document.createElement('div');
    wrap.className = 'chat-attachment';
    const card = document.createElement('div');
    card.className = 'chat-file-card';
    const meta = document.createElement('div');
    meta.className = 'chat-file-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'chat-file-name';
    nameEl.textContent = file.name || 'arquivo';
    const sizeEl = document.createElement('div');
    sizeEl.className = 'chat-file-size';
    sizeEl.textContent = formatBytes(file.size);
    const statusEl = document.createElement('div');
    statusEl.className = 'chat-file-status';
    statusEl.textContent = 'Arquivo antigo — o envio de arquivos foi '
      + 'removido na 1.7.3 e ele não está mais disponível.';
    meta.appendChild(nameEl); meta.appendChild(sizeEl);
    meta.appendChild(statusEl);
    card.appendChild(meta);
    wrap.appendChild(card);
    body.appendChild(wrap);
  }
  if (mentionsMe(entry.text)) div.classList.add('chat-mention');
  // Acoes no hover: reagir, responder, fixar (1.7.15).
  const actions = document.createElement('div');
  actions.className = 'chat-actions';
  const reactBtn = document.createElement('button');
  reactBtn.type = 'button'; reactBtn.className = 'chat-action-btn';
  reactBtn.title = 'Reagir';
  reactBtn.innerHTML = iconSvg('smile', 'ic ic-sm');
  reactBtn.addEventListener('click', () => toggleReactionPicker(entry, div));
  const replyBtn = document.createElement('button');
  replyBtn.type = 'button'; replyBtn.className = 'chat-action-btn';
  replyBtn.title = 'Responder citando';
  replyBtn.innerHTML = iconSvg('reply', 'ic ic-sm');
  replyBtn.addEventListener('click', () => startReply(entry));
  const pinBtn = document.createElement('button');
  pinBtn.type = 'button'; pinBtn.className = 'chat-action-btn';
  pinBtn.title = isPinnedMessage(entry.id) ? 'Desafixar' : 'Fixar mensagem';
  pinBtn.innerHTML = iconSvg('pin', 'ic ic-sm');
  pinBtn.addEventListener('click', () => {
    setPinnedMessage(isPinnedMessage(entry.id) ? null : entry, true);
  });
  actions.append(reactBtn, replyBtn, pinBtn);
  div.appendChild(actions);
  const reactionsRow = document.createElement('div');
  reactionsRow.className = 'chat-reactions';
  body.appendChild(reactionsRow);
  renderReactions(entry, reactionsRow);
  box.appendChild(div);
  applyChatSearchToEntry(div, entry);
  box.scrollTop = box.scrollHeight;
  renderPinnedBar();
  return div;
}
function renderReactions(entry, row) {
  const target = row || document.querySelector(
    '.chat-msg[data-entry-id="' + CSS.escape(entry.id) + '"] .chat-reactions');
  if (!target) return;
  target.textContent = '';
  const mine = myReactionKey();
  for (const emoji of REACTION_EMOJIS) {
    const people = (entry.reactions && entry.reactions[emoji]) || [];
    if (!people.length) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'reaction-chip' + (people.includes(mine) ? ' mine' : '');
    chip.textContent = emoji + ' ' + people.length;
    chip.title = people.includes(mine)
      ? 'Você reagiu — clique para tirar' : 'Clique para reagir igual';
    chip.addEventListener('click', () => toggleReaction(entry, emoji));
    target.appendChild(chip);
  }
}
function toggleReactionPicker(entry, div) {
  const existing = div.querySelector('.reaction-picker');
  if (existing) { existing.remove(); return; }
  document.querySelectorAll('.reaction-picker').forEach((el) => el.remove());
  const picker = document.createElement('div');
  picker.className = 'reaction-picker';
  for (const emoji of REACTION_EMOJIS) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'reaction-picker-btn';
    btn.textContent = emoji;
    btn.addEventListener('click', () => {
      picker.remove(); toggleReaction(entry, emoji);
    });
    picker.appendChild(btn);
  }
  div.appendChild(picker);
}
function applyReaction(messageId, emoji, personKey, active) {
  const entry = state.chatEntries.get(messageId)
    || chatHistoryEntries().find((e) => e.id === messageId);
  if (!entry || !REACTION_EMOJIS.includes(emoji) || !personKey) return false;
  entry.reactions = sanitizeReactions(entry.reactions);
  const list = entry.reactions[emoji] || [];
  const has = list.includes(personKey);
  if (active && !has) list.push(personKey);
  if (!active && has) list.splice(list.indexOf(personKey), 1);
  entry.reactions[emoji] = list;
  state.chatEntries.set(entry.id, entry);
  updatePersistedChatEntry(entry);
  renderReactions(entry);
  return true;
}
function toggleReaction(entry, emoji) {
  const key = myReactionKey();
  const people = (entry.reactions && entry.reactions[emoji]) || [];
  const active = !people.includes(key);
  applyReaction(entry.id, emoji, key, active);
  broadcast({ type: 'chat-reaction', messageId: entry.id, emoji,
    personKey: key, name: state.myName, active });
}
function pinnedMessage() {
  const scope = chatScopeKey();
  const saved = scope && loadSettings().pinnedMessages[scope];
  return saved && saved.id ? saved : null;
}
function isPinnedMessage(id) {
  const pinned = pinnedMessage();
  return !!pinned && pinned.id === id;
}
function setPinnedMessage(entry, broadcastIt) {
  const scope = chatScopeKey();
  if (!scope) return;
  const settings = loadSettings();
  if (entry) {
    settings.pinnedMessages[scope] = {
      id: entry.id, author: entry.author || 'Convidado',
      text: String(entry.text || '').slice(0, 200), at: entry.at || Date.now()
    };
  } else {
    delete settings.pinnedMessages[scope];
  }
  saveSettings(settings);
  renderPinnedBar();
  if (broadcastIt) {
    broadcast({ type: 'chat-pin', scope,
      pinned: entry ? settings.pinnedMessages[scope] : null,
      name: state.myName });
  }
}
function renderPinnedBar() {
  const bar = $('pinned-bar');
  if (!bar) return;
  const pinned = pinnedMessage();
  bar.textContent = '';
  if (!pinned) { bar.hidden = true; return; }
  bar.hidden = false;
  const icon = document.createElement('span');
  icon.innerHTML = iconSvg('pin', 'ic ic-sm');
  const text = document.createElement('button');
  text.type = 'button'; text.className = 'pinned-text';
  text.textContent = 'Fixada · ' + pinned.author + ': ' + pinned.text;
  text.title = 'Ir para a mensagem fixada';
  text.addEventListener('click', () => {
    const el = document.querySelector(
      '.chat-msg[data-entry-id="' + CSS.escape(pinned.id) + '"]');
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.classList.add('chat-flash');
      setTimeout(() => el.classList.remove('chat-flash'), 1400);
    }
  });
  const close = document.createElement('button');
  close.type = 'button'; close.className = 'chat-action-btn';
  close.title = 'Desafixar';
  close.innerHTML = iconSvg('x', 'ic ic-sm');
  close.addEventListener('click', () => setPinnedMessage(null, true));
  bar.append(icon, text, close);
}
function startReply(entry) {
  state.replyTo = { id: entry.id, author: entry.author || 'Convidado',
    text: String(entry.text || '').slice(0, 160) };
  renderReplyBar();
  const input = $('chat-input');
  if (input && input.focus) input.focus();
}
function cancelReply() { state.replyTo = null; renderReplyBar(); }
function renderReplyBar() {
  const bar = $('reply-bar');
  if (!bar) return;
  bar.textContent = '';
  if (!state.replyTo) { bar.hidden = true; return; }
  bar.hidden = false;
  const text = document.createElement('span');
  text.className = 'reply-bar-text';
  text.textContent = 'Respondendo a ' + state.replyTo.author
    + ': ' + state.replyTo.text;
  const close = document.createElement('button');
  close.type = 'button'; close.className = 'chat-action-btn';
  close.title = 'Cancelar resposta';
  close.innerHTML = iconSvg('x', 'ic ic-sm');
  close.addEventListener('click', cancelReply);
  bar.append(text, close);
}
function applyChatSearchToEntry(div, entry) {
  const term = state.chatSearchTerm;
  if (!term) { div.hidden = false; return; }
  const hay = ((entry.author || '') + ' ' + (entry.text || '')).toLowerCase();
  div.hidden = !hay.includes(term);
}
function applyChatSearch(term) {
  state.chatSearchTerm = String(term || '').trim().toLowerCase();
  document.querySelectorAll('.chat-msg[data-entry-id]').forEach((div) => {
    const entry = state.chatEntries.get(div.dataset.entryId);
    if (entry) applyChatSearchToEntry(div, entry);
  });
}
function restoreChatHistory() {
  const scope = chatScopeKey();
  state.chatScopeKey = scope;
  const box = $('chat-messages');
  if (!box) return 0;
  box.textContent = '';
  state.chatEntryIds.clear();
  state.chatEntries.clear();
  state.lastChatRender = null;
  const entries = chatHistoryEntries(scope)
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  if (entries.length) {
    const note = document.createElement('div');
    note.className = 'chat-history-note';
    note.textContent = '— histórico salvo neste PC —';
    box.appendChild(note);
  }
  for (const entry of entries) renderChatEntry(entry);
  box.scrollTop = box.scrollHeight;
  renderPinnedBar();
  return entries.length;
}
function mergeChatHistoryEntries(entries) {
  let added = 0;
  for (const raw of (entries || []).slice(0, 100)) {
    if (!raw || !raw.id || raw.scope !== chatScopeKey()) continue;
    const entry = {
      id: String(raw.id).slice(0, 80), scope: raw.scope,
      author: String(raw.author || 'Convidado').slice(0, 60),
      text: String(raw.text || '').slice(0, 500),
      at: Math.min(Number(raw.at) || Date.now(), Date.now()),
      kind: raw.kind === 'system' ? 'system' : 'chat',
      // Sem o id a citacao sumia ao renderizar (sanitizeReplyTo
      // exige id): historico sincronizado perdia a resposta citada.
      replyTo: sanitizeReplyTo(raw.replyTo),
      reactions: sanitizeReactions(raw.reactions)
    };
    if (persistChatEntry(entry)) added += 1;
  }
  if (added) restoreChatHistory();
  return added;
}
function sendChatHistoryTo(remoteId) {
  const scope = chatScopeKey();
  if (!scope) return false;
  return sendToPeer(remoteId, {
    type: 'chat-history', scope,
    entries: chatHistoryEntries(scope).slice(-50)
  });
}
/* 1.7.3: arquivo de versao antiga e recusado uma vez por arquivo,
   com aviso claro no # logs e um file-cancel de volta (mensagem
   minuscula) para o remetente parar de mandar pedacos e nao gastar
   cota do servidor nem banda. Pedaco solto e ignorado em silencio
   depois da recusa. Vale igual no LiveKit e no P2P, porque os dois
   caem em handleDataMessage. */
function declineIncomingFile(remoteId, msg) {
  const fileId = String((msg && msg.fileId) || '');
  if (fileId && state.declinedFileIds.has(fileId)) return false;
  if (fileId) {
    state.declinedFileIds.add(fileId);
    if (state.declinedFileIds.size > 200) {
      state.declinedFileIds.delete(state.declinedFileIds.values().next().value);
    }
  }
  const name = String((msg && msg.name) || 'arquivo').slice(0, 120);
  addLogMessage('Arquivo recusado: ' + name
    + '. O envio de arquivos foi removido do Call do Rato na 1.7.3 '
    + 'para economizar a cota do servidor.', true);
  if (remoteId && fileId) {
    sendToPeer(remoteId, { type: 'file-cancel', fileId });
  }
  return true;
}
function handleFileStart(remoteId, msg) { return declineIncomingFile(remoteId, msg); }
function handleFileChunk(remoteId, msg) { return declineIncomingFile(remoteId, msg); }
async function shareChatFile() {
  toast('O envio de arquivos foi removido do chat na 1.7.3.');
  return false;
}
async function handlePasteFiles(files) {
  if (files && files.length) {
    toast('O envio de arquivos foi removido do chat na 1.7.3. '
      + 'Colar texto continua funcionando.');
  }
  return 0;
}
function addChatMessage(author, text, system, opts) {
  if (system) {
    // Sistema nunca entra no # geral: vai para o canal # logs.
    if (text && text === state.lastSystemChatText
        && Date.now() - state.lastSystemChatAt < 90000) {
      return;
    }
    if (text) {
      state.lastSystemChatText = text;
      state.lastSystemChatAt = Date.now();
    }
    addLogMessage(text, isErrorLogText(text));
    return;
  }
  const entry = {
    id: String((opts && opts.id) || newChatEntryId()).slice(0, 80),
    author: String(author || 'Convidado').slice(0, 40),
    text: String(text || '').slice(0, 500),
    at: Math.min(Math.max(0, Number(opts && opts.at) || Date.now()),
      Date.now()),
    kind: 'text', scope: chatScopeKey(),
    replyTo: sanitizeReplyTo(opts && opts.replyTo),
    reactions: sanitizeReactions(opts && opts.reactions)
  };
  if (!(opts && opts.skipHistory)) persistChatEntry(entry);
  renderChatEntry(entry);
}

// Estado da entrada do grupo: banner que atualiza no lugar + chat só
// uma vez por transição (reabrindo -> reaberta / ainda não reabriu).
// Tentativas repetidas em segundo plano são silenciosas.
function announceDiscovery(notice) {
  if (state.discoveryNotice === notice) return;
  state.discoveryNotice = notice;
  if (notice === 'reopening') {
    state.entryBannerShown = true;
    showBanner('Reabrindo entrada da sala… quem tem o convite vai poder '
      + 'entrar em alguns segundos. A call continua normalmente.');
    addChatMessage('', 'Reabrindo entrada da sala… quem tem o convite vai '
      + 'poder entrar de novo em alguns segundos.', true);
  } else if (notice === 'open') {
    if (state.entryBannerShown) { showBanner(''); state.entryBannerShown = false; }
    addChatMessage('', 'Entrada da sala reaberta: quem tem o convite já pode entrar.', true);
  } else if (notice === 'failed') {
    state.entryBannerShown = true;
    showBanner('A entrada da sala ainda não reabriu. A call continua; '
      + 'novas tentativas automáticas acontecem em segundo plano, ou '
      + 'clique em "Reabrir entrada da sala".');
    addChatMessage('', 'A entrada da sala ainda não reabriu. Clique em '
      + '"Reabrir entrada da sala" para tentar de novo.', true);
  }
}


/* ---- 1.7.30: transferencia de call entre aparelhos da mesma conta ----
   Protocolo compartilhado desktop+mobile (identico):
   - deviceId aleatorio persistido SO localmente (nunca sincronizado).
   - accountKey = username da conta, trim+lowercase.
   - Ao entrar na call logado: claim {claimId, claimAt, deviceId,
     account} por {type:'call-takeover',version:1,...} e na presenca
     (callClaim) enquanto inCall.
   - Claim mais novo da mesma conta em outro aparelho: sair SO da
     call (continua logado e na sala, inCall=false), encerrar a tela
     e avisar. Claim mais velho: rebroadcast do meu, uma vez.
   - Sem conta, conta diferente, ou so na sala: nada muda. */
const DEVICE_ID_KEY = 'calltela-device-id';
function takeoverDeviceId() {
  try {
    const saved = String(localStorage.getItem(DEVICE_ID_KEY) || '');
    if (/^[a-z0-9-]{8,80}$/i.test(saved)) return saved;
  } catch (e) {}
  const fresh = randomSuffix(24);
  try { localStorage.setItem(DEVICE_ID_KEY, fresh); } catch (e) {}
  return fresh;
}
function ownAccountKey() {
  try {
    const session = accountSession();
    return session && session.username
      ? String(session.username).trim().toLowerCase().slice(0, 60) : '';
  } catch (e) { return ''; }
}
function sanitizeCallClaim(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const account = String(raw.account || '').trim().toLowerCase().slice(0, 60);
  const deviceId = String(raw.deviceId || '').slice(0, 80);
  const claimId = String(raw.claimId || '').slice(0, 80);
  const claimAt = Number(raw.claimAt);
  if (!account || !deviceId || !claimId
      || !Number.isFinite(claimAt) || claimAt <= 0) return null;
  // Aparelho com relogio muito adiantado nao vence para sempre:
  // claim futuro alem de 5 min e preso na tolerancia (igual ao
  // lastSeenClaimAt), entao reentrar aqui volta a transferir.
  return { account, deviceId, claimId,
    claimAt: Math.min(claimAt, Date.now() + 300000) };
}
function compareCallClaims(a, b) {
  if (!a || !b) return 0;
  if (a.claimAt !== b.claimAt) return a.claimAt > b.claimAt ? 1 : -1;
  if (a.claimId === b.claimId) return 0;
  return a.claimId > b.claimId ? 1 : -1;
}
function ownCallClaimPayload() {
  const claim = state.ownCallClaim;
  if (!claim || claim.account !== ownAccountKey()) return null;
  return {
    account: claim.account, deviceId: claim.deviceId,
    claimId: claim.claimId, claimAt: claim.claimAt
  };
}
function broadcastCallClaim() {
  const claim = ownCallClaimPayload();
  if (!claim) return false;
  broadcast({
    type: 'call-takeover', version: 1,
    account: claim.account, deviceId: claim.deviceId,
    claimId: claim.claimId, claimAt: claim.claimAt
  });
  return true;
}
function claimCallTakeover() {
  const account = ownAccountKey();
  if (!account || !state.joined) { state.ownCallClaim = null; return null; }
  const claimAt = Math.max(Date.now(),
    Math.min(state.lastSeenClaimAt || 0, Date.now() + 300000) + 1);
  state.ownCallClaim = {
    account, deviceId: takeoverDeviceId(),
    claimId: randomSuffix(20), claimAt
  };
  state.lastSeenClaimAt = Math.max(state.lastSeenClaimAt || 0, claimAt);
  broadcastCallClaim();
  const claimId = state.ownCallClaim.claimId;
  setTimeout(() => {
    if (state.joined && state.ownCallClaim
        && state.ownCallClaim.claimId === claimId) broadcastCallClaim();
  }, 1500);
  return state.ownCallClaim;
}
function noteSeenCallClaim(rawClaim) {
  const claim = sanitizeCallClaim(rawClaim);
  if (!claim) return null;
  const saneClaimAt = Math.min(claim.claimAt, Date.now() + 300000);
  if (saneClaimAt > (state.lastSeenClaimAt || 0)) {
    state.lastSeenClaimAt = saneClaimAt;
  }
  return claim;
}
function handleCallTakeoverClaim(rawClaim, remoteId) {
  const claim = noteSeenCallClaim(rawClaim);
  if (!claim) return false;
  if (remoteId) {
    const sender = state.participants.get(remoteId);
    if (sender) { sender.callClaim = claim; sender.account = claim.account; }
  }
  const account = ownAccountKey();
  if (!account || claim.account !== account) return false;
  if (claim.deviceId === takeoverDeviceId()) return false;
  if (!state.joined || state.leaving) return false;
  if (state.handledTakeoverClaimIds.has(claim.claimId)) return false;
  const own = ownCallClaimPayload();
  if (own) {
    const verdict = compareCallClaims(claim, own);
    if (verdict === 0) return false;
    if (verdict < 0) {
      // Entrada simultanea: o claim mais novo vence; rebroadcast do
      // meu uma vez para o outro lado convergir e sair. Sem loop:
      // quem sai nao responde, e cada claimId so gera um rebroadcast.
      if (!state.rebroadcastTakeoverClaimIds.has(claim.claimId)) {
        state.rebroadcastTakeoverClaimIds.add(claim.claimId);
        if (state.rebroadcastTakeoverClaimIds.size > 100) {
          state.rebroadcastTakeoverClaimIds.delete(
            state.rebroadcastTakeoverClaimIds.values().next().value);
        }
        broadcastCallClaim();
      }
      return false;
    }
  }
  state.handledTakeoverClaimIds.add(claim.claimId);
  if (state.handledTakeoverClaimIds.size > 100) {
    state.handledTakeoverClaimIds.delete(
      state.handledTakeoverClaimIds.values().next().value);
  }
  state.callTakeoverCount += 1;
  state.lastCallTakeoverAt = Date.now();
  // Transmissao de tela do aparelho antigo encerra junto, sem o
  // aviso enganoso de que a call de voz continua.
  if (state.sharing || state.screenStream) {
    try { stopShare(false, '', { silent: true }); } catch (e) {}
  }
  state.ownCallClaim = null;
  state.callTransferredNotice =
    'A call foi transferida para outro aparelho. Você continua na sala'
    + ' (fora da call) e pode entrar de novo quando quiser.';
  // Presenca inCall=false IMEDIATA, antes de desconectar a call:
  // quem esta dentro ve este aparelho sair da call e ficar na sala.
  state.joined = false;
  try { broadcast(presencePayload('state')); } catch (e) {}
  addLogMessage(state.callTransferredNotice, false);
  showStartStatus(state.callTransferredNotice);
  // Sai so da call: leaveCall volta para a sala (lobby LiveKit com
  // presenca inCall=false), continua logado, nunca reentra sozinho.
  leaveCall({ takeover: true });
  return true;
}

/* ---- 1.7.30: uma pessoa, uma entrada (mesma conta/personId) ---- */
function personKeyOf(person) {
  if (!person) return '';
  if (person.account) return 'acc:' + String(person.account).toLowerCase();
  if (person.callClaim && person.callClaim.account) {
    return 'acc:' + String(person.callClaim.account).toLowerCase();
  }
  if (person.personId) return 'pid:' + String(person.personId).toLowerCase();
  const handle = sanitizeHandle(person.handle);
  if (handle) return 'handle:' + handle;
  const name = String(person.displayName || person.name || '')
    .trim().toLowerCase();
  return name ? 'name:' + name : '';
}
function samePersonForDisplay(a, b) {
  if (!a || !b) return false;
  const aAcc = a.account || (a.callClaim && a.callClaim.account) || '';
  const bAcc = b.account || (b.callClaim && b.callClaim.account) || '';
  if (aAcc && bAcc) return String(aAcc).toLowerCase()
    === String(bAcc).toLowerCase();
  return sameKnownMember(a, b);
}
// Funde aparelhos da mesma pessoa numa entrada so: inCall acompanha
// o aparelho ativo (claim mais novo / quem esta na call), a entrada
// local mantem "(voce)" e presenca de sala do aparelho antigo nunca
// apaga o inCall do novo.
function dedupeDisplayPeople(people) {
  const merged = [];
  for (const raw of Array.isArray(people) ? people : []) {
    if (!raw) continue;
    const person = Object.assign({}, raw);
    const index = merged.findIndex((m) => samePersonForDisplay(m, person));
    if (index < 0) { merged.push(person); continue; }
    const old = merged[index];
    const oldInCall = isInCallPerson(old);
    const newInCall = isInCallPerson(person);
    const claimVerdict = compareCallClaims(
      sanitizeCallClaim(person.callClaim), sanitizeCallClaim(old.callClaim));
    let active = old;
    if (newInCall && !oldInCall) active = person;
    else if (newInCall && oldInCall && claimVerdict > 0) active = person;
    else if (!newInCall && !oldInCall && person.self && !old.self) {
      active = person;
    }
    const selfEntry = old.self ? old : (person.self ? person : null);
    const base = selfEntry || active;
    merged[index] = Object.assign({}, active, base, {
      id: base.id || active.id,
      self: !!(old.self || person.self),
      account: base.account || active.account || '',
      callClaim: sanitizeCallClaim(active.callClaim)
        || sanitizeCallClaim(base.callClaim),
      inCall: oldInCall || newInCall,
      presence: (oldInCall || newInCall) ? 'call'
        : (old.presence === 'room' || person.presence === 'room'
          || old.inCall === false || person.inCall === false)
          ? 'room' : (base.presence || active.presence),
      // Mutado na entrada unica so se TODOS os aparelhos na call
      // estiverem mutados (celular mutado nao marca o PC audivel).
      muted: (oldInCall || newInCall)
        ? ((oldInCall ? !!old.muted : true)
          && (newInCall ? !!person.muted : true)) : false,
      sharing: (oldInCall && !!old.sharing)
        || (newInCall && !!person.sharing),
      avatar: base.avatar || active.avatar || '',
      banner: base.banner || active.banner || '',
      status: base.status || active.status || ''
    });
  }
  return merged;
}
function otherSamePersonInCall(remoteId, person) {
  for (const p of state.participants.values()) {
    if (p.id === remoteId || p.inCall === false || p.superseded) continue;
    if (samePersonForDisplay(participantPerson(p), person)) return p;
  }
  return null;
}
function canAnnounceJoin(remoteId) {
  const p = state.participants.get(remoteId);
  if (!p || p.inCall === false || p.superseded) return false;
  const person = participantPerson(p);
  // Reconexao com fantasma da mesma pessoa ainda na lista: nao
  // anuncia "entrou" de novo (era o log duplicado do bispo/Cadu).
  if (otherSamePersonInCall(remoteId, person)) return false;
  const key = personKeyOf(person);
  const announced = key ? state.announcedPeople.get(key) : null;
  if (announced && announced.id !== remoteId
      && state.participants.has(announced.id)
      && state.participants.get(announced.id).inCall !== false) return false;
  return true;
}
function recordAnnouncedJoin(remoteId) {
  const p = state.participants.get(remoteId);
  if (!p) return;
  const key = personKeyOf(participantPerson(p));
  if (key) state.announcedPeople.set(key, { id: remoteId, at: Date.now() });
}
function isSupersededId(remoteId) {
  return !!(remoteId && state.supersededIds.has(remoteId));
}
function isSameAccountParticipant(remoteId) {
  const p = state.participants.get(remoteId);
  if (!p) return false;
  const account = ownAccountKey();
  if (account && (p.account === account
      || (p.callClaim && p.callClaim.account === account))) return true;
  const own = loadProfile();
  return !!(own.personId && p.personId && p.personId === own.personId);
}
// Identidade nova da mesma pessoa na call substitui a antiga:
// audio da antiga para, ela sai da contagem/lista (fundida) e o
// heartbeat atrasado dela nao ressuscita duplicado nem fantasma.
function supersedeOlderSamePerson(active) {
  // 1.7.30 (achado mobile v10): dedupe e SO exibicao/log. Nenhuma
  // trilha e desassinada, mutada ou removida por personId/conta:
  // com PC+celular da mesma conta na call, os dois aparelhos seguem
  // assinados e audiveis ate a transferencia derrubar o antigo.
  // (Antes, identidade antiga era forcada fora da call aqui, o que
  // podia silenciar justamente o aparelho audivel.)
  return active || null;
}

function broadcast(msg, exceptId) {
  if (state.transportMode === 'livekit') {
    const targets = Array.from(state.participants.keys())
      .filter((id) => id !== exceptId);
    lkSendData(msg, targets.length ? targets : null);
    return;
  }
  for (const [id, conn] of state.dataConns) {
    if (id === exceptId) continue;
    if (id === state.discoveryConnId) continue; // descoberta não é participante
    if (conn.open) {
      try { conn.send(msg); } catch (e) { /* conexão caindo; limpeza no close */ }
    }
  }
}
function presencePayload(type) {
  state.stateSeq += 1;
  const profile = loadProfile();
  const payload = {
    type: type,
    name: state.myName,
    inCall: !!state.joined || type === 'hello',
    muted: state.muted,
    sharing: state.sharing,
    shareSessionId: state.sharing ? state.shareSessionId : null,
    stateSeq: state.stateSeq,
    profileHash: profileHash(),
    handle: profile.handle || '',
    status: profile.status || '',
    presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
    accent: validAccent(profile.accent, profile.displayName),
    personId: profile.personId || '',
    sessionId: state.mySessionId || '',
    account: ownAccountKey(),
    platform: 'web',
    protocol: CALL_PROTOCOL_VERSION,
    // Claim so enquanto estou NA call (entrar na sala nao derruba).
    callClaim: state.joined ? ownCallClaimPayload() : null,
    appVersion: ownAppVersion(),
    hostOnline: !!state.hostOnlineActive
  };
  if (state.entryMode === 'group' && state.roomCode) {
    const group = currentCallGroup();
    if (group) payload.groupIdentityHash = groupIdentityPayload(group).hash;
  }
  if (type === 'state' && state.joined) {
    // Reconciliacao: quem eu vejo na call vai junto no heartbeat.
    // Se um peer-joined se perdeu (ou a conexao direta com alguem
    // nao fechou entre as redes), os outros aprendem/mantem a
    // pessoa pela lista de quem a ve, em vez de ela sumir da lista
    // por stale. Idade limitada: fantasma nao fica imortal.
    const now = Date.now();
    payload.peers = Array.from(state.participants.values())
      .filter((p) => p.id !== state.myId
        && now - Math.max(p.lastSeenAt || 0, p.lastMediaAt || 0) <= 15000)
      .slice(0, 32)
      .map((p) => ({
        id: p.id, name: p.name, personId: p.personId || '',
        account: p.account || '', inCall: p.inCall !== false,
        muted: !!p.muted, sharing: !!p.sharing,
        appVersion: p.appVersion || '', callClaim: p.callClaim || null,
        ageMs: Math.max(0, now - Math.max(p.lastSeenAt || now, p.lastMediaAt || 0))
      }));
  }
  if (type === 'hello' && !state.joined) {
    // Estou tentando entrar: quem recebe pode responder welcome
    // (no grupo, qualquer pessoa já dentro responde).
    payload.joinRequest = true;
    if (state.reverseJoin) payload.reverseJoin = true;
  }
  return payload;
}
function watchingListPayload() {
  return Array.from(state.watchingShareIds)
    .filter((id) => state.shares.has(id) && id !== state.myId).slice(0, 20);
}
function broadcastWatchState() {
  if (!state.joined) return;
  broadcast({ type: 'watch-state', watching: watchingListPayload(),
    name: state.myName });
}
function applyWatchState(remoteId, watching) {
  const list = Array.isArray(watching) ? watching.slice(0, 20) : [];
  const p = state.participants.get(remoteId);
  if (p) p.watchingShares = list;
  for (const [ownerId, set] of state.shareWatchers) {
    set.delete(remoteId);
    if (!set.size) state.shareWatchers.delete(ownerId);
  }
  for (const ownerId of list) {
    if (!state.shareWatchers.has(ownerId)) state.shareWatchers.set(ownerId, new Set());
    state.shareWatchers.get(ownerId).add(remoteId);
  }
  renderStage();
}
function myShareViewers() {
  const watching = [], notWatching = [];
  for (const p of state.participants.values()) {
    const person = participantPerson(p);
    const isWatching = (p.watchingShares || []).includes(state.myId)
      || (state.shareWatchers.get(state.myId) || new Set()).has(p.id);
    (isWatching ? watching : notWatching).push(person.displayName || person.name);
  }
  return { watching, notWatching };
}
function reconcileRelayedPeers(peers, fromId) {
  if (!state.joined || state.leaving || !Array.isArray(peers)) return;
  const now = Date.now();
  for (const peer of peers.slice(0, 32)) {
    if (!peer || !peer.id || peer.id === state.myId || peer.id === fromId) continue;
    const ageMs = Number(peer.ageMs);
    if (!Number.isFinite(ageMs) || ageMs > 15000) continue;
    if (peer.callClaim) handleCallTakeoverClaim(peer.callClaim, peer.id);
    const existing = state.participants.get(peer.id);
    if (existing) {
      // Alguem ve essa pessoa agora: nao deixa o stale local apagar.
      const seenAt = now - Math.max(0, ageMs);
      if (seenAt > (existing.lastSeenAt || 0)) existing.lastSeenAt = seenAt;
      continue;
    }
    if (peer.inCall === false) continue;
    deferJoinAnnounce(peer.id, peer.name, { broadcast: false });
    upsertParticipant(peer.id, {
      name: peer.name, inCall: true, muted: peer.muted,
      sharing: peer.sharing, appVersion: peer.appVersion || '',
      account: peer.account, callClaim: peer.callClaim,
      personId: peer.personId
    });
    const p = state.participants.get(peer.id);
    if (p) p.lastSeenAt = now - Math.max(0, ageMs);
    connectDataTo(peer.id, { reverseJoin: true });
    maybeCallVoice(peer.id);
  }
}
function sendState() {
  broadcast(presencePayload('state'));
}
function sendTo(remoteId, msg) {
  if (state.transportMode === 'livekit') {
    return lkSendData(msg, [remoteId]);
  }
  const conn = state.dataConns.get(remoteId);
  if (conn && conn.open) {
    try { conn.send(msg); return true; } catch (e) { return false; }
  }
  return false;
}
/* ---------------- modo servidor (LiveKit, 1.7.0) ----------------
   Com as duas URLs públicas configuradas (Worker de token + wss do
   LiveKit), a call inteira passa pelo servidor: voz, tela até 4K,
   presença, chat/arquivo por mensagens de dados. Sem config ou com o
   servidor indisponível, enterGroup cai para o modo direto P2P de
   sempre. NENHUM segredo fica no app: quem assina o token é o Worker
   (ver worker/livekit-token-worker.js e GUIA-LIVEKIT.md). A sala no
   LiveKit deriva do código do convite, então o convite continua sendo
   a "senha" da Sala Geral. */

// Aceita o que a pessoa realmente cola dos painéis: sem esquema
// (calltela-token....workers.dev), com http://, com /token ou /health
// no fim do Worker, e a Project URL do LiveKit como https:// (o painel
// mostra assim em alguns lugares) ou sem esquema. Antes, qualquer uma
// dessas formas era rejeitada em silêncio e a entrada caía no P2P
// mesmo com "o servidor configurado" na tela.
function cleanUrlInput(value) {
  return String(value || '').trim()
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/\s+/g, '')
    .replace(/\/+$/g, '');
}
function normalizeLiveKitWorkerUrl(value) {
  let text = cleanUrlInput(value);
  if (!text) return '';
  if (!/\/calltela\/token$/i.test(text)) text = text.replace(/\/(token|health)$/i, '');
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/.test(text)) return text;
  text = text.replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\//i.test(text)) text = 'https://' + text;
  if (/^https:\/\/[^\s/]+\.[^\s/]+(\/[^\s]*)?$/.test(text)) return text;
  return '';
}
function normalizeLiveKitUrl(value) {
  let text = cleanUrlInput(value);
  if (!text) return '';
  if (/^ws:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/.test(text)) return text;
  text = text.replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://');
  if (!/^wss?:\/\//i.test(text)) text = 'wss://' + text;
  if (/^wss:\/\/[^\s/]+\.[^\s/]+(\/[^\s]*)?$/.test(text)) return text;
  return '';
}
// A URL configurada e a BASE do servico de token, nunca o endpoint
// final: o passe fica em base + /token e a saude em base + /health.
// Vale para o Worker antigo na raiz (https://...workers.dev/token) e
// para o preset do Funnel, cuja base ja termina em /calltela/token —
// tratar esse final como endpoint fazia o app pedir a propria base e
// receber HTTP 404 (relato de campo na 1.7.4).
function liveKitTokenEndpoint(workerUrl) {
  return workerUrl + '/token';
}
function liveKitHealthEndpoint(workerUrl) {
  return workerUrl + '/health';
}
function liveKitConfig() {
  const settings = loadSettings();
  const workerRaw = String(settings.livekitWorkerUrl || '').trim();
  const urlRaw = String(settings.livekitUrl || '').trim();
  const workerUrl = normalizeLiveKitWorkerUrl(workerRaw);
  const livekitUrl = normalizeLiveKitUrl(urlRaw);
  const enabled = settings.livekitEnabled !== false;
  const configured = !!(enabled && workerUrl && livekitUrl);
  // Motivo exato de NÃO estar no modo servidor (diagnóstico + tela):
  // nunca mais "configurei e caiu no P2P sem dizer por quê".
  let reason = 'configured';
  if (!enabled) reason = 'disabled';
  else if (!workerRaw) reason = 'missing-worker-url';
  else if (!workerUrl) reason = 'invalid-worker-url';
  else if (!urlRaw) reason = 'missing-livekit-url';
  else if (!livekitUrl) reason = 'invalid-livekit-url';
  return { enabled, workerUrl, livekitUrl, configured, reason };
}
function liveKitConfigReasonText(cfg) {
  const config = cfg || liveKitConfig();
  switch (config.reason) {
    case 'configured': return 'servidor configurado e ligado';
    case 'disabled': return 'modo servidor desligado nas configurações';
    case 'missing-worker-url': return 'falta a URL do Worker (token)';
    case 'invalid-worker-url': return 'URL do Worker inválida';
    case 'missing-livekit-url': return 'falta a URL wss:// do LiveKit';
    case 'invalid-livekit-url': return 'URL do LiveKit inválida';
    default: return config.reason || 'desconhecido';
  }
}
// URLs digitadas nas configurações valem mesmo sem clicar em Salvar:
// ao entrar na call, o que está nos campos (se foi mexido) é salvo e
// aplicado na hora. Campo nunca mexido não sobrescreve o salvo.
function syncLiveKitSettingsFromInputs() {
  if (!state.lkSettingsDirty) return liveKitConfig();
  return saveLiveKitSettings({ quiet: true });
}
function liveKitRoomName(code) {
  return 'calltela-sala-geral-' + String(code || '').toLowerCase();
}
function liveKitStatusText() {
  const cfg = liveKitConfig();
  if (state.transportMode === 'livekit' && state.joined) {
    return 'Conectado pelo modo servidor (LiveKit), sala '
      + state.lkRoomName + '.';
  }
  if (!cfg.enabled) {
    return 'Modo servidor desligado: a call usa o modo direto (P2P).';
  }
  if (cfg.configured) {
    return 'Servidor configurado e ligado: ao entrar na call, o '
      + 'Call do Rato usa o LiveKit direto (sem sonda nem entrada P2P); '
      + 'se ele não responder, volta uma vez para o modo direto '
      + '(P2P) e avisa no # logs.';
  }
  return 'Servidor NÃO vai ser usado (' + liveKitConfigReasonText(cfg)
    + '): a call usa o modo direto (P2P). Confira as duas URLs '
    + 'acima e clique em Salvar servidor.';
}
function renderLiveKitSettingsStatus() {
  const el = $('livekit-status');
  if (el) el.textContent = liveKitStatusText();
}
function saveLiveKitSettings(opts) {
  const quiet = !!(opts && opts.quiet);
  const settings = loadSettings();
  const workerInput = $('livekit-worker-url-input');
  const urlInput = $('livekit-url-input');
  const enabledInput = $('livekit-enabled-input');
  const workerRaw = workerInput ? workerInput.value.trim() : '';
  const urlRaw = urlInput ? urlInput.value.trim() : '';
  // Salva já normalizado quando válido (https://, wss://), para a
  // tela mostrar exatamente o que vai ser usado na entrada.
  settings.livekitWorkerUrl = (normalizeLiveKitWorkerUrl(workerRaw)
    || workerRaw).slice(0, 300);
  settings.livekitUrl = (normalizeLiveKitUrl(urlRaw)
    || urlRaw).slice(0, 300);
  settings.livekitEnabled = enabledInput ? !!enabledInput.checked : true;
  saveSettings();
  state.lkSettingsDirty = false;
  if (workerInput) workerInput.value = settings.livekitWorkerUrl;
  if (urlInput) urlInput.value = settings.livekitUrl;
  const cfg = liveKitConfig();
  let msg;
  if (workerRaw && !cfg.workerUrl) {
    msg = 'URL do Worker inválida: ela começa com https:// e termina '
      + 'em .workers.dev (sem espaços). Salvei como digitado, mas o '
      + 'modo servidor só liga com a URL certa.';
  } else if (urlRaw && !cfg.livekitUrl) {
    msg = 'URL do LiveKit inválida: ela começa com wss:// (Project URL '
      + 'nas Settings do projeto no LiveKit). Salvei como digitado, '
      + 'mas o modo servidor só liga com a URL certa.';
  } else if (cfg.configured) {
    msg = 'Servidor salvo! Saia e entre na call de novo para usar o '
      + 'modo servidor (LiveKit). Todos precisam das mesmas duas URLs.';
  } else {
    msg = 'Salvo. Sem as duas URLs, a call continua no modo direto (P2P).';
  }
  renderLiveKitSettingsStatus();
  const el = $('livekit-status');
  if (el) el.textContent = msg;
  if (!quiet) {
    addLogMessage('Configuração do servidor (LiveKit) salva: '
      + liveKitConfigReasonText(cfg) + '.', !cfg.configured && cfg.enabled);
  }
  // Servidor assumindo: sonda/pré-aquecimento P2P pendentes morrem já.
  if (cfg.configured) {
    destroyEntryPrewarm('modo servidor configurado');
    destroyReverseJoin();
  }
  renderParticipants();
  return cfg;
}
async function testLiveKitSettings() {
  saveLiveKitSettings();
  const cfg = liveKitConfig();
  const el = $('livekit-status');
  if (!cfg.workerUrl) {
    if (el) el.textContent = 'Cole a URL do Worker (https://...workers.dev) para testar.';
    return false;
  }
  if (el) el.textContent = 'Testando o Worker…';
  try {
    const res = await fetchWithTimeout(liveKitHealthEndpoint(cfg.workerUrl), {}, 8000);
    const data = await res.json().catch(() => ({}));
    if (res.ok && data && data.ok) {
      const text = data.configured
        ? 'Worker no ar e configurado (segredos guardados nele). '
          + (cfg.livekitUrl
            ? 'Agora é só sair e entrar na call para usar o modo servidor.'
            : 'Falta colar a URL wss:// do LiveKit.')
        : 'Worker no ar, mas SEM os segredos configurados '
          + '(configured: false). Veja a Parte 3 do GUIA-LIVEKIT.md.';
      if (el) el.textContent = text;
      return !!data.configured;
    }
    if (el) el.textContent = 'O Worker respondeu, mas não foi o /health '
      + 'esperado (HTTP ' + res.status + '). Confira a URL.';
    return false;
  } catch (err) {
    if (el) el.textContent = 'Não consegui falar com o Worker: '
      + ((err && err.message) || err) + '. Confira a URL e a internet.';
    return false;
  }
}
function fetchWithTimeout(url, options, timeoutMs) {
  const opts = Object.assign({}, options || {});
  if (typeof AbortController !== 'undefined') {
    const controller = new AbortController();
    opts.signal = controller.signal;
    const timer = setTimeout(() => {
      try { controller.abort(); } catch (e) {}
    }, timeoutMs || 8000);
    return fetch(url, opts).finally(() => clearTimeout(timer));
  }
  return fetch(url, opts);
}
function lkResetState() {
  if (state.lkRoom) {
    try { state.lkRoom.disconnect(); } catch (e) {}
  }
  state.transportMode = 'p2p';
  state.lkRoom = null;
  state.lkIdentity = '';
  state.lkRoomName = '';
  state.lkStatus = '';
  state.lkConnecting = false;
  state.lkMicPublication = null;
  state.lkScreenPublications = [];
  state.lkScreenPubs.clear();
  state.lkRemoteScreenTracks.clear();
  state.lkDataChunks.clear();
  state.lkSpeakingIds.clear();
}
/* Mensagens de dados do LiveKit têm limite de tamanho por pacote;
   perfil com foto/banner e arquivos passam disso. Por isso toda
   mensagem vai em envelope com pedaços de ~10 KB e remonta do outro
   lado — chat, estado, perfil e arquivo usam o mesmo caminho. */
const LK_DATA_CHUNK_CHARS = 10000;
function lkSendData(msg, destinationIdentities) {
  const room = state.lkRoom;
  if (!room || !room.localParticipant
      || typeof room.localParticipant.publishData !== 'function') {
    return false;
  }
  try {
    const text = JSON.stringify(msg || {});
    const total = Math.max(1, Math.ceil(text.length / LK_DATA_CHUNK_CHARS));
    const id = 'd' + Date.now().toString(36) + randomSuffix(6);
    for (let i = 0; i < total; i++) {
      const envelope = {
        __calltela: 1, id, index: i, total,
        part: text.slice(i * LK_DATA_CHUNK_CHARS, (i + 1) * LK_DATA_CHUNK_CHARS)
      };
      const bytes = new TextEncoder().encode(JSON.stringify(envelope));
      const opts = { reliable: true };
      if (destinationIdentities && destinationIdentities.length) {
        opts.destinationIdentities = destinationIdentities.slice();
      }
      const result = room.localParticipant.publishData(bytes, opts);
      if (result && result.catch) result.catch(() => {});
    }
    return true;
  } catch (e) {
    return false;
  }
}
function lkHandleDataBytes(payload, participant) {
  let envelope;
  try {
    envelope = JSON.parse(new TextDecoder().decode(payload));
  } catch (e) { return; }
  if (!envelope || envelope.__calltela !== 1 || !envelope.id) return;
  if (String(envelope.id).length > 80
      || String(envelope.part || '').length > LK_DATA_CHUNK_CHARS * 2) return;
  const fromId = participant && participant.identity
    ? String(participant.identity) : '';
  if (!fromId || fromId === state.myId) return;
  // Maior mensagem legitima: perfil/soundboard (~4,5 MB de texto).
  const total = Math.min(600, Math.max(1, Number(envelope.total) || 1));
  const index = Number(envelope.index) || 0;
  if (index < 0 || index >= total) return;
  let entry = state.lkDataChunks.get(envelope.id);
  if (!entry || entry.from !== fromId || entry.total !== total) {
    entry = { parts: new Array(total), received: 0, total, from: fromId, at: Date.now() };
    state.lkDataChunks.set(envelope.id, entry);
  }
  if (typeof entry.parts[index] !== 'string') entry.received += 1;
  entry.parts[index] = String(envelope.part || '');
  entry.at = Date.now();
  if (state.lkDataChunks.size > 200) {
    const cutoff = Date.now() - 60000;
    for (const [key, value] of state.lkDataChunks) {
      if (value.at < cutoff) state.lkDataChunks.delete(key);
    }
  }
  if (entry.received < total) return;
  state.lkDataChunks.delete(envelope.id);
  let msg;
  try { msg = JSON.parse(entry.parts.join('')); } catch (e) { return; }
  // hello/welcome do P2P não fazem sentido aqui: presença vem da
  // lista do LiveKit + estado/perfil por dados.
  if (msg && (msg.type === 'welcome' || msg.type === 'roster-probe')) return;
  handleDataMessage(fromId, msg);
}
function lkParticipantName(participant) {
  return String((participant && (participant.name || participant.identity))
    || 'Convidado').slice(0, 30);
}
function lkUpsertParticipant(participant) {
  if (!participant || !participant.identity) return null;
  const id = String(participant.identity);
  if (id === state.myId) return null;
  const personId = id.split('-')[0];
  let micPub = null;
  try {
    const LK = window.LivekitClient;
    micPub = participant.getTrackPublication
      ? participant.getTrackPublication(LK.Track.Source.Microphone)
      : null;
  } catch (e) {}
  const existing = state.participants.get(id);
  const p = upsertParticipant(id, {
    name: lkParticipantName(participant),
    personId: /^[a-z0-9]{8,32}$/.test(personId) ? personId : undefined,
    sessionId: id,
    // 1.7.18: microfone publicado prova que esta na call. Sem
    // microfone e ainda sem presenca, fica provisoriamente na sala
    // (mobile fora da call nao anuncia entrada); a presenca/state
    // ou a publicacao do microfone confirma a entrada na call.
    inCall: micPub ? true : (existing ? undefined : false),
    muted: micPub ? !!micPub.isMuted : undefined
  });
  if (p) p.lastSeenAt = Date.now();
  return p;
}
function lkScreenPubsFor(identity) {
  let entry = state.lkScreenPubs.get(identity);
  if (!entry) {
    entry = { video: null, audio: null };
    state.lkScreenPubs.set(identity, entry);
  }
  return entry;
}
function lkRefreshScreenPubs(identity) {
  // Rollback 1.7.7 (tela do Gabriel nao abria): o clique nao pode
  // depender so do mapa guardado no TrackPublished. Revarre as
  // publicacoes atuais do participante na sala e remonta o mapa.
  const room = state.lkRoom;
  const participant = room && room.remoteParticipants
    ? room.remoteParticipants.get(identity) : null;
  if (!participant) return state.lkScreenPubs.get(identity) || null;
  const LK = window.LivekitClient;
  const entry = lkScreenPubsFor(identity);
  const pubs = participant.trackPublications
    ? Array.from(participant.trackPublications.values()) : [];
  for (const pub of pubs) {
    if (!pub) continue;
    if (pub.source === LK.Track.Source.ScreenShare) entry.video = pub;
    if (pub.source === LK.Track.Source.ScreenShareAudio) entry.audio = pub;
  }
  return entry;
}
function lkSetScreenSubscribed(identity, subscribed) {
  let entry = state.lkScreenPubs.get(identity);
  if (subscribed && (!entry || !entry.video)) {
    entry = lkRefreshScreenPubs(identity);
  }
  if (!entry) return;
  for (const pub of [entry.video, entry.audio]) {
    if (pub && typeof pub.setSubscribed === 'function') {
      try { pub.setSubscribed(!!subscribed); } catch (e) {}
    }
  }
  // 1.7.36: quem assiste pede a camada alta explicitamente.
  if (subscribed && entry.video
      && typeof entry.video.setVideoQuality === 'function') {
    const LKq = window.LivekitClient;
    if (LKq && LKq.VideoQuality) {
      try {
        entry.video.setVideoQuality(state.focusedShareId === identity
          ? LKq.VideoQuality.HIGH : LKq.VideoQuality.MEDIUM);
      } catch (e) {}
    }
  }
  if (subscribed) {
    // Ja assinado mas tile sem stream (evento perdido/stale): remonta
    // direto das tracks atuais, sem esperar novo TrackSubscribed.
    const room = state.lkRoom;
    const participant = room && room.remoteParticipants
      ? room.remoteParticipants.get(identity) : null;
    for (const pub of [entry.video, entry.audio]) {
      if (pub && pub.isSubscribed && pub.track && participant) {
        lkHandleTrackSubscribed(pub.track, pub, participant);
      }
    }
  }
}
function lkRebuildRemoteScreen(identity, name) {
  const tracks = state.lkRemoteScreenTracks.get(identity) || {};
  const mediaTracks = [];
  if (tracks.video && tracks.video.mediaStreamTrack) {
    mediaTracks.push(tracks.video.mediaStreamTrack);
  }
  if (tracks.audio && tracks.audio.mediaStreamTrack) {
    mediaTracks.push(tracks.audio.mediaStreamTrack);
  }
  if (!mediaTracks.length) return;
  const stream = typeof MediaStream !== 'undefined'
    ? new MediaStream(mediaTracks)
    : { getVideoTracks: () => mediaTracks.filter((t) => t.kind === 'video'),
        getAudioTracks: () => mediaTracks.filter((t) => t.kind === 'audio'),
        getTracks: () => mediaTracks };
  const p = state.participants.get(identity);
  upsertParticipant(identity, {
    name: name || (p && p.name), sharing: true,
    shareSessionId: (p && p.shareSessionId) || identity
  });
  const entry = state.lkScreenPubs.get(identity) || {};
  addShare(identity, stream, name || (p && p.name) || 'Convidado',
    false, (p && p.shareSessionId) || identity,
    { lkVideoTrack: tracks.video || null,
      lkVideoPub: entry.video || null });
  renderParticipants();
}
function flushPendingRemoteVoice() {
  if (!state.joined) return;
  for (const [identity, stream] of Array.from(state.lkPendingVoice)) {
    state.lkPendingVoice.delete(identity);
    const p = state.participants.get(identity);
    if (p && p.inCall !== false && !p.superseded) {
      playRemoteVoice(identity, stream);
    }
  }
}
function lkHandleTrackSubscribed(track, publication, participant) {
  if (!track || !participant || !participant.identity) return;
  // Na sala fora da call (lobby) nao ouve a voz da call.
  if (!state.joined && publication
      && publication.source === window.LivekitClient.Track.Source.Microphone) {
    lkUpsertParticipant(participant);
    // 1.7.30 CAUSA de audio num sentido so: trilha assinada durante
    // a entrada (scan antes do joined=true) era DESCARTADA e ninguem
    // reassina depois — quem entrava nao ouvia quem ja estava, mas
    // era ouvido. Agora guarda e toca no finishJoin. No lobby de
    // verdade (sem entrar) continua sem ouvir e sem guardar.
    const entering = !state.lkLobby
      && (state.enteringGroupCode || state.lkConnecting);
    if (entering) {
      // Microfone assinado prova que a pessoa esta na call (o
      // lkUpsert sem publicacao marca provisoriamente na sala e o
      // flush descartaria a voz guardada).
      upsertParticipant(String(participant.identity), {
        name: lkParticipantName(participant), inCall: true,
        muted: !!publication.isMuted
      });
    }
    if (entering && track.mediaStreamTrack) {
      const mediaTrack = track.mediaStreamTrack;
      const stream = typeof MediaStream !== 'undefined'
        ? new MediaStream([mediaTrack])
        : { getAudioTracks: () => [mediaTrack],
            getTracks: () => [mediaTrack] };
      state.lkPendingVoice.set(String(participant.identity), stream);
    }
    return;
  }
  const identity = String(participant.identity);
  if (identity === state.myId) return;
  const LK = window.LivekitClient;
  const source = publication && publication.source;
  lkUpsertParticipant(participant);
  const p = state.participants.get(identity);
  if (p) p.lastMediaAt = Date.now();
  if (source === LK.Track.Source.Microphone
      || (track.kind === 'audio' && source !== LK.Track.Source.ScreenShareAudio)) {
    const mediaTrack = track.mediaStreamTrack;
    if (mediaTrack) {
      // Delay minimo de verdade: playoutDelayHint e do receiver;
      // o SDK expoe setPlayoutDelay na track LiveKit.
      try { if (track.setPlayoutDelay) track.setPlayoutDelay(0); } catch (e) {}
      const stream = typeof MediaStream !== 'undefined'
        ? new MediaStream([mediaTrack])
        : { getAudioTracks: () => [mediaTrack], getTracks: () => [mediaTrack] };
      playRemoteVoice(identity, stream);
    }
    return;
  }
  if (source === LK.Track.Source.ScreenShare
      || source === LK.Track.Source.ScreenShareAudio
      || track.kind === 'video') {
    const entry = lkScreenPubsFor(identity);
    const tracks = state.lkRemoteScreenTracks.get(identity) || {};
    if (source === LK.Track.Source.ScreenShareAudio) {
      entry.audio = publication;
      tracks.audio = track;
    } else {
      entry.video = publication;
      tracks.video = track;
    }
    state.lkRemoteScreenTracks.set(identity, tracks);
    lkRebuildRemoteScreen(identity, lkParticipantName(participant));
  }
}
function lkHandleTrackPublished(publication, participant) {
  if (!publication || !participant || !participant.identity) return;
  const identity = String(participant.identity);
  if (identity === state.myId) return;
  const LK = window.LivekitClient;
  lkUpsertParticipant(participant);
  if (publication.source === LK.Track.Source.Microphone) {
    upsertParticipant(identity, {
      name: lkParticipantName(participant), inCall: true,
      muted: !!publication.isMuted
    });
    // 1.7.30: assina o microfone explicitamente (nao depender so do
    // auto-subscribe: assinatura que nao acontece = pessoa muda para
    // quem entrou depois, ouvindo todo mundo). No lobby, desassina:
    // sala nao ouve a call e nao gasta banda.
    if (typeof publication.setSubscribed === 'function') {
      const wantVoice = state.joined || (!state.lkLobby
        && (state.enteringGroupCode || state.lkConnecting));
      try { publication.setSubscribed(!!wantVoice); } catch (e) {}
    }
    renderParticipants();
  }
  if (publication.source === LK.Track.Source.ScreenShare
      || publication.source === LK.Track.Source.ScreenShareAudio) {
    const entry = lkScreenPubsFor(identity);
    if (publication.source === LK.Track.Source.ScreenShareAudio) {
      entry.audio = publication;
    } else {
      entry.video = publication;
    }
    const p = state.participants.get(identity);
    upsertParticipant(identity, {
      name: lkParticipantName(participant), sharing: true,
      shareSessionId: (p && p.shareSessionId) || identity
    });
    ensurePendingRemoteShare(identity, lkParticipantName(participant),
      (p && p.shareSessionId) || identity);
    // Clique para assistir de verdade: sem assistir, não assina a
    // tela (economiza a cota gratuita). Automático assina já.
    const watching = state.joined && (loadSettings().autoOpenShare
      || state.watchingShareIds.has(identity));
    if (watching) state.watchingShareIds.add(identity);
    lkSetScreenSubscribed(identity, !!watching);
    renderStage();
    renderParticipants();
  }
}
function lkHandleTrackUnpublished(publication, participant) {
  if (!publication || !participant || !participant.identity) return;
  const identity = String(participant.identity);
  const LK = window.LivekitClient;
  if (publication.source === LK.Track.Source.Microphone) {
    state.lkPendingVoice.delete(identity);
    const audio = document.querySelector(
      'audio[data-voice-for="' + CSS.escape(identity) + '"]');
    if (audio) { audio.srcObject = null; audio.remove(); }
  }
  if (publication.source === LK.Track.Source.ScreenShare) {
    state.lkRemoteScreenTracks.delete(identity);
    state.lkScreenPubs.delete(identity);
    removeRemoteShare(identity, {});
    renderParticipants();
  }
}
function lkScanRemoteParticipant(participant) {
  if (!participant || !participant.identity) return;
  lkUpsertParticipant(participant);
  const pubs = participant.trackPublications
    ? Array.from(participant.trackPublications.values()) : [];
  for (const pub of pubs) {
    lkHandleTrackPublished(pub, participant);
    if (pub.isSubscribed && pub.track) {
      lkHandleTrackSubscribed(pub.track, pub, participant);
    }
  }
}
/* 1.7.39 travadas na live: o automatico comeca no perfil 4K e a
   camada alta ia com teto de 5,5 Mbps mesmo transmitindo uma tela
   1080p/ultrawide. Esse bitrate todo pelo TURN/TLS (TCP via Funnel)
   enche a fila e a imagem trava em rajadas, mesmo nitida. Uma
   variavel so: teto da camada alta proporcional a altura REAL da
   fonte (resolucao, fps, camadas e monitor intactos). Fonte
   desconhecida mantem o teto do perfil. */
function screenTopBitrate(profile, sourceHeight) {
  const base = (profile && profile.maxBitrate) || 5500000;
  const h = Number(sourceHeight) || 0;
  if (!h) return base;
  let cap = h <= 1080 ? 2500000 : h <= 1440 ? 3500000 : base;
  // Web 2.0: em relay/TCP (TURN via Funnel) comecar alto enche a
  // fila e a voz paga o delay ate o monitor derrubar. No modo
  // automatico, teto inicial menor; o monitor sobe se a rede
  // aguentar. Perfil manual continua mandando.
  const tr = state.lkTransport;
  if (tr && tr.localType === 'relay'
      && (tr.relayProtocol === 'tcp' || tr.relayProtocol === 'tls')
      && typeof screenQualityMode === 'function'
      && screenQualityMode() === 'auto') {
    cap = Math.min(cap, 1500000);
  }
  return Math.min(base, cap);
}
async function lkPublishScreen(stream) {
  const room = state.lkRoom;
  const LK = window.LivekitClient;
  if (!room || !LK || !stream) return;
  const profile = effectiveScreenQualityProfile();
  const videoTrack = stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  const audioTrack = stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
  state.lkScreenPublications = [];
  let topBitrate = profile.maxBitrate || 5500000;
  if (videoTrack) {
    try { videoTrack.contentHint = 'motion'; } catch (e) {}
    /* 1.7.10 CAUSA DO LAG: para tela o SDK le screenShareEncoding,
       nao videoEncoding. Antes ia videoEncoding + simulcast:false,
       entao o SDK publicava encoding {} SEM teto de bitrate e sem
       camadas (adaptiveStream/dynacast nao tinham o que adaptar):
       a live saturava o uplink/Funnel e lagava imagem e audio.
       Agora: teto real + simulcast (quem assiste recebe a camada
       que a rede dele aguenta) + prioridade baixa (voz primeiro). */
    const layers = [];
    if (typeof LK.VideoPreset === 'function' && profile.maxHeight > 480) {
      // 1.7.11: camadas menores — simulcast SOMA no uplink quando
      // mais de uma camada tem espectador, e o total disputava com
      // a voz no TURN/Funnel (delay enorme na voz em campo).
      layers.push(new LK.VideoPreset(640, 360, 300000, 30, 'low'));
      if (profile.maxHeight > 1080) {
        layers.push(new LK.VideoPreset(1920, 1080, 1500000, 30, 'low'));
      } else if (profile.maxHeight > 720) {
        layers.push(new LK.VideoPreset(1280, 720, 900000, 30, 'low'));
      }
    }
    const srcSettings = videoTrack.getSettings ? videoTrack.getSettings() : {};
    topBitrate = screenTopBitrate(profile, srcSettings && srcSettings.height);
    const pub = await room.localParticipant.publishTrack(videoTrack, {
      source: LK.Track.Source.ScreenShare,
      name: 'screen',
      simulcast: layers.length > 0,
      screenShareSimulcastLayers: layers.length ? layers : undefined,
      degradationPreference: 'maintain-framerate',
      backupCodec: false,
      screenShareEncoding: {
        maxBitrate: topBitrate,
        maxFramerate: profile.maxFramerate || 30,
        priority: 'low'
      }
    });
    state.lkScreenPublications.push(pub);
  }
  if (audioTrack) {
    try {
      const pub = await room.localParticipant.publishTrack(audioTrack, {
        source: LK.Track.Source.ScreenShareAudio,
        name: 'screen-audio',
        audioPreset: { maxBitrate: SCREEN_AUDIO_MAX_BITRATE, priority: 'low' },
        red: false
      });
      state.lkScreenPublications.push(pub);
    } catch (e) { /* tela sem áudio do sistema continua válida */ }
  }
  lkApplyScreenQuality();
  addLogMessage('Sua tela foi publicada no servidor (LiveKit) em '
    + (profile.label || '4K') + ' (teto '
    + Math.round(topBitrate / 100000) / 10
    + ' Mbps, camadas adaptativas, voz com prioridade).', false);
}
function lkUnpublishScreen() {
  const room = state.lkRoom;
  if (room && room.localParticipant) {
    for (const pub of state.lkScreenPublications) {
      try {
        if (pub && pub.track) {
          room.localParticipant.unpublishTrack(pub.track, false);
        }
      } catch (e) {}
    }
  }
  state.lkScreenPublications = [];
}
async function fetchLiveKitToken(cfg, roomName, identity, name) {
  const res = await fetchWithTimeout(liveKitTokenEndpoint(cfg.workerUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: roomName, identity, name })
  }, 10000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data || !data.token) {
    throw new Error('o Worker de token respondeu HTTP ' + res.status
      + (data && data.error ? ' (' + data.error + ')' : ''));
  }
  return String(data.token);
}

function lkPublishedMicTrack(pub) {
  const track = pub && pub.track;
  return track ? (track.mediaStreamTrack || track) : null;
}
async function ensureLiveKitMicPublication(sentStream, reason) {
  const room = state.lkRoom;
  const LK = typeof window !== 'undefined' ? window.LivekitClient : null;
  if (!room || !room.localParticipant || !LK || !LK.Track) return null;
  const micTrack = sentStream && sentStream.getAudioTracks
    ? sentStream.getAudioTracks()[0] : null;
  if (!micTrack) throw new Error('microfone sem trilha para publicar');
  micTrack.enabled = !state.muted;
  try { micTrack.contentHint = 'speech'; } catch (e) {}
  let pub = state.lkMicPublication;
  const publishFresh = async () => {
    const fresh = await Promise.race([
      room.localParticipant.publishTrack(micTrack, {
        source: LK.Track.Source.Microphone, name: 'microphone',
        // 1.7.11: voz prioridade alta, 32 kbps, RED DESLIGADO (RED
        // dobra o pacote e alimenta fila/jitter no TURN via TCP;
        // delay enorme em campo). DTX desligado (sem cortar inicio).
        audioPreset: { maxBitrate: VOICE_MAX_BITRATE, priority: 'high' },
        dtx: false, red: false
      }),
      new Promise((resolve, reject) => setTimeout(
        () => reject(new Error('o servidor demorou para publicar o microfone')),
        15000))
    ]);
    state.lkMicPublication = fresh;
    return fresh;
  };
  try {
    if (pub && lkPublishedMicTrack(pub) !== micTrack) {
      let replaced = false;
      if (typeof pub.replaceTrack === 'function') {
        try {
          await pub.replaceTrack(micTrack);
          replaced = lkPublishedMicTrack(pub) === micTrack;
        } catch (e) { replaced = false; }
      }
      if (!replaced) {
        // Nunca parar a trilha antiga ainda publicada: republica a
        // nova primeiro e so depois a antiga pode ser encerrada.
        const oldPub = pub;
        pub = await publishFresh();
        try {
          await room.localParticipant.unpublishTrack(oldPub.track, false);
        } catch (e) {}
        addLogMessage('Microfone republicado no servidor (' + (reason || 'troca')
          + '): replaceTrack nao assumiu a trilha nova.', false);
      }
    } else if (!pub) {
      pub = await publishFresh();
    }
    micTrack.enabled = !state.muted;
    if (state.muted) {
      if (pub.mute) await pub.mute();
    } else if (pub.unmute) {
      await pub.unmute();
      micTrack.enabled = true;
    }
    if (lkPublishedMicTrack(pub) !== micTrack) {
      throw new Error('publicacao do microfone nao assumiu a trilha enviada');
    }
    if (!state.muted && pub.isMuted) {
      throw new Error('publicacao do microfone continuou mutada no servidor');
    }
    state.lkMicPublishError = '';
    return pub;
  } catch (e) {
    state.lkMicPublishError = String(e && e.message ? e.message : e);
    throw e;
  }
}
async function pollLiveKitMicStats() {
  const pub = state.lkMicPublication;
  const track = pub && pub.track;
  if (!track || typeof track.getRTCStatsReport !== 'function') return;
  try {
    const report = await track.getRTCStatsReport();
    if (!report || typeof report.forEach !== 'function') return;
    const pairs = [];
    const byId = new Map();
    let rtcpRttMs = null;
    report.forEach((item) => { byId.set(item.id, item); });
    report.forEach((item) => {
      if (item.type === 'outbound-rtp'
          && (item.kind === 'audio' || item.mediaType === 'audio')) {
        if (typeof item.packetsSent === 'number') {
          state.lkMicStats.packetsSent = item.packetsSent;
        }
        if (typeof item.bytesSent === 'number') {
          state.lkMicStats.bytesSent = item.bytesSent;
        }
        if (typeof item.audioLevel === 'number') {
          state.lkMicStats.audioLevel = item.audioLevel;
        }
        state.lkMicStats.at = Date.now();
      }
      if (item.type === 'candidate-pair') pairs.push(item);
      if (item.type === 'remote-inbound-rtp'
          && typeof item.roundTripTime === 'number') {
        rtcpRttMs = item.roundTripTime * 1000;
      }
    });
    const pairRttMs = candidatePairRttMs(pairs);
    const ownRttMs = pairRttMs !== null ? pairRttMs : rtcpRttMs;
    // Web 2.0: registra o caminho REAL da midia (candidato local,
    // protocolo e protocolo do relay) para diagnostico e para o
    // teto inicial da tela em relay/TCP. Sem isso, qualquer ajuste
    // de transporte e chute.
    const nominated = pairs.find((x) => x.nominated)
      || pairs.find((x) => x.state === 'succeeded');
    if (nominated) {
      const local = byId.get(nominated.localCandidateId) || {};
      state.lkTransport = {
        localType: local.candidateType || '?',
        protocol: local.protocol || '?',
        relayProtocol: local.relayProtocol || '',
        jitterBufferMs: state.lkTransport
          ? state.lkTransport.jitterBufferMs : null,
        at: Date.now()
      };
    }
    if (ownRttMs !== null) {
      updateConnectionQuality('__me', { rttMs: ownRttMs });
    }
  } catch (e) { /* stats sao opcionais */ }
  // 1.7.15: qualidade por participante tambem no servidor.
  try {
    const room = state.lkRoom;
    if (!room || !room.remoteParticipants) return;
    for (const participant of room.remoteParticipants.values()) {
      const remoteId = String(participant.identity || '');
      if (!remoteId || !participant.audioTrackPublications) continue;
      for (const pub2 of participant.audioTrackPublications.values()) {
        if (pub2.source && pub2.source !== 'microphone') continue;
        const track2 = pub2.track;
        if (!track2 || typeof track2.getRTCStatsReport !== 'function') continue;
        const report2 = await track2.getRTCStatsReport();
        if (!report2 || typeof report2.forEach !== 'function') continue;
        let jitterMs = null;
        let packetsLost = null; let packetsReceived = null;
        const pairs2 = [];
        report2.forEach((item) => {
          if (item.type === 'inbound-rtp'
              && (item.kind === 'audio' || item.mediaType === 'audio')) {
            if (typeof item.jitter === 'number') jitterMs = item.jitter * 1000;
            if (typeof item.packetsLost === 'number') packetsLost = item.packetsLost;
            if (typeof item.packetsReceived === 'number') {
              packetsReceived = item.packetsReceived;
            }
            if (typeof item.jitterBufferDelay === 'number'
                && typeof item.jitterBufferEmittedCount === 'number'
                && item.jitterBufferEmittedCount > 0) {
              const jbMs = Math.round((item.jitterBufferDelay
                / item.jitterBufferEmittedCount) * 1000);
              if (state.lkTransport) state.lkTransport.jitterBufferMs = jbMs;
              else state.lkTransport = { localType: '?', protocol: '?',
                relayProtocol: '', jitterBufferMs: jbMs, at: Date.now() };
            }
          }
          if (item.type === 'candidate-pair') pairs2.push(item);
        });
        const rttMs = candidatePairRttMs(pairs2);
        updateConnectionQuality(remoteId, {
          rttMs, jitterMs, packetsLost, packetsReceived
        });
      }
    }
  } catch (e) { /* stats sao opcionais */ }
}
function renderOwnConnectionQuality() {
  const el = $('own-connection-quality');
  if (!el) return;
  if (!state.joined) { el.hidden = true; return; }
  let quality = state.connectionQuality.get('__me');
  if (quality && Date.now() - quality.at > 15000) quality = null;
  if (!quality) {
    // P2P: usa a pior conexao com quem esta na call.
    const rank = { boa: 0, regular: 1, ruim: 2 };
    for (const [id, q] of state.connectionQuality) {
      if (id === '__me' || Date.now() - q.at > 15000) continue;
      if (!quality || rank[q.label] > rank[quality.label]) quality = q;
    }
  }
  if (!quality) { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'own-conn-quality conn-quality-' + quality.label;
  el.innerHTML = iconSvg('activity', 'ic ic-sm')
    + '<span>' + (typeof quality.rttMs === 'number'
      ? quality.rttMs + ' ms' : quality.label) + '</span>';
  el.title = 'Sua conexão: ' + quality.label
    + (typeof quality.rttMs === 'number' ? ' · ping ' + quality.rttMs + ' ms' : '')
    + (typeof quality.lossPct === 'number' ? ' · perda ' + quality.lossPct + '%' : '');
}
async function promoteLobbyToCall(group, aborted) {
  const room = state.lkRoom;
  if (!room) return false;
  const startedAt = Date.now();
  try {
    showStartStatus('Entrando na call…');
    const existingMicTrack = state.micStream && state.micStream.getAudioTracks
      ? state.micStream.getAudioTracks()[0] : null;
    if (!existingMicTrack || existingMicTrack.readyState !== 'live'
        || existingMicTrack.muted
        || (!state.muted && !existingMicTrack.enabled)) {
      state.micStream = await getMic();
    }
    if (aborted && aborted()) return false;
    if (state.lkLobbyHeartbeat) clearInterval(state.lkLobbyHeartbeat);
    state.lkLobbyHeartbeat = null;
    state.lkLobby = false;
    state.lkLobbyCode = '';
    state.transportMode = 'livekit';
    state.lkStatus = 'conectado';
    state.isHost = false;
    state.groupHostId = null;
    state.groupDiscoveryState = 'other';
    state.lkMicPublication = null;
    await ensureLiveKitMicPublication(state.micStream, 'promocao lobby');
    if (aborted && aborted()) return false;
    const remotes = room.remoteParticipants
      ? Array.from(room.remoteParticipants.values()) : [];
    for (const participant of remotes) lkScanRemoteParticipant(participant);
    finishJoin();
    sendState();
    broadcastProfile();
    broadcastGroupIdentity();
    state.lkEntryMs = Date.now() - startedAt;
    addLogMessage('Entrou na call reaproveitando a conexao da sala ('
      + state.lkEntryMs + ' ms, sem reconectar).', false);
    renderLiveKitSettingsStatus();
    return true;
  } catch (err) {
    // Promocao falhou: derruba o lobby e deixa a entrada normal
    // completa tentar (token + conexao nova) em seguida.
    addLogMessage('Reaproveitar a conexao da sala falhou ('
      + ((err && err.message) || err) + '); entrando pelo caminho completo.', true);
    try { room.disconnect(); } catch (e) {}
    if (state.lkRoom === room) lkResetState();
    state.lkConnecting = true; // entrada completa continua em curso
    state.lkLobby = false;
    state.lkLobbyCode = '';
    state.joined = false;
    return false;
  }
}
async function enterLiveKit(group, channel, callCode) {
  const cfg = liveKitConfig();
  if (!cfg.configured) return false;
  const LK = typeof window !== 'undefined' ? window.LivekitClient : null;
  if (!LK || !LK.Room) {
    throw new Error('a biblioteca do LiveKit não carregou neste PC');
  }
  if (state.lkConnecting) throw new Error('já conectando ao servidor');
  state.lkConnecting = true;
  const entrySeq = ++state.lkEntrySeq;
  const aborted = () => entrySeq !== state.lkEntrySeq;
  const roomName = liveKitRoomName(group.code);
  const profile = loadProfile();
  const identity = (profile.personId || randomSuffix(16))
    + '-' + randomSuffix(8);
  let room = null;
  try {
    // Promocao lobby -> call reaproveitando a conexao ja aberta na
    // mesma sala: sem pedir token, sem renegociar ICE/TURN. So
    // publica o microfone e assina as vozes. Se algo falhar aqui,
    // cai para a entrada normal completa abaixo.
    if (state.lkLobby && state.lkRoom && state.lkLobbyCode === group.code) {
      const promoted = await promoteLobbyToCall(group, aborted);
      if (promoted) { state.lkConnecting = false; return true; }
    }
    showStartStatus('Pedindo passe de entrada ao Worker…');
    const token = await fetchLiveKitToken(cfg, roomName, identity, state.myName);
    if (aborted()) throw Object.assign(
      new Error('entrada cancelada'), { type: 'entry-cancelled' });
    // Microfone antes de conectar: sem mic, não entra mudo sem saber.
    const existingMicTrack = state.micStream && state.micStream.getAudioTracks
      ? state.micStream.getAudioTracks()[0] : null;
    if (!existingMicTrack || existingMicTrack.readyState !== 'live'
        || existingMicTrack.muted
        || (!state.muted && !existingMicTrack.enabled)) {
      state.micStream = await getMic();
    }
    if (aborted()) throw Object.assign(
      new Error('entrada cancelada'), { type: 'entry-cancelled' });
    // 1.7.38: adaptiveStream DESLIGADO. Com ele ligado o SDK manda
    // as dimensoes do elemento (~700px no tile sem tela cheia) e
    // isso anula o setVideoQuality(HIGH): o servidor entrega a
    // camada mais proxima do tamanho do tile = 640x360, mesmo com
    // o palco pedindo HIGH. Qualidade da tela e explicita aqui
    // (HIGH no palco, MEDIUM na miniatura, unsubscribe manual de
    // quem nao assiste); dynacast continua pausando camada sem
    // espectador.
    room = new LK.Room({ adaptiveStream: false, dynacast: true });
    state.lkRoom = room;
    state.lkIdentity = identity;
    state.lkRoomName = roomName;
    state.myId = identity;
    state.isHost = false;
    state.groupHostId = null;
    state.groupDiscoveryState = 'other';
    const RE = LK.RoomEvent;
    room.on(RE.ParticipantConnected, (participant) => {
      lkScanRemoteParticipant(participant);
      // Quem chegou recebe meu estado/perfil/identidade/histórico.
      setTimeout(() => {
        if (state.transportMode !== 'livekit' || !state.joined) return;
        const id = String(participant.identity || '');
        // Revarre trilhas ja assinadas (assinatura pode ter chegado
        // antes do joined e ficado pendente).
        lkScanRemoteParticipant(participant);
        flushPendingRemoteVoice();
        sendState();
        if (id) {
          sendProfileTo(id);
          sendGroupIdentityTo(id);
          sendChatHistoryTo(id);
          publishMemberRoster(id);
          requestMemberRoster(id);
        }
      }, 400);
      renderParticipants();
    });
    room.on(RE.ParticipantDisconnected, (participant) => {
      const id = String((participant && participant.identity) || '');
      if (id && id !== state.myId) removeParticipant(id, true);
      state.lkScreenPubs.delete(id);
      state.lkRemoteScreenTracks.delete(id);
      renderParticipants();
    });
    room.on(RE.TrackPublished, lkHandleTrackPublished);
    room.on(RE.TrackUnpublished, lkHandleTrackUnpublished);
    room.on(RE.TrackSubscribed, lkHandleTrackSubscribed);
    room.on(RE.TrackUnsubscribed, (track, publication, participant) => {
      if (!participant || !participant.identity) return;
      const identity2 = String(participant.identity);
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        state.lkPendingVoice.delete(identity2);
        const audio = document.querySelector(
          'audio[data-voice-for="' + CSS.escape(identity2) + '"]');
        if (audio) { audio.srcObject = null; audio.remove(); }
      }
      if (publication
          && publication.source === LK.Track.Source.ScreenShare) {
        const tracks = state.lkRemoteScreenTracks.get(identity2) || {};
        delete tracks.video;
        state.lkRemoteScreenTracks.set(identity2, tracks);
      }
    });
    room.on(RE.DataReceived, lkHandleDataBytes);
    room.on(RE.ActiveSpeakersChanged, (speakers) => {
      state.lkSpeakingIds = new Set((speakers || [])
        .map((sp) => String(sp.identity || '')));
      for (const [id, p] of state.participants) {
        const speaking = p.inCall !== false && state.lkSpeakingIds.has(id);
        state.remoteAudioLevel.set(id, speaking ? 0.5 : 0);
        if (speaking) p.lastMediaAt = Date.now();
      }
    });
    room.on(RE.TrackMuted, (publication, participant) => {
      if (!participant || !participant.identity) return;
      const id = String(participant.identity);
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        const p = state.participants.get(id);
        if (p) { p.muted = true; renderParticipants(); }
      }
    });
    room.on(RE.TrackUnmuted, (publication, participant) => {
      if (!participant || !participant.identity) return;
      const id = String(participant.identity);
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        const p = state.participants.get(id);
        if (p) { p.muted = false; renderParticipants(); }
      }
    });
    room.on(RE.Reconnecting, () => {
      addLogMessage('Modo servidor (LiveKit): conexão caiu, '
        + 'tentando reconectar sozinho…', true);
      showBanner('Conexão com o servidor caiu. Reconectando…');
    });
    room.on(RE.Reconnected, () => {
      addLogMessage('Modo servidor (LiveKit): reconectado.', false);
      showBanner('');
      broadcastCallClaim();
      sendState();
      broadcastProfile();
    });
    room.on(RE.Disconnected, () => {
      if (state.transportMode !== 'livekit' || state.leaving
          || !state.joined) return;
      addLogMessage('Modo servidor (LiveKit): desconectado do '
        + 'servidor. Saindo da sessão para você poder entrar de novo '
        + '(se o servidor continuar fora, entra pelo modo direto).', true);
      showBanner('Desconectado do servidor (LiveKit). Clique em '
        + 'Entrar na call para tentar de novo.');
      leaveCall();
    });
    showStartStatus('Conectando ao servidor (LiveKit)…');
    await Promise.race([
      room.connect(cfg.livekitUrl, token, { autoSubscribe: false }),
      new Promise((resolve, reject) => setTimeout(
        () => reject(new Error('o servidor demorou demais para responder')),
        20000))
    ]);
    if (aborted()) throw Object.assign(
      new Error('entrada cancelada'), { type: 'entry-cancelled' });
    state.transportMode = 'livekit';
    state.lkStatus = 'conectado';
    // Publica o microfone (trilha exata do Call do Rato, com dispositivo
    // e volume escolhidos). Mutado entra mutado.
    state.lkMicPublication = null;
    await ensureLiveKitMicPublication(state.micStream, 'entrada na call');
    if (aborted()) throw Object.assign(
      new Error('entrada cancelada'), { type: 'entry-cancelled' });
    // Quem já estava na sala.
    const remotes = room.remoteParticipants
      ? Array.from(room.remoteParticipants.values()) : [];
    for (const participant of remotes) lkScanRemoteParticipant(participant);
    finishJoin();
    // Presença/perfil/identidade para quem já está dentro.
    sendState();
    broadcastProfile();
    broadcastGroupIdentity();
    addLogMessage('Modo servidor (LiveKit): conectado à sala '
      + roomName + ' com ' + remotes.length
      + ' pessoa(s) já dentro. Voz e tela passam pelo servidor; '
      + 'o modo direto (P2P) não está em uso nesta entrada.', false);
    renderLiveKitSettingsStatus();
    state.lkConnecting = false;
    return true;
  } catch (err) {
    state.lkConnecting = false;
    if (room) { try { room.disconnect(); } catch (e) {} }
    if (state.lkRoom === room) state.lkRoom = null;
    state.transportMode = 'p2p';
    throw err;
  }
}

/* Presenca na sala fora da call (1.7.18): com o app aberto e o modo
   servidor configurado, o desktop conecta na MESMA sala LiveKit do
   convite (mesma derivacao do mobile), sem publicar microfone, e
   anuncia presenca inCall=false + perfil + roster. Assim o celular
   ve quem esta no PC mesmo fora da call, e o PC ve quem esta na
   sala pelo celular. Entrar na call troca para a conexao da call
   (microfone publicado, inCall=true); sair volta para a sala. */
function scheduleLiveKitLobby(delayMs) {
  clearTimeout(state.lkLobbyTimer);
  state.lkLobbyTimer = setTimeout(() => {
    const group = selectedGroup();
    if (group) connectLiveKitLobby(group).catch(() => {});
  }, delayMs == null ? 600 : delayMs);
}
function stopLiveKitLobby() {
  clearTimeout(state.lkLobbyTimer);
  if (state.lkLobbyHeartbeat) clearInterval(state.lkLobbyHeartbeat);
  state.lkLobbyHeartbeat = null;
  if (!state.lkLobby) return;
  state.lkLobby = false;
  state.lkLobbyCode = '';
  lkResetState();
  state.participants.clear();
  state.soundPresence.clear();
  renderParticipants();
}
async function connectLiveKitLobby(group) {
  const cfg = liveKitConfig();
  if (!cfg.configured || !group || !group.code) return false;
  if (state.joined || state.enteringGroupCode || state.leaving
      || state.lkConnecting) return false;
  if (state.lkLobby && state.lkLobbyCode === group.code && state.lkRoom) {
    return true;
  }
  if (state.lkLobby) stopLiveKitLobby();
  const LK = typeof window !== 'undefined' ? window.LivekitClient : null;
  if (!LK || !LK.Room) return false;
  const profile = loadProfile();
  const name = profile.displayName || state.myName || '';
  if (!name) return false;
  state.lkConnecting = true;
  const roomName = liveKitRoomName(group.code);
  const identity = (profile.personId || randomSuffix(16))
    + '-' + randomSuffix(8);
  let room = null;
  try {
    const token = await fetchLiveKitToken(cfg, roomName, identity, name);
    if (state.joined || state.enteringGroupCode || state.leaving) {
      state.lkConnecting = false;
      return false;
    }
    // 1.7.38: adaptiveStream DESLIGADO. Com ele ligado o SDK manda
    // as dimensoes do elemento (~700px no tile sem tela cheia) e
    // isso anula o setVideoQuality(HIGH): o servidor entrega a
    // camada mais proxima do tamanho do tile = 640x360, mesmo com
    // o palco pedindo HIGH. Qualidade da tela e explicita aqui
    // (HIGH no palco, MEDIUM na miniatura, unsubscribe manual de
    // quem nao assiste); dynacast continua pausando camada sem
    // espectador.
    room = new LK.Room({ adaptiveStream: false, dynacast: true });
    state.lkRoom = room;
    state.lkIdentity = identity;
    state.lkRoomName = roomName;
    state.myId = identity;
    state.myName = name;
    state.entryMode = 'group';
    state.roomCode = group.code;
    state.groupName = SALA_GERAL_NAME;
    state.voiceChannelId = 'geral';
    state.voiceChannelName = 'Geral';
    const RE = LK.RoomEvent;
    room.on(RE.ParticipantConnected, (participant) => {
      lkScanRemoteParticipant(participant);
      setTimeout(() => {
        if (!state.lkLobby && !state.joined) return;
        const id = String(participant.identity || '');
        lkScanRemoteParticipant(participant);
        flushPendingRemoteVoice();
        sendState();
        if (id) {
          sendProfileTo(id);
          requestProfileIfMissing(id);
          sendGroupIdentityTo(id);
          publishMemberRoster(id);
          requestMemberRoster(id);
          sendTo(id, { type: 'chat-history-request' });
        }
      }, 400);
      renderParticipants();
    });
    room.on(RE.ParticipantDisconnected, (participant) => {
      const id = String((participant && participant.identity) || '');
      if (id && id !== state.myId) removeParticipant(id, true);
      state.lkScreenPubs.delete(id);
      state.lkRemoteScreenTracks.delete(id);
      renderParticipants();
    });
    room.on(RE.TrackPublished, lkHandleTrackPublished);
    room.on(RE.TrackUnpublished, lkHandleTrackUnpublished);
    room.on(RE.TrackSubscribed, lkHandleTrackSubscribed);
    room.on(RE.TrackUnsubscribed, (track, publication, participant) => {
      if (!participant || !participant.identity) return;
      const identity2 = String(participant.identity);
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        state.lkPendingVoice.delete(identity2);
        const audio = document.querySelector(
          'audio[data-voice-for="' + CSS.escape(identity2) + '"]');
        if (audio) { audio.srcObject = null; audio.remove(); }
      }
      if (publication
          && publication.source === LK.Track.Source.ScreenShare) {
        const tracks = state.lkRemoteScreenTracks.get(identity2) || {};
        delete tracks.video;
        state.lkRemoteScreenTracks.set(identity2, tracks);
      }
    });
    room.on(RE.DataReceived, lkHandleDataBytes);
    room.on(RE.ActiveSpeakersChanged, (speakers) => {
      state.lkSpeakingIds = new Set((speakers || [])
        .map((sp) => String(sp.identity || '')));
      for (const [id, part] of state.participants) {
        const speaking = part.inCall !== false && state.lkSpeakingIds.has(id);
        state.remoteAudioLevel.set(id, speaking ? 0.5 : 0);
        if (speaking) part.lastMediaAt = Date.now();
      }
    });
    room.on(RE.TrackMuted, (publication, participant) => {
      if (!participant || !participant.identity) return;
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        const part = state.participants.get(String(participant.identity));
        if (part) { part.muted = true; renderParticipants(); }
      }
    });
    room.on(RE.TrackUnmuted, (publication, participant) => {
      if (!participant || !participant.identity) return;
      if (publication
          && publication.source === LK.Track.Source.Microphone) {
        const part = state.participants.get(String(participant.identity));
        if (part) { part.muted = false; renderParticipants(); }
      }
    });
    room.on(RE.Reconnecting, () => {
      if (!state.joined) return;
      addLogMessage('Modo servidor (LiveKit): conexão caiu, '
        + 'tentando reconectar sozinho…', true);
      showBanner('Conexão com o servidor caiu. Reconectando…');
    });
    room.on(RE.Reconnected, () => {
      if (!state.lkLobby && !state.joined) return;
      addLogMessage('Modo servidor (LiveKit): reconectado.', false);
      showBanner('');
      broadcastCallClaim();
      sendState();
      broadcastProfile();
      state.rosterSentHash = '';
      publishMemberRoster();
      requestMemberRoster();
    });
    room.on(RE.Disconnected, () => {
      if (state.lkRoom !== room) return;
      if (!state.lkLobby) {
        // Conexao promovida para a call caiu de vez.
        if (state.transportMode !== 'livekit' || state.leaving
            || !state.joined) return;
        addLogMessage('Modo servidor (LiveKit): desconectado do '
          + 'servidor. Saindo da sessão para você poder entrar de novo.', true);
        showBanner('Desconectado do servidor (LiveKit). Clique em '
          + 'Entrar na call para tentar de novo.');
        leaveCall();
        return;
      }
      state.lkLobby = false;
      state.lkLobbyCode = '';
      if (state.lkLobbyHeartbeat) clearInterval(state.lkLobbyHeartbeat);
      state.lkLobbyHeartbeat = null;
      lkResetState();
      state.participants.clear();
      renderParticipants();
      scheduleLiveKitLobby(15000);
    });
    await Promise.race([
      room.connect(cfg.livekitUrl, token, { autoSubscribe: false }),
      new Promise((resolve, reject) => setTimeout(
        () => reject(new Error('lobby timeout')), 20000))
    ]);
    if (state.joined || state.enteringGroupCode || state.leaving) {
      try { room.disconnect(); } catch (e) {}
      state.lkConnecting = false;
      return false;
    }
    state.transportMode = 'livekit';
    state.lkStatus = 'na sala';
    state.lkLobby = true;
    state.lkLobbyCode = group.code;
    const remotes = room.remoteParticipants
      ? Array.from(room.remoteParticipants.values()) : [];
    for (const participant of remotes) lkScanRemoteParticipant(participant);
    sendState();
    broadcastProfile();
    // Fora da call a foto de quem esta dentro vem do perfil: pede
    // para quem ainda nao mandou (sem depender do hash da presenca).
    for (const participant of remotes) {
      requestProfileIfMissing(String(participant.identity || ''));
    }
    broadcastGroupIdentity();
    state.rosterSentHash = '';
    publishMemberRoster();
    requestMemberRoster();
    if (state.lkLobbyHeartbeat) clearInterval(state.lkLobbyHeartbeat);
    state.lkLobbyHeartbeat = setInterval(() => {
      if (!state.lkLobby) return;
      sendState();
      publishMemberRoster();
      for (const id of state.participants.keys()) {
        requestProfileIfMissing(id);
      }
    }, 20000);
    renderParticipants();
    state.lkConnecting = false;
    return true;
  } catch (err) {
    state.lkConnecting = false;
    if (room) { try { room.disconnect(); } catch (e) {} }
    if (state.lkRoom === room) lkResetState();
    state.lkLobby = false;
    state.lkLobbyCode = '';
    scheduleLiveKitLobby(20000);
    return false;
  }
}

function announceShareStart(remoteId) {
  const msg = presencePayload('share-start');
  if (remoteId) sendTo(remoteId, msg);
  else broadcast(msg);
}
function announceShareStop(sessionId) {
  state.stateSeq += 1;
  broadcast({
    type: 'share-stop', name: state.myName, muted: state.muted,
    sharing: false, shareSessionId: sessionId || null, stateSeq: state.stateSeq
  });
}
function entryWatchdogLog(text, isError) {
  if (Date.now() - state.entryWatchdogLogAt < 60000) return;
  state.entryWatchdogLogAt = Date.now();
  addLogMessage(text, !!isError);
}
// Vigia das entradas: registro morto no broker (host caiu, sessão
// velha presa, peer desconectado) não pode fechar o grupo para quem
// quer entrar enquanto a call continua dentro. Quem está dentro
// verifica e repara: limpa registro morto, reivindica a entrada
// principal (eleição), mantém alternativas e varre slots reversos.
function repairEntryRegistrations() {
  if (serverModeBlocksP2p()) return;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  const now = Date.now();
  if (state.discoveryPeer && state.discoveryPeer.open === false
      && !state.discoveryPeer.destroyed
      && !state.discoveryPeer.disconnected) {
    // Registro da entrada principal não está aberto no broker
    // (sessão velha presa): descarta e reivindica de novo.
    entryTimelineLog('entrada principal com registro não aberto; '
      + 'descartando e reivindicando');
    try { destroyPeer(state.discoveryPeer); } catch (e) {}
    state.discoveryPeer = null;
    state.groupDiscoveryState = 'unknown';
    if (state.groupHostId === state.myId) state.groupHostId = null;
    scheduleGroupDiscoveryClaim();
  } else if (state.discoveryPeer && state.discoveryPeer.destroyed) {
    state.discoveryPeer = null;
    state.groupDiscoveryState = 'unknown';
    entryWatchdogLog('Entrada principal da sala caiu; reabrindo '
      + 'automaticamente para quem quiser entrar.', true);
    scheduleGroupDiscoveryClaim();
  } else if (state.discoveryPeer && state.discoveryPeer.disconnected) {
    try { state.discoveryPeer.reconnect(); } catch (e) {}
  }
  for (const [slot, peer] of Array.from(state.entryPeers.entries())) {
    if (peer.destroyed) {
      state.entryPeers.delete(slot);
      state.entrySlotNextTryAt.delete(slot);
      entryWatchdogLog('Entrada alternativa da sala caiu; '
        + 'reivindicando outra.', true);
    } else if (peer.disconnected) {
      entryTimelineLog('entrada alternativa ' + slot
        + ' desconectou do broker; reconectando');
      try { peer.reconnect(); } catch (e) {}
    } else if (peer.open === false) {
      state.entryPeers.delete(slot);
      state.entrySlotNextTryAt.delete(slot);
      entryTimelineLog('entrada alternativa ' + slot
        + ' com registro não aberto; reivindicando outra');
      try { destroyPeer(peer); } catch (e) {}
    }
  }
  if (state.peer && state.peer.destroyed && !state.peerRepairing
      && state.myId) {
    state.peerRepairing = true;
    entryWatchdogLog('Minha conexão de sinalização caiu; '
      + 'recriando para a entrada da sala continuar aberta.', true);
    createPeer(state.myId).then((peer) => {
      state.peerRepairing = false;
      if (!state.joined || state.leaving) {
        try { destroyPeer(peer); } catch (e) {}
        return;
      }
      state.peer = peer;
      setupPeerEvents(peer);
      maintainEntrySlots();
      maybeScanJoinSlots();
    }).catch(() => { state.peerRepairing = false; });
  } else if (state.peer && state.peer.disconnected) {
    try { state.peer.reconnect(); } catch (e) {}
  }
  // Quem segurava a entrada sumiu da lista: eleição de novo.
  if (state.groupHostId && state.groupHostId !== state.myId
      && !state.participants.has(state.groupHostId)
      && !state.discoveryPeer) {
    state.groupHostId = null;
    state.groupDiscoveryState = 'unknown';
    scheduleGroupDiscoveryClaim();
  }
  // Auto-sonda da entrada principal: se ela deveria existir (alguém
  // anunciou que segura) mas o broker diz que não existe, o registro
  // morreu — limpa e reivindica. Timeout/bloqueio não reivindica:
  // alternativas + entrada reversa cobrem quem chega.
  const iHoldEntry = !!state.discoveryPeer
    || (state.isHost && state.myId === hostPeerId(currentCallCode()));
  const entryShouldExist = !!state.groupHostId
    || Array.from(state.participants.values()).some((p) => p.isHost)
    || iHoldEntry;
  // 1.4.3: auto-sonda também de quem segura a entrada (registro
  // velho preso no broker parecia aberto aqui dentro, mas quem
  // chegava não achava ninguém) e a cada 20s, não 45s.
  if (entryShouldExist && state.peer
      && !state.peer.destroyed && !state.entryProbeFail
      && state.myId !== hostPeerId(currentCallCode())
      && now - state.entrySelfProbeAt > 20000) {
    state.entrySelfProbeAt = now;
    const targetId = hostPeerId(currentCallCode());
    let done = false;
    const finishProbe = (kind) => {
      if (done) return;
      done = true;
      if (state.entryProbeFail === finishProbe) state.entryProbeFail = null;
      try { if (conn) conn.close(); } catch (e) {}
      if (kind === 'peer-unavailable' && state.joined && !state.leaving) {
        entryWatchdogLog('Entrada principal da sala não responde no '
          + 'servidor; reabrindo automaticamente. Entradas alternativas '
          + 'e reversa continuam aceitando quem chega.', true);
        entryTimelineLog('auto-sonda: entrada principal não existe no '
          + 'broker (registro morto); reparando');
        if (state.discoveryPeer) {
          try { destroyPeer(state.discoveryPeer); } catch (e) {}
          state.discoveryPeer = null;
        }
        state.groupHostId = null;
        state.groupDiscoveryState = 'unknown';
        for (const p of state.participants.values()) p.isHost = false;
        scheduleGroupDiscoveryClaim();
        maintainEntrySlots();
      }
    };
    state.entryProbeFail = finishProbe;
    let conn = null;
    try {
      conn = state.peer.connect(targetId, {
        reliable: true,
        metadata: { calltela: 'roster-probe', appVersion: ownAppVersion() }
      });
    } catch (e) { finishProbe('connect-failed'); return; }
    conn.on('open', () => {
      try {
        conn.send({ type: 'roster-probe', probeId: 'self-check',
          appVersion: ownAppVersion() });
      } catch (e) { finishProbe('send-failed'); }
    });
    conn.on('data', (msg) => {
      if (msg && (msg.type === 'roster'
          || msg.type === 'roster-probe-error')) finishProbe('ok');
    });
    conn.on('error', () => {});
    setTimeout(() => finishProbe('timeout'), 4000);
  }
}
// Heartbeat de presença: mesmo se um share-stop se perder, o estado
// sincronizado (transmitindo ou não + sessão) corrige tiles presos.
setInterval(() => {
  if (state.joined && !state.leaving) {
    sendState();
    // Vigia da entrada do grupo: se quem abriu/reabriu sumiu e ninguém
    // confirmou a entrada, agenda a reivindicação (eleição determinística
    // em scheduleGroupDiscoveryClaim). Cobre leave perdido e claim falho.
    if (state.transportMode !== 'livekit'
        && state.entryMode === 'group' && !state.discoveryPeer
        && !state.groupClaiming && !state.groupClaimTimer
        && !state.groupHostId
        && !(state.isHost && state.myId === hostPeerId(currentCallCode()))) {
      scheduleGroupDiscoveryClaim();
    }
    // Entradas alternativas: quem está dentro ajuda o próximo a entrar.
    if (state.transportMode !== 'livekit' && !serverModeBlocksP2p()
        && state.entryMode === 'group') {
      repairEntryRegistrations();
      maintainEntrySlots();
      maybeScanJoinSlots();
    }
    // Reparo da malha de dados: participante conhecido sem conexão de
    // dados aberta (caiu a iniciada por ele) recebe uma nova iniciada
    // por mim — exceto se já aprendi que o sentido bom é o dele.
    for (const remoteId of state.transportMode === 'livekit'
      ? [] : state.participants.keys()) {
      const conn = state.dataConns.get(remoteId);
      if ((!conn || !conn.open)
          && state.dataInitiatorPref.get(remoteId) !== 'remote') {
        connectDataTo(remoteId, { reverseJoin: true });
      }
    }
  }
}, 5000);

function touchParticipant(remoteId) {
  const p = state.participants.get(remoteId);
  if (p) p.lastSeenAt = Date.now();
}

// Fantasma de sessão anterior (saiu e voltou, leave se perdeu, PC fechou
// sem avisar): sem heartbeat/dados nem mídia por ~15s, sai da lista —
// junto com voz/tela/tiles — e o anfitrião avisa todo mundo.
const PARTICIPANT_STALE_MS = 15000;
setInterval(() => {
  if (!state.joined || state.leaving) return;
  evictStaleParticipants(Date.now());
}, 3000);

/* ---------------- palco de transmissões ---------------- */


function streamVolumeKey(ownerId) {
  const p = state.participants.get(ownerId);
  const profile = (p && p.profile) || {};
  if (profile.personId) return 'person:' + profile.personId;
  if (profile.handle) return 'handle:' + profile.handle;
  const share = state.shares.get(ownerId);
  const name = (p && p.name) || (share && share.name) || ownerId;
  return 'name:' + String(name || '').trim().toLowerCase();
}
function getStreamVolume(ownerId) {
  const saved = loadSettings().streamVolumes[streamVolumeKey(ownerId)] || {};
  const volume = Number(saved.volume);
  return {
    volume: Number.isFinite(volume)
      ? Math.min(150, Math.max(0, volume)) : 100,
    muted: saved.muted === true
  };
}
function isWatchingShare(ownerId) {
  const share = state.shares.get(ownerId);
  return !!share && (share.local || state.watchingShareIds.has(ownerId));
}
function applyStreamVolumeToVideo(ownerId, video) {
  const share = state.shares.get(ownerId);
  if (!video || (share && share.local)) return;
  const pref = getStreamVolume(ownerId);
  const watching = isWatchingShare(ownerId);
  video.muted = state.deafened || !watching || pref.muted
    || !!(share && share.audioMutedFallback);
  video.volume = Math.min(1, pref.volume / 100);
  // Acima de 100%: ganho WebAudio no elemento (criado no gesto do
  // slider). Se falhar, fica em 100% no elemento.
  if (pref.volume > 100 && watching && !video.muted) {
    try {
      if (!state.audioCtx) {
        state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
      if (!video._calltelaGain) {
        const source = state.audioCtx.createMediaElementSource(video);
        const gain = state.audioCtx.createGain();
        source.connect(gain);
        gain.connect(state.audioCtx.destination);
        video._calltelaGain = gain;
        video.volume = 1;
      }
      video._calltelaGain.gain.value = pref.volume / 100;
    } catch (e) { video.volume = 1; }
  } else if (video._calltelaGain) {
    try { video._calltelaGain.gain.value = Math.min(1, pref.volume / 100); } catch (e) {}
  }
}
/* ---- 1.7.15: volume por pessoa + silenciar so para voce ---- */
function userVolumeKey(person) {
  if (person && person.id && state.participants.has(person.id)) {
    return streamVolumeKey(person.id);
  }
  const p = person || {};
  if (p.personId) return 'person:' + p.personId;
  if (p.handle) return 'handle:' + p.handle;
  return 'name:' + String(p.displayName || p.name || '').trim().toLowerCase();
}
function userVolumeCandidateKeys(person) {
  const keys = [userVolumeKey(person)];
  const p = person || {};
  if (p.personId) keys.push('person:' + p.personId);
  if (p.handle) keys.push('handle:' + p.handle);
  const name = String(p.displayName || p.name || '').trim().toLowerCase();
  if (name) keys.push('name:' + name);
  return Array.from(new Set(keys));
}
function duplicateSamePersonPresent(person) {
  if (!person || !person.id) return false;
  for (const p of state.participants.values()) {
    if (p.id === person.id || p.inCall === false) continue;
    if (samePersonForDisplay(participantPerson(p), person)) return true;
  }
  return false;
}
function getUserVolume(person) {
  const volumes = loadSettings().userVolumes;
  // Dois aparelhos da mesma pessoa na call: mute/volume salvo por
  // pessoa (ex.: mutou o celular pelo eco) NAO atinge a trilha
  // audivel do outro aparelho; so vale o ajuste deste aparelho.
  if (duplicateSamePersonPresent(person)) {
    const ownEntry = volumes['id:' + person.id];
    if (!ownEntry || typeof ownEntry !== 'object') {
      return { volume: 1, muted: false };
    }
    const ownVolume = Number(ownEntry.volume);
    return {
      volume: Number.isFinite(ownVolume)
        ? Math.min(2, Math.max(0, ownVolume)) : 1,
      muted: ownEntry.muted === true
    };
  }
  let entry = null;
  for (const key of userVolumeCandidateKeys(person)) {
    if (volumes[key] && typeof volumes[key] === 'object') {
      entry = volumes[key];
      break;
    }
  }
  if (!entry || typeof entry !== 'object') return { volume: 1, muted: false };
  const volume = Number(entry.volume);
  return {
    volume: Number.isFinite(volume) ? Math.min(2, Math.max(0, volume)) : 1,
    muted: entry.muted === true
  };
}
function isLocallyMuted(person) { return getUserVolume(person).muted; }
function setUserVolume(person, patch) {
  const settings = loadSettings();
  if (patch && patch.reset) {
    for (const key of userVolumeCandidateKeys(person)) {
      delete settings.userVolumes[key];
    }
    if (person && person.id) delete settings.userVolumes['id:' + person.id];
    saveSettings(settings);
    if (person && person.id) applyRemoteVoiceVolume(person.id);
    renderParticipants();
    return { volume: 1, muted: false };
  }
  const current = getUserVolume(person);
  const next = {
    volume: patch && typeof patch.volume === 'number'
      ? Math.min(2, Math.max(0, patch.volume)) : current.volume,
    muted: patch && typeof patch.muted === 'boolean' ? patch.muted : current.muted
  };
  const storageKey = duplicateSamePersonPresent(person)
    ? 'id:' + person.id : userVolumeKey(person);
  settings.userVolumes[storageKey] = next;
  saveSettings(settings);
  if (person && person.id) applyRemoteVoiceVolume(person.id);
  renderParticipants();
  return next;
}
function applyRemoteVoiceVolume(remoteId) {
  if (!remoteId) return;
  const settings = loadSettings();
  const p = state.participants.get(remoteId);
  const person = p ? participantPerson(p) : { id: remoteId, name: remoteId };
  const own = getUserVolume(person);
  const effective = state.deafened || own.muted
    ? 0 : settings.speakerVolume * own.volume;
  document.querySelectorAll('audio[data-voice-for="' + CSS.escape(remoteId) + '"]')
    .forEach((el) => {
      el.muted = effective <= 0;
      el.volume = Math.min(1, Math.max(0, effective));
      // Acima de 100%: ganho WebAudio no elemento (padrao da live).
      if (effective > 1 && !el.muted) {
        try {
          if (!state.audioCtx) {
            state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
          }
          if (state.audioCtx.state === 'suspended') {
            state.audioCtx.resume().catch(() => {});
          }
          // 1.7.30: rotear pelo WebAudio com contexto suspenso deixa
          // a pessoa muda neste aparelho. Sem contexto rodando, fica
          // no volume do elemento (teto 100%) ate um gesto liberar.
          if (state.audioCtx.state !== 'running' && !el._calltelaGain) {
            el.volume = 1;
            return;
          }
          if (!el._calltelaGain) {
            const source = state.audioCtx.createMediaElementSource(el);
            const gain = state.audioCtx.createGain();
            source.connect(gain);
            gain.connect(state.audioCtx.destination);
            el._calltelaGain = gain;
          }
          el._calltelaGain.gain.value = effective;
          el.volume = 1;
        } catch (e) { el.volume = 1; }
      } else if (el._calltelaGain) {
        try { el._calltelaGain.gain.value = Math.max(0, effective); } catch (e) {}
        el.volume = 1;
      }
    });
}
function userVolumeControls(person) {
  const wrap = document.createElement('div');
  wrap.className = 'user-volume-controls';
  const label = document.createElement('div');
  label.className = 'user-volume-label';
  const current = getUserVolume(person);
  label.textContent = 'Volume desta pessoa (só para você): '
    + Math.round(current.volume * 100) + '%';
  const slider = document.createElement('input');
  slider.type = 'range'; slider.min = '0'; slider.max = '200';
  slider.value = String(Math.round(current.volume * 100));
  slider.setAttribute('aria-label',
    'Volume de ' + (person.displayName || person.name));
  slider.addEventListener('input', () => {
    const next = setUserVolume(person, { volume: Number(slider.value) / 100 });
    label.textContent = 'Volume desta pessoa (só para você): '
      + Math.round(next.volume * 100) + '%';
  });
  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  const paintMute = (muted) => {
    muteBtn.className = 'btn btn-small' + (muted ? ' btn-danger' : '');
    muteBtn.innerHTML = iconSvg(muted ? 'volume-x' : 'mic-off', 'ic ic-sm')
      + '<span>' + (muted ? 'Ouvir de novo' : 'Silenciar só para mim') + '</span>';
  };
  paintMute(current.muted);
  muteBtn.addEventListener('click', () => {
    paintMute(setUserVolume(person,
      { muted: !getUserVolume(person).muted }).muted);
  });
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'btn btn-small user-volume-reset';
  resetBtn.textContent = 'Voltar ao normal (100%)';
  resetBtn.title = 'Apaga o volume/mute salvo desta pessoa neste aparelho';
  resetBtn.addEventListener('click', () => {
    setUserVolume(person, { reset: true });
    slider.value = '100';
    label.textContent = 'Volume desta pessoa (só para você): 100%';
    paintMute(false);
  });
  wrap.appendChild(label); wrap.appendChild(slider);
  wrap.appendChild(muteBtn); wrap.appendChild(resetBtn);
  return wrap;
}
function showUserVolumeMenu(person, event) {
  closeUserVolumeMenu();
  const menu = document.createElement('div');
  menu.id = 'user-volume-menu';
  menu.className = 'user-volume-menu';
  const title = document.createElement('div');
  title.className = 'user-volume-menu-title';
  title.textContent = person.displayName || person.name;
  menu.appendChild(title);
  menu.appendChild(userVolumeControls(person));
  const profileBtn = document.createElement('button');
  profileBtn.type = 'button'; profileBtn.className = 'btn btn-small';
  profileBtn.textContent = 'Ver perfil';
  profileBtn.addEventListener('click', () => {
    closeUserVolumeMenu(); showProfileCard(person, false);
  });
  menu.appendChild(profileBtn);
  document.body.appendChild(menu);
  const x = event && typeof event.clientX === 'number' ? event.clientX : 120;
  const y = event && typeof event.clientY === 'number' ? event.clientY : 120;
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - 280)) + 'px';
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - 240)) + 'px';
  setTimeout(() => {
    document.addEventListener('click', closeUserVolumeMenuOnOutside);
  }, 0);
}
function closeUserVolumeMenuOnOutside(e) {
  const menu = $('user-volume-menu');
  if (menu && e && e.target && menu.contains && menu.contains(e.target)) return;
  closeUserVolumeMenu();
}
function closeUserVolumeMenu() {
  const menu = $('user-volume-menu');
  if (menu && menu.remove) menu.remove();
  document.removeEventListener('click', closeUserVolumeMenuOnOutside);
}
function setStreamVolume(ownerId, volume, muted) {
  const key = streamVolumeKey(ownerId);
  const current = getStreamVolume(ownerId);
  const next = {
    volume: volume === null || volume === undefined
      ? current.volume
      : Math.min(150, Math.max(0, Number(volume) || 0)),
    muted: muted === null || muted === undefined ? current.muted : !!muted
  };
  loadSettings().streamVolumes[key] = next;
  saveSettings();
  document.querySelectorAll(
    '.share-tile[data-owner-id="' + CSS.escape(ownerId) + '"] video'
  ).forEach((video) => applyStreamVolumeToVideo(ownerId, video));
  return next;
}
function watchShare(ownerId) {
  const share = state.shares.get(ownerId);
  if (!share) return false;
  state.watchingShareIds.add(ownerId);
  if (state.transportMode === 'livekit' && !share.local) {
    lkSetScreenSubscribed(ownerId, true);
  }
  state.focusedShareId = ownerId;
  share.audioMutedFallback = false;
  renderStage();
  broadcastWatchState();
  return true;
}
function unwatchShare(ownerId) {
  state.watchingShareIds.delete(ownerId);
  if (state.transportMode === 'livekit') lkSetScreenSubscribed(ownerId, false);
  if (state.cssFullscreenOwnerId === ownerId) exitCssFullscreen();
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
    state.fullscreenMode = null;
  }
  if (state.focusedShareId === ownerId) {
    const next = Array.from(state.watchingShareIds)
      .find((id) => state.shares.has(id));
    const local = Array.from(state.shares.entries())
      .find((entry) => entry[1].local);
    state.focusedShareId = next || (local ? local[0] : null);
  }
  renderStage();
  broadcastWatchState();
}
function maybeAutoWatchShare(ownerId, share) {
  if (!share) return;
  if (share.local || loadSettings().autoOpenShare) {
    const added = !state.watchingShareIds.has(ownerId);
    state.watchingShareIds.add(ownerId);
    if (added && !share.local) setTimeout(broadcastWatchState, 0);
    // 1.7.33: a propria tela NAO rouba o palco de volta a cada
    // renderizacao. Antes, clicar na live de outra pessoa com a
    // minha aberta nao abria: watchShare focava a outra e o
    // renderStage seguinte devolvia o foco para "Sua tela".
    // Foco automatico so quando ninguem esta no palco; comecar a
    // transmitir foca a minha tela explicitamente no startShare.
    if (!state.focusedShareId) state.focusedShareId = ownerId;
  }
}
function setAutoOpenShare(enabled) {
  loadSettings().autoOpenShare = !!enabled;
  saveSettings();
  if (enabled) {
    for (const [ownerId, share] of state.shares) {
      if (!share.local) state.watchingShareIds.add(ownerId);
    }
    if (!state.focusedShareId && state.shares.size) {
      state.focusedShareId = state.shares.keys().next().value;
    }
  }
  renderStage();
  addLogMessage('Abrir transmissão automaticamente: '
    + (enabled ? 'ligado.' : 'desligado (clique no quadrado da live para assistir).'),
  false);
}

function renderStage() {
  const hasShares = state.shares.size > 0;
  // 1.7.25: sem transmissão, o palco mostra a grade de quem está na
  // call; com live, a transmissão tem prioridade e a grade some.
  $('stage-area').hidden = !hasShares;
  $('stage').hidden = !hasShares;
  renderCallStageGrid();
  document.body.classList.toggle('has-shares', hasShares);
  if (!hasShares) {
    state.focusedShareId = null;
    if (state.cssFullscreenOwnerId) exitCssFullscreen();
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      state.fullscreenMode = null;
    }
    return;
  }
  // Clique para assistir: transmissão remota nova fica só no
  // quadrado (miniatura muda) até clicar. Própria tela e modo
  // automático abrem no palco.
  for (const [ownerId, share] of state.shares) maybeAutoWatchShare(ownerId, share);
  if (!state.focusedShareId || !state.shares.has(state.focusedShareId)
      || !isWatchingShare(state.focusedShareId)) {
    const watched = Array.from(state.shares.keys())
      .find((id) => isWatchingShare(id));
    state.focusedShareId = watched || null;
  }
  const focusedBox = $('focused-share');
  const thumbsBox = $('share-thumbs');
  const fsTile = document.fullscreenElement;
  const keepFocusedTile = fsTile && fsTile.classList
    && fsTile.classList.contains('share-tile')
    && fsTile.dataset.ownerId === state.focusedShareId
    && focusedBox.contains(fsTile);
  // Tile reconstruido: o video antigo precisa parar de verdade.
  // So tirar do DOM pode deixar o audio da live tocando por baixo
  // do tile novo (eco/duplicacao ao trocar de palco repetido).
  const stopOldTiles = (box, keepTile) => {
    if (!box || !box.querySelectorAll) return;
    box.querySelectorAll('video').forEach((video) => {
      if (keepTile && keepTile.contains && keepTile.contains(video)) return;
      try { video.pause(); } catch (e) {}
      if (video._lkTrack && typeof video._lkTrack.detach === 'function') {
        try { video._lkTrack.detach(video); } catch (e) {}
        video._lkTrack = null;
      }
      try { video.srcObject = null; } catch (e) {}
    });
  };
  stopOldTiles(focusedBox, keepFocusedTile ? fsTile : null);
  stopOldTiles(thumbsBox, null);
  if (!keepFocusedTile) focusedBox.textContent = '';
  thumbsBox.textContent = '';
  for (const [ownerId, share] of state.shares) {
    if (keepFocusedTile && ownerId === state.focusedShareId) continue;
    const tile = buildShareTile(ownerId, share, ownerId === state.focusedShareId);
    if (ownerId === state.focusedShareId) focusedBox.appendChild(tile);
    else thumbsBox.appendChild(tile);
  }
  thumbsBox.hidden = thumbsBox.children.length === 0;
  focusedBox.hidden = !state.focusedShareId;
  if (state.cssFullscreenOwnerId) {
    const tile = focusedBox.querySelector('.share-tile');
    if (tile && state.cssFullscreenOwnerId === state.focusedShareId) {
      tile.classList.add('css-fullscreen');
    } else {
      exitCssFullscreen();
    }
  }
  updateResolutionLabels();
}

function shareOverlayText(share) {
  if (!share || share.local || !share.overlay) return '';
  if (share.overlay === 'receiving') {
    return 'Recebendo a tela de ' + share.name + '…'
      + (share.receivingNote ? ' ' + share.receivingNote : '');
  }
  if (share.overlay === 'paused') {
    return 'A tela de ' + share.name + ' está sem imagem no momento. '
      + 'Se não voltar, peça para ele parar e transmitir a tela inteira de novo.';
  }
  return 'A tela de ' + share.name + ' chegou sem imagem. '
    + 'Peça para ele parar e transmitir a tela inteira (não uma janela do jogo/app). '
    + 'Se continuar preta, cliquem em "Copiar diagnóstico" e enviem para o Carllos.';
}

function updateShareOverlay(ownerId) {
  const share = state.shares.get(ownerId);
  const tile = document.querySelector('.share-tile[data-owner-id="' + CSS.escape(ownerId) + '"]');
  if (!share || !tile) return;
  const overlay = tile.querySelector('.share-overlay');
  if (overlay) {
    overlay.textContent = shareOverlayText(share);
    overlay.hidden = !share.overlay;
  }
}

function markShareFrame(ownerId, share) {
  if (!share || share.local) return;
  if (!share.framesSeen) {
    const info = state.screenInInfo.get(ownerId);
    if (info && (!info.sessionId || !share.sessionId || info.sessionId === share.sessionId)) {
      info.phase = 'connected';
      info.lastReason = '';
      clearScreenInTimers(info);
      if (info.currentAttemptLog) info.currentAttemptLog.reason = 'ok (frames)';
      if (info.mode === 'pull' || info.mode === 'push') {
        // Aprende quem inicia bem entre nós: da próxima vez esse caminho
        // é tentado primeiro (vale para tela e voz).
        rememberScreenSuccess(ownerId, info.mode);
        sendTo(ownerId, {
          type: 'screen-ok', mode: info.mode,
          shareSessionId: share.sessionId || info.sessionId || null
        });
      }
    }
    share.receivingNote = '';
  }
  share.framesSeen = true;
  share.lastFrameAt = Date.now();
  const p = state.participants.get(ownerId);
  if (p) p.lastMediaAt = Date.now();
  if (share.overlay && !share.trackMuted) {
    share.overlay = null;
    updateShareOverlay(ownerId);
  }
}

let sharePlaybackRetryArmed = false;
function retryPausedShareVideos() {
  document.querySelectorAll('.share-tile video[data-remote="1"]').forEach((video) => {
    const tile = video.closest('.share-tile');
    const ownerId = tile && tile.dataset.ownerId;
    const share = ownerId ? state.shares.get(ownerId) : null;
    if (share && share.audioMutedFallback && !state.deafened
        && isWatchingShare(ownerId)) {
      share.audioMutedFallback = false;
      applyStreamVolumeToVideo(ownerId, video);
    }
    if (video.srcObject && video.paused) video.play().catch(() => {});
  });
}

function playShareVideo(ownerId, share, video) {
  if (!video.srcObject) return;
  const attempt = video.play();
  if (!attempt || !attempt.catch) return;
  attempt.catch(() => {
    // Autoplay com áudio pode ser bloqueado: imagem primeiro (mudo),
    // som liberado no próximo clique/tecla. Nunca ficar preto em silêncio.
    if (!share.local && !video.muted) {
      video.muted = true;
      share.audioMutedFallback = true;
      video.play().catch(() => {});
      share.playbackToastShown = true; // desbloqueio silencioso no próximo gesto
    }
    if (!sharePlaybackRetryArmed) {
      sharePlaybackRetryArmed = true;
      const retry = () => {
        sharePlaybackRetryArmed = false;
        retryPausedShareVideos();
        retryBlockedAudioPlayback();
      };
      window.addEventListener('click', retry, { once: true });
      window.addEventListener('keydown', retry, { once: true });
    }
  });
}

function buildShareTile(ownerId, share, focused) {
  const tile = document.createElement('div');
  tile.className = 'share-tile' + (focused ? ' focused' : '');
  tile.dataset.ownerId = ownerId;
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.srcObject = share.stream || null;
  if (!share.local && share.lkVideoTrack
      && typeof share.lkVideoTrack.attach === 'function') {
    // 1.7.36 CAUSA do 400p: tile montava o video na mao
    // (srcObject) sem track.attach(). Com adaptiveStream, o SDK
    // so mede o elemento via attach; sem elemento observado ele
    // reporta dimensoes 0/invisivel e o servidor manda a camada
    // baixa do simulcast (640x360) para quem assiste, mesmo com
    // captura 2560x1080 no transmissor.
    try {
      share.lkVideoTrack.attach(video);
      video._lkTrack = share.lkVideoTrack;
    } catch (e) {}
    if (share.lkVideoPub
        && typeof share.lkVideoPub.setVideoQuality === 'function'
        && window.LivekitClient && window.LivekitClient.VideoQuality) {
      try {
        share.lkVideoPub.setVideoQuality(focused
          ? window.LivekitClient.VideoQuality.HIGH
          : window.LivekitClient.VideoQuality.MEDIUM);
      } catch (e) {}
    }
  }
  if (share.local) {
    video.muted = true; // sem eco da própria tela
  } else {
    video.dataset.remote = '1';
    applyStreamVolumeToVideo(ownerId, video);
  }
  const onFrame = () => {
    updateResolutionLabels();
    if (video.videoWidth > 0) markShareFrame(ownerId, share);
  };
  video.addEventListener('loadedmetadata', onFrame);
  video.addEventListener('resize', onFrame);
  video.addEventListener('canplay', onFrame);
  video.addEventListener('playing', onFrame);
  if (!share.local && typeof video.requestVideoFrameCallback === 'function') {
    const frameLoop = () => {
      if (state.shares.get(ownerId) !== share || !tile.isConnected) return;
      markShareFrame(ownerId, share);
      try { video.requestVideoFrameCallback(frameLoop); } catch (e) { /* monitor por polling cobre */ }
    };
    try { video.requestVideoFrameCallback(frameLoop); } catch (e) { /* idem */ }
  }
  playShareVideo(ownerId, share, video);

  const overlay = document.createElement('div');
  overlay.className = 'share-overlay';
  overlay.textContent = shareOverlayText(share);
  overlay.hidden = !share.overlay;

  const bar = document.createElement('div');
  bar.className = 'share-bar';
  const nm = document.createElement('span');
  nm.className = 'share-name';
  nm.textContent = share.local ? 'Sua tela' : 'Tela de ' + share.name;
  const badge = document.createElement('span');
  badge.className = 'res-badge';
  badge.dataset.resFor = ownerId;
  badge.textContent = '…';
  bar.append(nm, badge);
  if (share.local) {
    const viewers = myShareViewers();
    const eye = document.createElement('span');
    eye.className = 'share-viewers-badge';
    eye.innerHTML = iconSvg('eye', 'ic ic-sm') + '<span>' + viewers.watching.length + ' assistindo</span>';
    eye.title = viewers.watching.length
      ? 'Assistindo: ' + viewers.watching.join(', ') : 'Ninguém assistindo ainda';
    bar.appendChild(eye);
  }
  if (!share.local) {
    const live = document.createElement('span');
    live.className = 'live';
    live.textContent = 'AO VIVO';
    bar.appendChild(live);
    const pref = getStreamVolume(ownerId);
    const muteBtn = document.createElement('button');
    muteBtn.className = 'stream-mute-btn';
    muteBtn.type = 'button';
    muteBtn.innerHTML = iconSvg(pref.muted ? 'mic-off' : 'volume', 'ic ic-sm');
    muteBtn.title = pref.muted
      ? 'Ativar som desta transmissão' : 'Silenciar só esta transmissão';
    muteBtn.setAttribute('aria-label', muteBtn.title);
    muteBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const next = setStreamVolume(ownerId, null, !getStreamVolume(ownerId).muted);
      muteBtn.innerHTML = iconSvg(next.muted ? 'mic-off' : 'volume', 'ic ic-sm');
    });
    const volume = document.createElement('input');
    volume.className = 'stream-volume-input';
    volume.type = 'range';
    volume.min = '0';
    volume.max = '150';
    volume.value = String(pref.volume);
    volume.title = 'Volume desta transmissão (' + pref.volume + '%)';
    volume.setAttribute('aria-label',
      'Volume da transmissão de ' + share.name);
    volume.addEventListener('click', (ev) => ev.stopPropagation());
    volume.addEventListener('input', (ev) => {
      ev.stopPropagation();
      const next = setStreamVolume(ownerId, Number(volume.value), false);
      volume.title = 'Volume desta transmissão (' + next.volume + '%)';
      muteBtn.innerHTML = iconSvg('volume', 'ic ic-sm');
    });
    bar.append(muteBtn, volume);
  }
  if (focused) {
    const fs = document.createElement('button');
    fs.className = 'fullscreen-btn';
    fs.type = 'button';
    fs.innerHTML = (document.fullscreenElement || state.cssFullscreenOwnerId === ownerId)
      ? iconSvg('max', 'ic ic-sm') + '<span>Sair da tela cheia</span>'
      : iconSvg('max', 'ic ic-sm') + '<span>Tela cheia</span>';
    fs.title = 'Abrir/fechar a transmissão em tela cheia (Esc também sai)';
    fs.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toggleShareFullscreen(ownerId);
    });
    bar.appendChild(fs);
    video.addEventListener('dblclick', () => toggleShareFullscreen(ownerId));
    if (!share.local) {
      const close = document.createElement('button');
      close.className = 'stream-close-btn';
      close.type = 'button';
      close.innerHTML = iconSvg('x', 'ic ic-sm') + '<span>Parar de assistir</span>';
      close.title = 'Fecha a transmissão na sua tela sem sair da call';
      close.addEventListener('click', (ev) => {
        ev.stopPropagation();
        unwatchShare(ownerId);
      });
      bar.appendChild(close);
    }
  }
  tile.append(video, overlay, bar);
  if (share.local) {
    const viewers = myShareViewers();
    const list = document.createElement('div');
    list.className = 'share-viewers-list';
    list.innerHTML = iconSvg('eye', 'ic ic-sm');
    const viewersText = document.createElement('span');
    viewersText.textContent = 'Assistindo: '
      + (viewers.watching.join(', ') || 'ninguém ainda')
      + (viewers.notWatching.length
        ? ' · Não assistindo: ' + viewers.notWatching.join(', ') : '');
    list.appendChild(viewersText);
    tile.appendChild(list);
  }
  if (!focused) {
    tile.classList.add('click-to-watch');
    const watchLabel = document.createElement('div');
    watchLabel.className = 'watch-label';
    watchLabel.innerHTML = share.local
      ? iconSvg('max', 'ic ic-sm') + '<span>Clique para ampliar</span>'
      : iconSvg('play', 'ic ic-sm') + '<span>Clique para assistir</span>';
    tile.appendChild(watchLabel);
    tile.title = share.local
      ? 'Clique para ampliar'
      : 'Clique para assistir à transmissão de ' + share.name;
    tile.addEventListener('click', () => {
      if (share.local) {
        state.focusedShareId = ownerId;
        renderStage();
      } else {
        watchShare(ownerId);
      }
    });
  }
  return tile;
}

function updateResolutionLabels() {
  document.querySelectorAll('.share-tile').forEach((tile) => {
    const video = tile.querySelector('video');
    const badge = tile.querySelector('.res-badge');
    if (!video || !badge) return;
    if (video.videoWidth > 0) {
      const label = video.videoWidth + '×' + video.videoHeight;
      badge.textContent = label + (video.videoHeight >= 2000 ? ' · 4K'
        : video.videoWidth >= 1920 && video.videoHeight >= 1080 ? ' · 1080p' : '');
      const shareLocal = state.shares.get(tile.dataset.ownerId);
      if (shareLocal && shareLocal.local && state.sharing
          && effectiveScreenQualityLevel() > 0) {
        badge.textContent += ' · enviando '
          + effectiveScreenQualityProfile().label;
      }
      badge.classList.toggle('hd', video.videoWidth >= 1920 && video.videoHeight >= 1080);
    } else {
      const share = state.shares.get(tile.dataset.ownerId);
      badge.textContent = (share && share.overlay === 'black') ? 'sem imagem' : '…';
      badge.classList.remove('hd');
    }
  });
}
setInterval(updateResolutionLabels, 2500);

function newShareEntry(ownerId, name, local, sessionId) {
  return {
    stream: null, name: name || 'Convidado', local: !!local,
    sessionId: sessionId || null,
    startedAt: Date.now(), streamReceivedAt: 0,
    overlay: local ? null : 'receiving', receivingNote: '',
    framesSeen: false, lastFrameAt: 0, lastCurrentTime: 0,
    trackId: null, trackMuted: false, trackMutedAt: 0,
    framesDecoded: null, bytesReceived: null, lastStatsAt: 0,
    blackAnnounced: false, playbackToastShown: false,
    audioMutedFallback: false,
    lkVideoTrack: null, lkVideoPub: null
  };
}

function attachRemoteTrackHandlers(ownerId, share, stream) {
  const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  if (!track || share.trackId === track.id) return;
  share.trackId = track.id;
  share.trackMuted = !!track.muted;
  track.addEventListener('ended', () => {
    if (state.shares.get(ownerId) !== share) return;
    const p = state.participants.get(ownerId);
    if (p && p.sharing && (!share.sessionId || !p.shareSessionId
        || p.shareSessionId === share.sessionId)) {
      // Track acabou porque a chamada pull/push fechou, mas a pessoa
      // continua transmitindo: é falha da chamada (retry), não fim da tela.
      const call = state.screenInCalls.get(ownerId);
      if (call) handleScreenInFailure(ownerId, call, share.sessionId, 'track-ended');
      return;
    }
    removeRemoteShare(ownerId, { closeCall: true, sessionId: share.sessionId });
  });
  track.addEventListener('mute', () => {
    if (state.shares.get(ownerId) !== share) return;
    share.trackMuted = true;
    share.trackMutedAt = Date.now();
  });
  track.addEventListener('unmute', () => {
    if (state.shares.get(ownerId) !== share) return;
    share.trackMuted = false;
    share.trackMutedAt = 0;
  });
}

function addShare(ownerId, stream, name, local, sessionId, extra) {
  let share = state.shares.get(ownerId);
  const sameSession = share && (!sessionId || !share.sessionId || share.sessionId === sessionId);
  if (!share || !sameSession) {
    share = newShareEntry(ownerId, name, local, sessionId);
    state.shares.set(ownerId, share);
  }
  if (name) share.name = name;
  share.local = !!local;
  if (sessionId) share.sessionId = sessionId;
  if (share.stream !== stream) {
    share.stream = stream;
    share.streamReceivedAt = Date.now();
    share.framesSeen = false;
    share.lastFrameAt = 0;
    share.lastCurrentTime = 0;
    share.framesDecoded = null;
    share.bytesReceived = null;
    share.blackAnnounced = false;
    share.overlay = local ? null : 'receiving';
  }
  if (extra) {
    if ('lkVideoTrack' in extra) share.lkVideoTrack = extra.lkVideoTrack;
    if ('lkVideoPub' in extra) share.lkVideoPub = extra.lkVideoPub;
  }
  if (!local) attachRemoteTrackHandlers(ownerId, share, stream);
  maybeAutoWatchShare(ownerId, share);
  renderStage();
  return share;
}

function ensurePendingRemoteShare(ownerId, name, sessionId) {
  if (!ownerId || ownerId === state.myId) return null;
  if (sessionId && state.suppressedShares.get(ownerId) === sessionId) return null;
  let share = state.shares.get(ownerId);
  if (share && sessionId && share.sessionId && share.sessionId !== sessionId) {
    // Sessão nova: tile/chamada da sessão antiga não podem ficar presos.
    removeRemoteShare(ownerId, { closeCall: true });
    share = null;
  }
  if (!share) {
    share = newShareEntry(ownerId, name, false, sessionId);
    state.shares.set(ownerId, share);
    maybeAutoWatchShare(ownerId, share);
    renderStage();
  } else if (name) {
    share.name = name;
  }
  return share;
}

function removeShare(ownerId) {
  const wasWatching = state.watchingShareIds.delete(ownerId);
  state.shareWatchers.delete(ownerId);
  if (wasWatching) setTimeout(broadcastWatchState, 0);
  if (state.cssFullscreenOwnerId === ownerId) exitCssFullscreen();
  const wasFocused = state.focusedShareId === ownerId;
  if (wasFocused) state.focusedShareId = null;
  if (state.shares.delete(ownerId)) {
    if (wasFocused) {
      // 1.7.33: a live assistida fechou: volta para outra live
      // assistida disponivel ou para a minha transmissao.
      const next = Array.from(state.watchingShareIds)
        .find((id) => state.shares.has(id)
          && !state.shares.get(id).local);
      const local = Array.from(state.shares.entries())
        .find((entry) => entry[1].local);
      state.focusedShareId = next || (local ? local[0] : null);
    }
    renderStage();
  }
}

// Remove a tela remota de alguém (parou, chamada fechou, ICE falhou,
// track acabou, estado sincronizado diz que não transmite mais).
function removeRemoteShare(ownerId, opts) {
  const options = opts || {};
  const share = state.shares.get(ownerId);
  if (options.sessionId && share && share.sessionId
      && share.sessionId !== options.sessionId) {
    return false; // share-stop atrasado de uma sessão antiga
  }
  if (options.closeCall) {
    const call = state.screenInCalls.get(ownerId);
    if (call) {
      state.screenInCalls.delete(ownerId);
      try { call.close(); } catch (e) {}
    }
  }
  const p = state.participants.get(ownerId);
  if (p && !options.keepSharingState) {
    p.sharing = false;
    p.shareSessionId = null;
    renderParticipants();
  }
  const info = state.screenInInfo.get(ownerId);
  if (info) clearScreenInTimers(info);
  const hadTile = !!share;
  removeShare(ownerId);
  return hadTile;
}

// Estado sincronizado manda: tile sem transmissão correspondente some.
// Carência curta protege contra heartbeat antigo chegando logo depois
// que a chamada de mídia (canal separado) já entregou a tela.
const SHARE_RECONCILE_GRACE_MS = 5000;
function reconcileRemoteShare(ownerId) {
  const p = state.participants.get(ownerId);
  const share = state.shares.get(ownerId);
  if (!p || !share || share.local) return;
  if (p.sharing && (!p.shareSessionId || !share.sessionId
      || p.shareSessionId === share.sessionId)) {
    return; // transmitindo a mesma sessão: tile válido
  }
  const age = Date.now() - share.startedAt;
  if (age < SHARE_RECONCILE_GRACE_MS) return; // monitor revisa depois
  removeRemoteShare(ownerId, { closeCall: true });
}

/* Monitor das telas remotas: detecta tela preta/sem frames e mostra
   aviso honesto no tile em vez de um quadrado preto em silêncio. */
async function updateRemoteShareStats(ownerId, share) {
  const call = state.screenInCalls.get(ownerId);
  const pc = call && call.peerConnection;
  if (!pc || typeof pc.getStats !== 'function') return;
  share.lastStatsAt = Date.now();
  try {
    const stats = await pc.getStats();
    stats.forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
        if (typeof r.framesDecoded === 'number') share.framesDecoded = r.framesDecoded;
        if (typeof r.bytesReceived === 'number') share.bytesReceived = r.bytesReceived;
        if (share.framesDecoded > 0) markShareFrame(ownerId, share);
      }
    });
  } catch (e) { /* stats são opcionais */ }
}

function monitorShares() {
  if (!state.joined) return;
  const now = Date.now();
  for (const [ownerId, share] of Array.from(state.shares.entries())) {
    if (share.local) continue;
    if (!state.participants.has(ownerId) && !share.framesSeen
        && now - share.startedAt > PARTICIPANT_STALE_MS) {
      removeRemoteShare(ownerId, { closeCall: true });
      continue;
    }
    reconcileRemoteShare(ownerId);
    if (state.shares.get(ownerId) !== share) continue;

    const tile = document.querySelector('.share-tile[data-owner-id="' + CSS.escape(ownerId) + '"]');
    const video = tile ? tile.querySelector('video') : null;
    if (video) {
      if (video.videoWidth > 0 && video.readyState >= 2) markShareFrame(ownerId, share);
      if (typeof video.currentTime === 'number'
          && video.currentTime > share.lastCurrentTime + 0.05) {
        share.lastCurrentTime = video.currentTime;
        markShareFrame(ownerId, share);
      }
      if (video.srcObject && video.paused && !video.ended) {
        playShareVideo(ownerId, share, video);
      }
    }
    const track = share.stream && share.stream.getVideoTracks
      ? share.stream.getVideoTracks()[0] : null;
    if (track) {
      if (track.readyState === 'ended') {
        const p = state.participants.get(ownerId);
        if (p && p.sharing) {
          const call = state.screenInCalls.get(ownerId);
          if (call) handleScreenInFailure(ownerId, call, share.sessionId, 'track-ended');
          continue; // retry pull/push cuida; tile fica
        }
        removeRemoteShare(ownerId, { closeCall: true, sessionId: share.sessionId });
        continue;
      }
      if (track.muted && !share.trackMuted) {
        share.trackMuted = true;
        share.trackMutedAt = now;
      } else if (!track.muted && share.trackMuted) {
        share.trackMuted = false;
        share.trackMutedAt = 0;
      }
    }
    if (now - share.lastStatsAt > 2000) updateRemoteShareStats(ownerId, share);

    let overlay = null;
    if (!share.framesSeen) {
      const info = state.screenInInfo.get(ownerId);
      // Enquanto pull/push ainda tenta, é "recebendo", não tela preta final.
      overlay = (info && info.phase === 'exhausted') ? 'black' : 'receiving';
    } else if (share.trackMuted && now - share.trackMutedAt > 3000) {
      overlay = 'paused';
    }
    if (overlay !== share.overlay) {
      share.overlay = overlay;
      updateShareOverlay(ownerId);
      updateResolutionLabels();
    }
    if (!share.framesSeen && !state.screenInCalls.has(ownerId)) {
      maybePullScreen(ownerId);
    }
  }
}
setInterval(monitorShares, 1000);

/* Tela cheia da transmissão (1.0.7): o clique NUNCA pode ficar sem
   resposta. A API nativa do Electron pode demorar/não responder; por
   isso ela corre com timeout curto e, se não entrar, cai para o modo
   CSS (palco fixo em tela toda) + janela em fullscreen via IPC.
   O tile é sempre re-consultado no DOM na hora do clique (nunca usar
   referência velha de um renderStage anterior). Esc, botão e clique
   duplo saem dos dois modos; parar a transmissão sai também. */

function currentShareTile(ownerId) {
  return document.querySelector(
    '.share-tile[data-owner-id="' + CSS.escape(String(ownerId)) + '"]');
}

function updateFullscreenButtons() {
  const activeId = state.cssFullscreenOwnerId
    || (document.fullscreenElement && document.fullscreenElement.dataset
      ? document.fullscreenElement.dataset.ownerId : null);
  document.querySelectorAll('.fullscreen-btn').forEach((btn) => {
    const tile = btn.closest('.share-tile');
    const ownerId = tile ? tile.dataset.ownerId : null;
    btn.innerHTML = (activeId && ownerId === activeId)
      ? iconSvg('max', 'ic ic-sm') + '<span>Sair da tela cheia</span>'
      : iconSvg('max', 'ic ic-sm') + '<span>Tela cheia</span>';
  });
}

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => setTimeout(() => resolve('__timeout__'), ms))
  ]);
}

async function toggleShareFullscreen(ownerId) {
  if (state.fullscreenBusy) return;
  // Já em tela cheia (nativa ou CSS): o clique sai, seja qual for o dono.
  if (state.cssFullscreenOwnerId) { exitCssFullscreen(); return; }
  if (document.fullscreenElement) {
    state.fullscreenBusy = true;
    try { await withTimeout(document.exitFullscreen(), 800); } catch (e) {}
    state.fullscreenBusy = false;
    state.fullscreenMode = null;
    updateFullscreenButtons();
    return;
  }
  const tile = currentShareTile(ownerId);
  if (!tile) {
    toast('Não consegui abrir a tela cheia: a transmissão não está mais na tela.');
    return;
  }
  state.fullscreenBusy = true;
  state.fullscreenLastError = '';
  try {
    // 1) Tenta a API nativa, sem opções exóticas e com timeout: se a
    // promessa travar no Electron, o fallback abaixo ainda roda.
    let nativeOk = false;
    if (tile.requestFullscreen) {
      try {
        const result = await withTimeout(tile.requestFullscreen(), 700);
        nativeOk = !!document.fullscreenElement;
        if (!nativeOk && result === '__timeout__') {
          state.fullscreenLastError = 'API nativa sem resposta (timeout)';
        }
      } catch (err) {
        state.fullscreenLastError = 'API nativa recusada: '
          + ((err && err.message) || err || 'erro');
      }
    } else {
      state.fullscreenLastError = 'requestFullscreen indisponível';
    }
    if (nativeOk) {
      state.fullscreenMode = 'native';
      updateFullscreenButtons();
      return;
    }
    // 2) Fallback garantido: palco CSS em tela toda + janela fullscreen.
    const liveTile = currentShareTile(ownerId);
    if (!liveTile) throw new Error('transmissão saiu da tela');
    await enterCssFullscreen(liveTile, ownerId);
  } catch (err) {
    state.fullscreenLastError = String((err && err.message) || err || 'erro');
    toast('Não consegui abrir a tela cheia agora. Tente de novo ou clique duas vezes na transmissão.');
  } finally {
    state.fullscreenBusy = false;
    updateFullscreenButtons();
  }
}

async function enterCssFullscreen(tile, ownerId) {
  state.cssFullscreenOwnerId = ownerId;
  state.fullscreenMode = 'css';
  document.body.classList.add('share-maximized');
  tile.classList.add('css-fullscreen');
  updateFullscreenButtons();
  let ipcOk = false;
  if (window.calltela && window.calltela.setFullscreen) {
    try {
      const result = await withTimeout(window.calltela.setFullscreen(true), 1200);
      ipcOk = result === true;
      if (!ipcOk && result === '__timeout__') {
        state.fullscreenLastError = 'IPC de fullscreen sem resposta (timeout)';
      }
    } catch (err) {
      state.fullscreenLastError = 'IPC de fullscreen falhou: '
        + ((err && err.message) || err || 'erro');
    }
  }
  // Mesmo se a janela não entrar em fullscreen do Windows, o palco CSS
  // já ocupa a janela inteira: nunca é um clique sem efeito.
  toast(ipcOk
    ? 'Tela cheia ativada. Pressione Esc ou clique em "Sair da tela cheia" para voltar.'
    : 'Transmissão maximizada. Pressione Esc ou clique em "Sair da tela cheia" para voltar.');
}

function exitCssFullscreen() {
  const wasActive = !!state.cssFullscreenOwnerId;
  state.cssFullscreenOwnerId = null;
  if (state.fullscreenMode === 'css') state.fullscreenMode = null;
  document.body.classList.remove('share-maximized');
  document.querySelectorAll('.share-tile.css-fullscreen').forEach((tile) => {
    tile.classList.remove('css-fullscreen');
  });
  if (wasActive && window.calltela && window.calltela.setFullscreen) {
    window.calltela.setFullscreen(false).catch(() => {});
  }
  updateFullscreenButtons();
}

document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) {
    state.fullscreenMode = 'native';
  } else if (state.fullscreenMode === 'native') {
    state.fullscreenMode = null;
  }
  updateFullscreenButtons();
});
document.addEventListener('fullscreenerror', () => {
  state.fullscreenLastError = 'fullscreenerror do navegador/Electron';
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.cssFullscreenOwnerId) exitCssFullscreen();
}, true);

/* ---------------- indicador de quem está falando ----------------
   Meu microfone: WebAudio local. Voz remota: NUNCA ligar um
   MediaStreamAudioSourceNode no stream remoto (quirk conhecido do Chromium
   que pode interferir na reprodução); usar getStats() inbound-rtp. */

// 1.7.30: nivel da trilha ENVIADA visivel no painel (barra ao lado
// do microfone). Se a barra nao mexe falando desmutado, a voz nao
// esta saindo — da para ver na tela sem abrir diagnostico.
function updateOwnMicLevelUi(rms, threshold) {
  const box = $('own-mic-level');
  if (!box) return;
  const bar = $('own-mic-level-bar');
  const level = state.muted ? 0 : Math.min(1, (rms || 0) * 3.2);
  box.hidden = !state.joined;
  box.classList.toggle('speaking', !state.muted && rms > threshold);
  box.classList.toggle('muted', !!state.muted);
  if (bar) bar.style.width = Math.round(level * 100) + '%';
  box.title = state.muted
    ? 'Microfone silenciado'
    : 'Nível do microfone enviado para a call'
      + (state.micDeviceLabel ? ' (' + state.micDeviceLabel + ')' : '')
      + ': se a barra não mexer quando você fala, sua voz não está saindo.';
}
function attachAnalyser(id, stream) {
  if (id !== state.myId || !stream) return; // remoto: ver pollRemoteAudioLevels()
  try {
    if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume().catch(() => {});
    const old = state.analysers.get(id);
    if (old && old.source) { try { old.source.disconnect(); } catch (e) {} }
    // Indicador a partir da trilha EXATA que vai para os peers
    // (state.micStream), nunca de uma captura separada: se o envio
    // estiver silencioso, o indicador mostra isso em vez de mentir.
    const source = state.audioCtx.createMediaStreamSource(stream);
    const analyser = state.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const track = stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
    state.analysers.set(id, {
      analyser, source, stream, trackId: track ? (track.id || '') : '',
      data: new Uint8Array(analyser.frequencyBinCount)
    });
    attachMicRawAnalyser();
  } catch (e) { /* indicador é opcional */ }
}

// Analisador separado do microfone CRU, só para o watchdog detectar
// "falo no microfone mas a trilha enviada está silenciosa" (ex.: ganho
// WebAudio suspenso). Não alimenta o indicador de fala.
function attachMicRawAnalyser() {
  try {
    if (!state.micRawStream || state.micRawStream === state.micStream) {
      state.micRawAnalyser = null;
      return;
    }
    if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (state.micRawAnalyser && state.micRawAnalyser.source) {
      try { state.micRawAnalyser.source.disconnect(); } catch (e) {}
    }
    const source = state.audioCtx.createMediaStreamSource(state.micRawStream);
    const analyser = state.audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    state.micRawAnalyser = {
      analyser, source,
      data: new Uint8Array(analyser.frequencyBinCount)
    };
  } catch (e) { state.micRawAnalyser = null; }
}

function analyserRms(entry) {
  if (!entry || !entry.analyser) return 0;
  entry.analyser.getByteTimeDomainData(entry.data);
  let sum = 0;
  for (let i = 0; i < entry.data.length; i++) {
    const v = (entry.data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / entry.data.length);
}

async function pollRemoteAudioLevels() {
  if (!state.joined) return;
  pollLiveKitMicStats();
  for (const [remoteId, call] of state.voiceCalls) {
    const pc = call && call.peerConnection;
    if (!pc || typeof pc.getStats !== 'function') continue;
    try {
      const stats = await pc.getStats();
      let level = 0;
      let bytesSent = null; let packetsSent = null; let outboundLevel = null;
      let bytesReceived = null;
      let packetsLost = null; let packetsReceived = null;
      let jitterMs = null; let rttMs = null; let rtcpRttMs = null;
      const pairs = [];
      stats.forEach((report) => {
        if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
          if (typeof report.audioLevel === 'number') level = Math.max(level, report.audioLevel);
          if (typeof report.bytesReceived === 'number') bytesReceived = report.bytesReceived;
          if (typeof report.packetsLost === 'number') packetsLost = report.packetsLost;
          if (typeof report.packetsReceived === 'number') packetsReceived = report.packetsReceived;
          if (typeof report.jitter === 'number') jitterMs = report.jitter * 1000;
        }
        if (report.type === 'outbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
          if (typeof report.bytesSent === 'number') bytesSent = report.bytesSent;
          if (typeof report.packetsSent === 'number') packetsSent = report.packetsSent;
          if (typeof report.audioLevel === 'number') outboundLevel = report.audioLevel;
        }
        if (report.type === 'candidate-pair') pairs.push(report);
        if (report.type === 'remote-inbound-rtp'
            && typeof report.roundTripTime === 'number') {
          rtcpRttMs = report.roundTripTime * 1000;
        }
      });
      const pairRttMs = candidatePairRttMs(pairs);
      rttMs = pairRttMs !== null ? pairRttMs : rtcpRttMs;
      updateConnectionQuality(remoteId, {
        rttMs, jitterMs, packetsLost, packetsReceived
      });
      state.remoteAudioLevel.set(remoteId, level);
      const info = state.voiceInfo.get(remoteId);
      if (info) {
        if (bytesSent !== null) info.bytesSent = bytesSent;
        if (packetsSent !== null) info.packetsSent = packetsSent;
        if (outboundLevel !== null) info.outboundLevel = outboundLevel;
        const sender = voiceAudioSender(call);
        info.senderTrackId = sender && sender.track ? (sender.track.id || '') : '';
        info.senderTrackState = sender && sender.track
          ? sender.track.readyState + (sender.track.enabled ? '' : '/desativada')
            + (sender.track.muted ? '/mutada-sistema' : '')
          : '(sem sender)';
      }
      if (info && bytesReceived !== null) {
        if (info.lastBytesReceived === null || bytesReceived > info.lastBytesReceived) {
          info.lastBytesReceived = bytesReceived;
          info.lastBytesAt = Date.now();
          const p = state.participants.get(remoteId);
          if (p && bytesReceived > 0) p.lastMediaAt = Date.now();
        }
        info.bytesReceived = bytesReceived;
        if (bytesReceived > 0 && info.streamReceived) {
          if (info.initiator === 'me' || info.initiator === 'remote') {
            rememberInitiator(remoteId, info.initiator, 'voice');
          }
          // Voz fluindo de verdade: zera o ciclo de tentativas para uma
          // queda futura ter o orçamento completo de novas tentativas.
          info.attempts = 0;
          info.retryRequests = 0;
        }
      }
    } catch (e) { /* stats são opcionais */ }
  }
}
setInterval(pollRemoteAudioLevels, 700);
setInterval(() => { evaluateMicSending(); }, 700);

setInterval(() => {
  if (!state.joined) return;
  // Meu nível: analisador da trilha EXATA enviada (state.micStream).
  for (const [id, entry] of state.analysers) {
    const rms = analyserRms(entry);
    if (id === state.myId) {
      state.micLevel = rms;
      state.micRawLevel = state.micRawAnalyser
        ? analyserRms(state.micRawAnalyser) : rms;
    }
    const threshold = loadSettings().sensitivity || 0.035;
    document.querySelectorAll('.participant[data-peer-id="' + CSS.escape(id) + '"], .member[data-peer-id="' + CSS.escape(id) + '"], .call-tile[data-peer-id="' + CSS.escape(id) + '"]')
      .forEach((el) => el.classList.toggle('speaking', rms > threshold && !state.muted));
    if (id === state.myId) updateOwnMicLevelUi(rms, threshold);
  }
  // Nível remoto (getStats)
  for (const [id, level] of state.remoteAudioLevel) {
    const p = state.participants.get(id);
    const threshold = (loadSettings().sensitivity || 0.035) * 0.6;
    document.querySelectorAll('.participant[data-peer-id="' + CSS.escape(id) + '"], .member[data-peer-id="' + CSS.escape(id) + '"], .call-tile[data-peer-id="' + CSS.escape(id) + '"]')
      .forEach((el) => el.classList.toggle('speaking',
        level > threshold && !(p && (p.muted || p.inCall === false))));
  }
}, 150);

/* ---------------- microfone ---------------- */

const MIC_DEVICE_KEY = 'calltela-mic-device-id';
try { state.micDeviceId = localStorage.getItem(MIC_DEVICE_KEY) || ''; } catch (e) { state.micDeviceId = ''; }

function micConstraints(deviceId) {
  const settings = loadSettings();
  const audio = {
    echoCancellation: settings.echoCancellation !== false,
    // Forte: quem limpa e o RNNoise local; a nativa desligada evita
    // processar duas vezes e abafar a voz. Se o RNNoise falhar, a
    // captura e refeita com a nativa (fallback em processMicStream).
    noiseSuppression: settings.noiseMode === 'nativa',
    autoGainControl: settings.autoGainControl === true
  };
  if (settings.noiseMode === 'forte' && settings.rnnoiseOptIn) {
    audio.channelCount = { ideal: 1 };
    audio.sampleRate = { ideal: 48000 };
  }
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio: audio, video: false };
}
function noiseWetGain() {
  const intensity = loadSettings().noiseIntensity;
  return intensity === 'leve' ? 0.45 : intensity === 'media' ? 0.75 : 1;
}
function stopStreamTracks(stream) {
  if (!stream || !stream.getTracks) return;
  for (const track of stream.getTracks()) { try { track.stop(); } catch (e) {} }
}

function micDeviceHash(value) {
  const text = String(value || '');
  if (!text) return '(padrão)';
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return 'dev-' + (hash >>> 0).toString(36);
}

// Prepara a stream que vai para os peers. Correção 1.5.1: com volume
// 100% e sem supressao forte, a trilha CRUA vai direta (AudioContext
// suspenso ja deixou envio silencioso). 1.7.7: supressao forte roda
// RNNoise WASM local em AudioWorklet a 48 kHz, misturada com o seco
// conforme a intensidade; qualquer falha cai para a captura nativa,
// nunca para silencio.
function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
async function rnnoiseWasmBinary() {
  const data = window.__CALLTELA_RNNOISE__;
  if (!data || !data.workletCode || !data.wasmBase64) {
    throw new Error('RNNoise local nao carregado');
  }
  let simd = false;
  try {
    simd = typeof WebAssembly !== 'undefined' && WebAssembly.validate(
      new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,
        10,10,1,8,0,65,0,253,15,253,98,11]));
  } catch (e) { simd = false; }
  return base64ToArrayBuffer(
    simd && data.wasmSimdBase64 ? data.wasmSimdBase64 : data.wasmBase64);
}
async function ensureMicAudioCtx() {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) throw new Error('AudioContext indisponivel');
  if (!state.micAudioCtx || state.micAudioCtx.state === 'closed') {
    try {
      state.micAudioCtx = new Ctor({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch (e) {
      state.micAudioCtx = new Ctor();
    }
    state.micWorkletReady = false;
    // 1.7.30: contexto que suspende no meio da call (troca de
    // aparelho de audio do Windows etc.) deixava a trilha publicada
    // muda sem o watchdog ver (analisadores no mesmo contexto morto).
    state.micAudioCtx.onstatechange = () => {
      const current = state.micAudioCtx;
      if (!current || current.state === 'running'
          || !state.joined || state.leaving || !state.micProcessed) return;
      current.resume().catch(() => {});
      setTimeout(() => {
        if (state.joined && !state.leaving && state.micProcessed
            && state.micAudioCtx && state.micAudioCtx.state !== 'running') {
          addLogMessage('Contexto de audio do microfone suspendeu na '
            + 'call; recuperando para a trilha direta.', true);
          state.micForceRaw = true;
          recoverMic('contexto de audio suspenso');
        }
      }, 1200);
    };
  }
  const ctx = state.micAudioCtx;
  if (ctx.state === 'suspended') {
    await Promise.race([
      ctx.resume().catch(() => {}),
      new Promise((r) => setTimeout(r, 800))
    ]);
  }
  if (ctx.state !== 'running') throw new Error('contexto de audio suspenso');
  return ctx;
}
async function ensureRnnoiseWorklet(ctx) {
  if (state.micWorkletReady && state.micWorkletCtx === ctx) return;
  if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function'
      || typeof AudioWorkletNode === 'undefined') {
    throw new Error('AudioWorklet indisponivel');
  }
  const data = window.__CALLTELA_RNNOISE__;
  if (!data || !data.workletCode) throw new Error('RNNoise local nao carregado');
  const url = URL.createObjectURL(
    new Blob([data.workletCode], { type: 'application/javascript' }));
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    try { URL.revokeObjectURL(url); } catch (e) {}
  }
  state.micWorkletReady = true;
  state.micWorkletCtx = ctx;
}
function clearMicProcessingState() {
  if (state.micNoiseNode) {
    try { state.micNoiseNode.port.postMessage('destroy'); } catch (e) {}
    try { state.micNoiseNode.disconnect(); } catch (e) {}
  }
  if (state.micSourceNode) {
    try { state.micSourceNode.disconnect(); } catch (e) {}
  }
  for (const node of [state.micGainNode, state.micCompressorNode,
      state.micLimiterNode, state.micClipperNode]) {
    if (node) { try { node.disconnect(); } catch (e) {} }
  }
  state.micGainNode = null;
  state.micCompressorNode = null;
  state.micLimiterNode = null;
  state.micClipperNode = null;
  state.micSourceNode = null;
  state.micNoiseNode = null;
  state.micProcessed = false;
}
/* 1.7.11 LATENCIA DE VOZ: padrao moderado 200% x 1,25 = 2,5x na
   trilha publicada (teto manual 400% x 1,25 = 5,0x), mas SEM
   DynamicsCompressor/limiter no caminho padrao: compressor tem
   lookahead/atraso proprio e somava delay na voz. Agora e ganho
   simples + soft-clip (WaveShaper tanh, sem lookahead, custo de
   um bloco) so para nao clipar feio nos picos. AudioContext ja
   usa latencyHint 'interactive'. AGC desligado por padrao. */
const MIC_MAKEUP_GAIN = 1.25;
function micEffectiveGain() {
  const volume = Number(loadSettings().micVolume);
  return (Number.isFinite(volume) ? Math.min(4, Math.max(0, volume)) : 2)
    * MIC_MAKEUP_GAIN;
}
function applyMicVolumeLive() {
  const node = state.micGainNode;
  if (!node || !node.gain) return false;
  const target = micEffectiveGain();
  try {
    if (state.micAudioCtx && typeof node.gain.setTargetAtTime === 'function') {
      node.gain.setTargetAtTime(target, state.micAudioCtx.currentTime, 0.03);
    } else {
      node.gain.value = target;
    }
  } catch (e) { node.gain.value = target; }
  return true;
}
async function processMicStream(rawStream, allowNoise) {
  const settings = loadSettings();
  const wantsNoise = allowNoise !== false && settings.noiseMode === 'forte'
    && settings.rnnoiseOptIn === true && !state.micForceRaw;
  // 1.7.9: a cadeia de ganho/compressor e o caminho normal do audio
  // ENVIADO (LiveKit e P2P usam esta mesma stream), nao so indicador.
  // So o watchdog (micForceRaw) volta para a trilha crua direta.
  clearMicProcessingState();
  state.micNoiseFallbackReason = '';
  if (state.micForceRaw) {
    state.micNoiseModeActive = state.micForceRaw ? 'crua'
      : settings.noiseMode === 'desligada' ? 'desligada' : 'nativa';
    return rawStream;
  }
  try {
    const ctx = await ensureMicAudioCtx();
    const source = ctx.createMediaStreamSource(rawStream);
    // 1.7.11: ganho simples + soft-clip sem lookahead (ver nota do
    // MIC_MAKEUP_GAIN). Nada de compressor/limiter no caminho padrao.
    const gain = ctx.createGain();
    gain.gain.value = micEffectiveGain();
    const dest = ctx.createMediaStreamDestination();
    let clipper = null;
    if (typeof ctx.createWaveShaper === 'function') {
      clipper = ctx.createWaveShaper();
      const curve = new Float32Array(1024);
      for (let i = 0; i < curve.length; i += 1) {
        const x = (i / (curve.length - 1)) * 2 - 1;
        curve[i] = Math.tanh(1.4 * x) / Math.tanh(1.4);
      }
      clipper.curve = curve;
      clipper.oversample = 'none';
      gain.connect(clipper);
      clipper.connect(dest);
    } else {
      gain.connect(dest);
    }
    let noiseNode = null;
    if (wantsNoise) {
      await ensureRnnoiseWorklet(ctx);
      noiseNode = new AudioWorkletNode(
        ctx, '@sapphi-red/web-noise-suppressor/rnnoise', {
          numberOfInputs: 1, numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            maxChannels: 1,
            wasmBinary: await rnnoiseWasmBinary()
          }
        });
      const wet = noiseWetGain();
      const wetGain = ctx.createGain();
      wetGain.gain.value = wet;
      source.connect(noiseNode);
      noiseNode.connect(wetGain);
      wetGain.connect(gain);
      if (wet < 1) {
        const dryGain = ctx.createGain();
        dryGain.gain.value = 1 - wet;
        source.connect(dryGain);
        dryGain.connect(gain);
      }
    } else {
      source.connect(gain);
    }
    state.micGainNode = gain;
    state.micCompressorNode = null;
    state.micLimiterNode = null;
    state.micClipperNode = clipper;
    state.micSourceNode = source;
    state.micNoiseNode = noiseNode;
    state.micProcessed = true;
    state.micNoiseModeActive = wantsNoise ? 'forte' : 'nativa';
    return dest.stream;
  } catch (e) {
    clearMicProcessingState();
    state.micNoiseFallbackReason = String(e && e.message ? e.message : e);
    state.micNoiseModeActive = 'nativa';
    addLogMessage((wantsNoise
      ? 'Supressao forte indisponivel neste PC ('
      : 'Reforco de volume do microfone indisponivel neste PC (')
      + state.micNoiseFallbackReason
      + '); usando a supressao padrao do Windows/Chromium'
      + (wantsNoise ? ' com reforco de volume.' : ' sem reforco.'), false);
    // Captura foi feita sem a nativa (para nao processar duas vezes):
    // refaz com ela ligada para o fallback ser de verdade.
    if (wantsNoise && typeof navigator !== 'undefined'
        && navigator.mediaDevices
        && typeof navigator.mediaDevices.getUserMedia === 'function') {
      try {
        const audio = {
          echoCancellation: settings.echoCancellation !== false,
          noiseSuppression: true,
          autoGainControl: settings.autoGainControl === true
        };
        if (state.micDeviceId) audio.deviceId = { exact: state.micDeviceId };
        const nativeStream = await navigator.mediaDevices.getUserMedia(
          { audio: audio, video: false });
        if (state.micRawStream === rawStream) state.micRawStream = nativeStream;
        stopStreamTracks(rawStream);
        // RNNoise falhou, mas o ganho ainda pode funcionar: tenta a
        // cadeia ganho+soft-clip sobre a captura nativa. Se ela
        // tambem falhar, processMicStream devolve a trilha crua.
        return processMicStream(nativeStream, false);
      } catch (e2) { /* fica a captura original, nunca silencio */ }
    }
    return rawStream;
  }
}

function applySpeakerSettings() {
  const settings = loadSettings();
  document.querySelectorAll('audio[data-voice-for]').forEach((audio) => {
    if (typeof audio.setSinkId === 'function') {
      audio.setSinkId(settings.speakerDeviceId || '').catch(() => {});
    }
    applyRemoteVoiceVolume(audio.dataset.voiceFor);
  });
  document.querySelectorAll('video[data-remote="1"]').forEach((video) => {
    video.volume = settings.speakerVolume;
    if (settings.speakerDeviceId && typeof video.setSinkId === 'function') {
      video.setSinkId(settings.speakerDeviceId).catch(() => {});
    }
  });
  if (state.callSoundGain) {
    try { routeCallSoundOutput(); } catch (e) {}
  }
}

async function acquireMicRaw(deviceId) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(micConstraints(deviceId));
  } catch (err) {
    // Aparelho escolhido sumiu/desconectou: volta para o padrão e avisa.
    if (deviceId && err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      state.micDeviceId = '';
      try { localStorage.removeItem(MIC_DEVICE_KEY); } catch (e) {}
      toast('O microfone escolhido não foi encontrado; usando o microfone padrão do Windows.');
      stream = await navigator.mediaDevices.getUserMedia(micConstraints(''));
    } else {
      throw err;
    }
  }
  const track = stream.getAudioTracks()[0];
  state.micDeviceLabel = (track && track.label) || '';
  return stream;
}

function micErrorMessage(err) {
  if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
    return 'O acesso ao microfone foi negado. Permita o microfone para o Call do Rato nas configurações do Windows (Privacidade > Microfone) e tente de novo.';
  }
  if (err && err.name === 'NotFoundError') {
    return 'Nenhum microfone foi encontrado neste computador. Conecte um microfone ou fone com microfone e tente de novo.';
  }
  return 'Não foi possível acessar o microfone: ' + (err && err.message ? err.message : err);
}

async function getMic() {
  try {
    const raw = await acquireMicRaw(state.micDeviceId);
    state.micRawStream = raw;
    const stream = await processMicStream(raw);
    watchMicTracks(raw, stream);
    return stream;
  } catch (err) {
    throw new Error(micErrorMessage(err));
  }
}

// Vigia a trilha crua e a enviada: se encerrarem ou o sistema mutar de
// forma persistente durante a call, readquire o dispositivo selecionado
// e troca nos senders sem sair da call.
function watchMicTracks(rawStream, sentStream) {
  const tracks = new Set();
  for (const stream of [rawStream, sentStream]) {
    if (stream && stream.getAudioTracks) {
      for (const track of stream.getAudioTracks()) tracks.add(track);
    }
  }
  for (const track of tracks) {
    if (!track || track._calltelaWatched || typeof track.addEventListener !== 'function') continue;
    track._calltelaWatched = true;
    track.addEventListener('ended', () => {
      if (state.joined && !state.leaving
          && (state.micRawStream === rawStream || state.micStream === sentStream)) {
        recoverMic('trilha do microfone encerrada');
      }
    });
    track.addEventListener('mute', () => {
      setTimeout(() => {
        if (state.joined && !state.leaving && track.muted
            && track.readyState === 'live'
            && (state.micRawStream === rawStream || state.micStream === sentStream)) {
          recoverMic('microfone mutado pelo sistema');
        }
      }, 2000);
    });
  }
}

function voiceAudioSender(call) {
  const pc = call && call.peerConnection;
  if (!pc || typeof pc.getSenders !== 'function') return null;
  const senders = pc.getSenders() || [];
  return senders.find((sender) => sender && sender.track
      && sender.track.kind === 'audio')
    || senders.find((sender) => sender && !sender.track
      && typeof sender.replaceTrack === 'function')
    || null;
}

// Aplica a nova trilha em TODOS os peers de voz via replaceTrack (sem
// renegociar). Quem não tiver sender pronto entra em fallback: a voz
// com essa pessoa é refeita já com a stream nova.
async function applyMicStreamToSenders(newStream) {
  const newTrack = newStream && newStream.getAudioTracks
    ? newStream.getAudioTracks()[0] : null;
  let replaced = 0;
  const fallback = [];
  if (!newTrack) return { replaced, fallback };
  for (const [remoteId, call] of Array.from(state.voiceCalls.entries())) {
    const sender = voiceAudioSender(call);
    if (sender && typeof sender.replaceTrack === 'function') {
      try {
        await sender.replaceTrack(newTrack);
        replaced += 1;
        continue;
      } catch (e) { /* cai para o fallback abaixo */ }
    }
    fallback.push(remoteId);
  }
  return { replaced, fallback };
}

function renegotiateVoiceForMic(remoteIds) {
  for (const remoteId of remoteIds) {
    const call = state.voiceCalls.get(remoteId);
    if (!call) continue;
    state.voiceCalls.delete(remoteId);
    try { call.close(); } catch (e) {}
    const info = getVoiceInfo(remoteId);
    info.streamReceived = false;
    info.startedAt = Date.now();
    setTimeout(() => {
      if (state.joined && !state.leaving && state.participants.has(remoteId)
          && !state.voiceCalls.has(remoteId)) {
        // Pede para o outro lado religar (ele atende com o microfone
        // dele) e, se a regra manda eu iniciar, ligo já com a nova.
        requestVoiceRetry(remoteId, false);
        if (iShouldCall(remoteId)) callVoiceTo(remoteId);
        else scheduleVoiceCheck(remoteId, 3000);
      }
    }, 400);
  }
}

// Troca o microfone AO VIVO (correção 1.5.1): antes, selecionar outro
// dispositivo durante a call só reiniciava o teste e a call continuava
// enviando a trilha antiga/morta. Agora readquire o dispositivo
// selecionado, troca nos senders de todos os peers, religa o indicador
// na trilha enviada e só então desliga a captura antiga.
async function switchMicDevice(reason) {
  if (state.micSwitchPromise) return state.micSwitchPromise;
  const run = (async () => {
    const oldRaw = state.micRawStream;
    const oldSent = state.micStream;
    const raw = await acquireMicRaw(state.micDeviceId);
    state.micRawStream = raw;
    let sent;
    try {
      sent = await processMicStream(raw);
    } catch (e) {
      sent = raw;
    }
    for (const stream of [raw, sent]) {
      if (stream && stream.getAudioTracks) {
        for (const track of stream.getAudioTracks()) track.enabled = !state.muted;
      }
    }
    state.micStream = sent;
    watchMicTracks(raw, sent);
    if (state.transportMode === 'livekit' && state.lkRoom) {
      await ensureLiveKitMicPublication(sent, reason || 'troca de microfone');
    }
    let result = { replaced: 0, fallback: [] };
    if (state.joined) {
      result = await applyMicStreamToSenders(sent);
      if (result.fallback.length) renegotiateVoiceForMic(result.fallback);
      attachAnalyser(state.myId, sent);
    }
    if (state.micSourceNode && oldRaw && oldRaw !== raw) {
      // Fonte do ganho antigo já não alimenta ninguém.
    }
    const publishedTrack = lkPublishedMicTrack(state.lkMicPublication);
    const oldSentTrack = oldSent && oldSent.getAudioTracks
      ? oldSent.getAudioTracks()[0] : null;
    const oldRawTrack = oldRaw && oldRaw.getAudioTracks
      ? oldRaw.getAudioTracks()[0] : null;
    if (oldSent && oldSent !== sent && oldSent !== oldRaw
        && oldSentTrack !== publishedTrack) stopStreamTracks(oldSent);
    if (oldRaw && oldRaw !== raw && oldRawTrack !== publishedTrack) {
      stopStreamTracks(oldRaw);
    }
    state.micLastSwitchAt = Date.now();
    state.micLastSwitchReason = reason || 'troca de dispositivo';
    state.micSilentSince = 0;
    state.micSendBaseline.clear();
    addLogMessage('Microfone aplicado na call: '
      + (state.micDeviceLabel || 'padrão do Windows')
      + ' (' + state.micLastSwitchReason + '; senders trocados='
      + result.replaced + ', refeitos=' + result.fallback.length + ').', false);
    return result;
  })();
  state.micSwitchPromise = run;
  try {
    return await run;
  } finally {
    if (state.micSwitchPromise === run) state.micSwitchPromise = null;
  }
}

async function recoverMic(reason) {
  if (!state.joined || state.leaving) return false;
  const now = Date.now();
  state.micRecoveries = state.micRecoveries.filter((t) => now - t < 60000);
  if (state.micRecoveries.length >= 3) {
    showBanner('Seu microfone parou de enviar e não consegui recuperar '
      + 'sozinho. Confira o dispositivo em Configurações > Voz e vídeo '
      + 'ou saia e entre de novo na call.');
    return false;
  }
  state.micRecoveries.push(now);
  try {
    await switchMicDevice('recuperação: ' + reason);
    return true;
  } catch (e) {
    showBanner('Seu microfone parou de enviar (' + reason + ') e a '
      + 'recuperação falhou: ' + micErrorMessage(e));
    return false;
  }
}

// Watchdog de envio silencioso: falando no microfone cru, mas a trilha
// enviada silenciosa OU nenhum pacote saindo para quem está conectado.
// Avisa em pt-BR (banner no lugar, sem popup inferior) e recupera
// sozinho forçando a trilha crua direta.
function evaluateMicSending(nowMs) {
  const now = nowMs || Date.now();
  if (!state.joined || state.leaving || state.muted || !state.micStream) {
    state.micSilentSince = 0;
    return false;
  }
  if (state.micProcessed && state.micAudioCtx
      && state.micAudioCtx.state !== 'running') {
    if (!state.micSilentSince) state.micSilentSince = now;
    if (now - state.micSilentSince >= 1500) {
      state.micSilentSince = 0;
      if (now - state.micSilentWarnedAt > 30000) {
        state.micSilentWarnedAt = now;
        showBanner('Seu microfone parou de enviar áudio para a call '
          + '(contexto de áudio suspenso). Corrigindo sozinho…');
      }
      state.micForceRaw = true;
      recoverMic('contexto de audio suspenso no watchdog');
      return true;
    }
    return false;
  }
  const threshold = loadSettings().sensitivity || 0.035;
  const rawSpeaking = state.micRawLevel > threshold;
  const sentSpeaking = state.micLevel > threshold;
  const sentTrack = state.micStream.getAudioTracks
    ? state.micStream.getAudioTracks()[0] : null;
  const trackDead = !sentTrack || sentTrack.readyState !== 'live'
    || sentTrack.muted || !sentTrack.enabled;
  if (trackDead) {
    if (!state.micSilentSince) state.micSilentSince = now;
    if (now - state.micSilentSince > 1500) {
      state.micSilentSince = 0;
      recoverMic('trilha enviada morta/mutada');
      return true;
    }
    return false;
  }
  const lkPub = state.transportMode === 'livekit'
    ? state.lkMicPublication : null;
  const lkTrackMismatch = !!lkPub
    && lkPublishedMicTrack(lkPub) !== sentTrack;
  const lkMutedMismatch = !!lkPub && !!lkPub.isMuted;
  // Publicado mutado/divergente estando desmutado e erro mesmo sem
  // falar agora: nao esperar a pessoa falar para descobrir.
  if (lkTrackMismatch || lkMutedMismatch) {
    if (!state.micSilentSince) state.micSilentSince = now;
    if (now - state.micSilentSince > 1500) {
      state.micSilentSince = 0;
      addLogMessage('Microfone publicado no servidor nao bate com a '
        + 'trilha enviada (publicada=' + (lkPublishedMicTrack(lkPub)
          ? lkPublishedMicTrack(lkPub).id : 'nenhuma')
        + ', enviada=' + sentTrack.id + ', mutada=' + lkMutedMismatch
        + '). Recuperando.', true);
      state.micForceRaw = true;
      recoverMic('publicacao LiveKit divergente');
      return true;
    }
    return false;
  }
  if (!rawSpeaking && !sentSpeaking) {
    state.micSilentSince = 0;
    state.micSendBaseline.clear();
    return false;
  }
  // (baseline limpa no silencio: pacote antigo nao prova envio atual)
  // Falando: registra a linha de base de pacotes de cada peer conectado.
  let peersWithStats = 0;
  let packetsFlowing = false;
  for (const [remoteId, info] of state.voiceInfo.entries()) {
    if (!state.voiceCalls.has(remoteId) || typeof info.packetsSent !== 'number') continue;
    peersWithStats += 1;
    if (!state.micSendBaseline.has(remoteId)) {
      state.micSendBaseline.set(remoteId, info.packetsSent);
    } else if (info.packetsSent > state.micSendBaseline.get(remoteId)) {
      packetsFlowing = true;
    }
  }
  if (state.transportMode === 'livekit'
      && typeof state.lkMicStats.packetsSent === 'number'
      && state.participants.size > 0) {
    peersWithStats += 1;
    if (!state.micSendBaseline.has('livekit')) {
      state.micSendBaseline.set('livekit', state.lkMicStats.packetsSent);
    } else if (state.lkMicStats.packetsSent
        > state.micSendBaseline.get('livekit')) {
      packetsFlowing = true;
    }
  }
  const silentSent = rawSpeaking && !sentSpeaking && state.micProcessed;
  const noPackets = peersWithStats > 0 && !packetsFlowing
    && state.micSendBaseline.size > 0;
  if (!silentSent && !noPackets) {
    state.micSilentSince = 0;
    return false;
  }
  if (!state.micSilentSince) {
    state.micSilentSince = now;
    return false;
  }
  if (now - state.micSilentSince < 3500) return false;
  state.micSilentSince = 0;
  state.micSendBaseline.clear();
  if (now - state.micSilentWarnedAt > 30000) {
    state.micSilentWarnedAt = now;
    showBanner('Você está falando, mas seu microfone não está enviando '
      + 'áudio para a call. Tentando corrigir sozinho trocando para a '
      + 'trilha direta do microfone…');
    addLogMessage('Microfone silencioso no envio detectado (nível cru='
      + state.micRawLevel.toFixed(3) + ', nível enviado='
      + state.micLevel.toFixed(3) + ', pacotes fluindo='
      + (packetsFlowing ? 'sim' : 'não') + '). Recuperando.', true);
  }
  state.micForceRaw = true;
  recoverMic('envio silencioso detectado');
  setTimeout(() => {
    if (state.joined && !state.micSilentSince) showBanner('');
  }, 6000);
  return true;
}

async function refreshMicDevices() {
  const select = $('mic-device-select');
  if (!select) return;
  let allDevices = [];
  try {
    allDevices = await navigator.mediaDevices.enumerateDevices();
  } catch (e) { allDevices = []; }
  const devices = allDevices.filter((d) => d.kind === 'audioinput');
  const speakerSelect = $('speaker-device-select');
  if (speakerSelect) {
    const outputs = allDevices.filter((d) => d.kind === 'audiooutput');
    const currentSpeaker = loadSettings().speakerDeviceId || '';
    speakerSelect.textContent = '';
    const defOut = document.createElement('option');
    defOut.value = '';
    defOut.textContent = 'Alto-falante padrão do Windows';
    speakerSelect.appendChild(defOut);
    outputs.forEach((d, i) => {
      if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || ('Alto-falante ' + (i + 1));
      speakerSelect.appendChild(opt);
    });
    speakerSelect.value = currentSpeaker;
    const sinkSupported = typeof HTMLMediaElement !== 'undefined'
      && 'setSinkId' in HTMLMediaElement.prototype;
    speakerSelect.disabled = !sinkSupported;
    const note = $('speaker-note');
    if (note) {
      note.hidden = sinkSupported;
      note.textContent = sinkSupported ? ''
        : 'Este programa não consegue trocar o alto-falante aqui; use o padrão do Windows.';
    }
  }
  const current = state.micDeviceId || '';
  select.textContent = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'Microfone padrão do Windows';
  select.appendChild(def);
  let foundCurrent = !current;
  devices.forEach((d, i) => {
    if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return;
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || ('Microfone ' + (i + 1) + ' (permita o microfone para ver o nome)');
    select.appendChild(opt);
    if (d.deviceId === current) foundCurrent = true;
  });
  if (!foundCurrent) {
    const opt = document.createElement('option');
    opt.value = current;
    opt.textContent = 'Microfone escolhido antes (não encontrado agora)';
    select.appendChild(opt);
  }
  select.value = current;
}

/* Teste de microfone na tela inicial: medidor de nível ao vivo e,
   opcionalmente (desligado por padrão, para não dar eco), ouvir a si mesmo. */
const micTest = { stream: null, sentStream: null, ctx: null, analyser: null, raf: 0, audioEl: null };

function setMicTestUi(running) {
  const btn = $('mic-test-btn');
  if (btn) btn.textContent = running ? 'Parar teste' : 'Testar microfone';
  const box = $('mic-test-box');
  if (box) box.hidden = !running;
}

function stopMicTest() {
  if (micTest.raf) cancelAnimationFrame(micTest.raf);
  micTest.raf = 0;
  if (micTest.audioEl) { micTest.audioEl.srcObject = null; micTest.audioEl.remove(); micTest.audioEl = null; }
  if (micTest.sentStream && micTest.sentStream !== micTest.stream
      && micTest.sentStream !== state.micStream) {
    stopStreamTracks(micTest.sentStream);
  }
  micTest.sentStream = null;
  if (micTest.stream) {
    for (const track of micTest.stream.getTracks()) { try { track.stop(); } catch (e) {} }
    micTest.stream = null;
  }
  if (!state.joined) clearMicProcessingState();
  if (micTest.ctx) { try { micTest.ctx.close(); } catch (e) {} micTest.ctx = null; }
  micTest.analyser = null;
  const bar = $('mic-test-level');
  if (bar) bar.style.width = '0%';
  setMicTestUi(false);
}

async function toggleMicTest() {
  if (micTest.stream) { stopMicTest(); return; }
  const status = $('mic-test-status');
  try {
    if (status) status.textContent = 'Pedindo acesso ao microfone…';
    setMicTestUi(true);
    const stream = await navigator.mediaDevices.getUserMedia(micConstraints(state.micDeviceId));
    micTest.stream = stream;
    // Fora da call, o teste mostra/ouve a MESMA cadeia enviada
    // (inclui RNNoise). Na call, nao mexe na cadeia em uso.
    micTest.sentStream = state.joined && state.micStream
      ? state.micStream : await processMicStream(stream);
    if (micTest.sentStream !== stream && !stream.getAudioTracks()[0]) {
      micTest.stream = state.micRawStream || stream;
    }
    const track = stream.getAudioTracks()[0];
    const label = (track && track.label) || 'Microfone padrão do Windows';
    if (status) {
      status.textContent = 'Microfone em uso: ' + label + ' (supressão: ' + state.micNoiseModeActive + '). Fale alguma coisa e veja a barra mexer. Se a barra não mexer, troque o microfone na lista acima.';
    }
    await refreshMicDevices();
    micTest.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (micTest.ctx.state === 'suspended') micTest.ctx.resume().catch(() => {});
    const source = micTest.ctx.createMediaStreamSource(micTest.sentStream || stream);
    micTest.analyser = micTest.ctx.createAnalyser();
    micTest.analyser.fftSize = 512;
    source.connect(micTest.analyser);
    const data = new Uint8Array(micTest.analyser.frequencyBinCount);
    const draw = () => {
      if (!micTest.analyser) return;
      micTest.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      // sentStream ja passou pelo ganho/compressor: nao multiplicar de novo.
      const rms = Math.sqrt(sum / data.length);
      const bar = $('mic-test-level');
      if (bar) bar.style.width = Math.min(100, Math.round(rms * 320)) + '%';
      const segments = $('mic-test-segments');
      if (segments) {
        if (!segments.children.length) {
          for (let i = 0; i < 16; i++) {
            const seg = document.createElement('div');
            seg.className = 'mic-segment';
            segments.appendChild(seg);
          }
        }
        const lit = Math.round(Math.min(1, rms * 3.2) * segments.children.length);
        Array.from(segments.children).forEach((seg, i) => {
          seg.classList.toggle('on', i < lit);
          seg.classList.toggle('hot', i >= segments.children.length - 3);
        });
      }
      micTest.raf = requestAnimationFrame(draw);
    };
    draw();
    const hear = $('mic-test-hear');
    if (hear && hear.checked) startMicTestPlayback();
  } catch (err) {
    stopMicTest();
    setMicTestUi(true);
    if (status) {
      status.textContent = (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError'))
        ? 'O acesso ao microfone foi negado. Permita o microfone para o Call do Rato nas configurações do Windows (Privacidade > Microfone) e teste de novo.'
        : 'Não foi possível testar o microfone: ' + (err && err.message ? err.message : err);
    }
  }
}

function startMicTestPlayback() {
  if (!micTest.stream || micTest.audioEl) return;
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.volume = loadSettings().speakerVolume;
  audio.muted = false;
  audio.srcObject = micTest.sentStream || micTest.stream;
  if (loadSettings().speakerDeviceId && typeof audio.setSinkId === 'function') {
    audio.setSinkId(loadSettings().speakerDeviceId).catch(() => {});
  }
  $('audio-sink').appendChild(audio);
  micTest.audioEl = audio;
  audio.play().catch(() => {});
}

function stopMicTestPlayback() {
  if (micTest.audioEl) { micTest.audioEl.srcObject = null; micTest.audioEl.remove(); micTest.audioEl = null; }
}

/* ---------------- PeerJS: criação e eventos ---------------- */

/* Registro e teto de peers P2P (1.7.1): o erro de campo "Cannot
   create so many PeerConnections" vinha de peers/conexões criados em
   ciclos de entrada/sonda sem destruição garantida. Agora TODO Peer
   nasce registrado, tem teto de vivos ao mesmo tempo e só morre por
   destroyPeer (fecha as conexões dele e tira do registro). */
const MAX_LIVE_PEERS = 10;
function livePeerCount() {
  for (const peer of Array.from(state.livePeers)) {
    if (!peer || peer.destroyed) state.livePeers.delete(peer);
  }
  return state.livePeers.size;
}
function liveConnCount() {
  let total = 0;
  for (const peer of state.livePeers) {
    if (!peer || peer.destroyed) continue;
    if (peer.connections && typeof peer.connections === 'object') {
      for (const list of Object.values(peer.connections)) {
        total += Array.isArray(list) ? list.length : 1;
      }
    } else if (peer.conns && typeof peer.conns.size === 'number') {
      total += peer.conns.size;
    }
  }
  return total;
}
function closeConn(conn) {
  if (!conn) return;
  try { conn.close(); } catch (e) {}
  // Fecha também o RTCPeerConnection por baixo: conexão que nunca
  // abriu nem sempre libera o PC só com close() do PeerJS.
  try {
    const pc = conn.peerConnection;
    if (pc && pc.signalingState !== 'closed') pc.close();
  } catch (e) {}
}
function destroyPeer(peer) {
  if (!peer) return;
  const wasLive = state.livePeers.delete(peer);
  if (peer.connections && typeof peer.connections === 'object') {
    for (const list of Object.values(peer.connections)) {
      for (const conn of (Array.isArray(list) ? list : [list])) closeConn(conn);
    }
  }
  if (peer.conns && typeof peer.conns.forEach === 'function') {
    peer.conns.forEach((conn) => closeConn(conn));
  }
  if (!peer.destroyed) {
    try { peer.destroy(); } catch (e) {}
    if (wasLive) state.peerStats.destroyed += 1;
  }
}
function closeAllCallConns() {
  for (const map of [state.dataConns, state.voiceCalls,
      state.screenOutCalls, state.screenInCalls]) {
    for (const conn of map.values()) closeConn(conn);
    map.clear();
  }
}
// P2P só pode nascer se: servidor não configurado/desligado, OU o
// LiveKit já falhou nesta entrada (fallback único), OU já estou numa
// call P2P aberta antes de configurar o servidor (não derruba a call).
function p2pAllowed() {
  if (!liveKitConfig().configured) return true;
  if (state.lkFallbackArmed) return true;
  if (state.joined && state.transportMode === 'p2p' && state.peer
      && !state.peer.destroyed) return true;
  return false;
}
function serverModeBlocksP2p() { return !p2pAllowed(); }

async function createPeer(id, label) {
  if (serverModeBlocksP2p()) {
    state.peerStats.refused += 1;
    const typed = new Error('Modo servidor (LiveKit) configurado: '
      + 'entrada direta (P2P) não inicia enquanto o servidor não falhar.');
    typed.type = 'server-mode';
    throw typed;
  }
  if (livePeerCount() >= MAX_LIVE_PEERS) {
    state.peerStats.refused += 1;
    entryTimelineLog('teto de peers P2P vivos atingido ('
      + MAX_LIVE_PEERS + '); recusando novo peer ' + (label || id));
    const typed = new Error('Muitas conexões de entrada ao mesmo '
      + 'tempo; aguardando as anteriores fecharem.');
    typed.type = 'peer-cap';
    throw typed;
  }
  const iceServers = await buildIceServers();
  // Reconfere depois do await: outra tentativa pode ter enchido o teto
  // ou o modo servidor pode ter assumido nesse meio-tempo.
  if (serverModeBlocksP2p() || livePeerCount() >= MAX_LIVE_PEERS) {
    state.peerStats.refused += 1;
    const typed = new Error('Entrada direta (P2P) segurada pelo '
      + 'modo servidor ou pelo teto de conexões.');
    typed.type = serverModeBlocksP2p() ? 'server-mode' : 'peer-cap';
    throw typed;
  }
  const peer = new Peer(id, {
    host: '0.peerjs.com',
    port: 443,
    path: '/',
    secure: true,
    debug: 1,
    // 'all' = prefere conexão direta; o relay TURN é só o plano B.
    config: { iceServers: iceServers, iceTransportPolicy: 'all' }
  });
  peer._calltelaLabel = label || id;
  state.livePeers.add(peer);
  state.peerStats.created += 1;
  state.peerStats.peak = Math.max(state.peerStats.peak, state.livePeers.size);
  if (typeof peer.on === 'function') {
    peer.on('close', () => { state.livePeers.delete(peer); });
  }
  return peer;
}

function waitPeerOpen(peer, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs || 15000);
    peer.once('open', (id) => { clearTimeout(timer); resolve(id); });
    peer.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function setupPeerEvents(peer) {
  if (!peer || peer._calltelaEventsSetup) return;
  peer._calltelaEventsSetup = true;
  peer.on('connection', (conn) => {
    // Sonda de presença: só lista, sem participante/som/chat/mídia.
    if (isRosterProbeConn(conn)) { setupRosterProbeConn(conn); return; }
    setupDataConn(conn, true);
  });
  peer.on('call', (call) => handleIncomingCall(call));
  peer.on('disconnected', () => {
    if (!state.leaving && state.joined) {
      if (!state.netDroppedAt) state.netDroppedAt = Date.now();
      showBanner('A conexão de sinalização caiu. Tentando reconectar… quem já está na call continua conectado.');
      try { peer.reconnect(); } catch (e) { /* segue tentando pelo usuário */ }
      setTimeout(() => {
        if (state.joined && !state.leaving
            && (!state.peer || state.peer.disconnected || state.peer.destroyed)) {
          scheduleAutoRejoin('sinalizacao nao voltou');
        }
      }, 20000);
    }
  });
  peer.on('open', () => { if (state.joined) showBanner(''); });
  peer.on('error', (err) => {
    if (state.leaving) return;
    // Varredura de slots de espera: slot vazio gera peer-unavailable
    // esperado — resolve a tentativa da varredura sem toast.
    if (err && err.type === 'peer-unavailable'
        && state.slotCheckFailQueue.length) {
      // Varredura paralela: o erro é de um slot vazio, não do slot
      // ocupado cuja conexão está abrindo. Cada callback diz se o
      // erro é dele (id na mensagem / conexão ainda não abriu).
      const queue = state.slotCheckFailQueue.slice();
      for (const fail of queue) {
        if (fail('peer-unavailable', err)) break;
      }
      state.slotCheckFail = state.slotCheckFailQueue[0] || null;
      return;
    }
    if (err && err.type === 'peer-unavailable' && state.slotCheckFail) {
      const fail = state.slotCheckFail;
      state.slotCheckFail = null;
      fail('peer-unavailable');
      return;
    }
    if (err && err.type === 'peer-unavailable'
        && state.entryGuestFailQueue.length) {
      const queue = state.entryGuestFailQueue.slice();
      for (const fail of queue) {
        if (fail('peer-unavailable', err)) break;
      }
      return;
    }
    if (err && err.type === 'peer-unavailable' && state.entryProbeFail) {
      const fail = state.entryProbeFail;
      state.entryProbeFail = null;
      fail('peer-unavailable');
      return;
    }
    if (!state.joined) return; // erros da entrada são tratados no fluxo de criar/entrar
    // Fusão de call duplicada: eu abri a call sozinho, minha conexão com
    // o broker caiu e outra pessoa reivindicou a entrada do grupo. Em
    // vez de ficar numa call separada, saio e entro na call dela.
    if (err && err.type === 'unavailable-id'
        && state.entryMode === 'group' && state.isHost
        && state.myId === hostPeerId(currentCallCode())
        && state.participants.size === 0
        && Date.now() - state.autoMergeAt > 60000) {
      state.autoMergeAt = Date.now();
      const group = currentCallGroup()
        || { name: state.groupName, code: state.roomCode };
      addChatMessage('', 'Outra pessoa abriu a entrada desta sala. '
        + 'Entrando na call dela para ficarem todos juntos…', true);
      leaveCall();
      setTimeout(() => enterGroup(group), 1100);
      return;
    }
    if (err && err.type === 'peer-unavailable') {
      // Rotina (reconexão/slot vazio/pessoa saiu): sem aviso no chat.
    } else if (err && (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error')) {
      showBanner('Problema de conexão com o servidor de sinalização. Verifique sua internet; quem já está na call pode continuar falando.');
    } else {
      toast('Erro de conexão: ' + (err && err.type ? err.type : 'desconhecido'));
    }
  });
}

/* ---------------- conexões de dados (presença/chat) ---------------- */

function dataConnLooksDead(conn, remoteId) {
  if (!conn || !conn.open) return true;
  const pc = conn.peerConnection;
  if (pc && (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed'
      || pc.iceConnectionState === 'disconnected'
      || pc.connectionState === 'failed' || pc.connectionState === 'closed'
      || pc.connectionState === 'disconnected')) {
    return true;
  }
  const p = state.participants.get(remoteId);
  if (p && p.lastSeenAt && Date.now() - p.lastSeenAt > 10000) return true;
  return false;
}

function handleDataConnGone(remoteId, conn) {
  if (state.dataConns.get(remoteId) !== conn) return;
  state.dataConns.delete(remoteId);
  if (state.leaving || !state.joined || !state.participants.has(remoteId)) return;
  const p = state.participants.get(remoteId);
  // Quem acabou de entrar pode perder a conexão iniciada por ele e
  // ganhar outra iniciada por quem já estava dentro segundos depois
  // (entrada reversa/malha): carência curta antes de remover, para a
  // lista não piscar nem derrubar voz/tela à toa.
  if (p.joinedAt && Date.now() - p.joinedAt < 30000) {
    // Tenta reconectar iniciando por mim (sentido reverso) antes de
    // remover: a conexão que caiu era a iniciada por quem chegou.
    setTimeout(() => {
      if (!state.leaving && state.joined
          && state.participants.has(remoteId)
          && state.dataInitiatorPref.get(remoteId) !== 'remote'
          && !(state.dataConns.get(remoteId)
            && state.dataConns.get(remoteId).open)) {
        connectDataTo(remoteId, { reverseJoin: true });
      }
    }, 1200);
    setTimeout(() => {
      if (state.leaving || !state.joined) return;
      const person = state.participants.get(remoteId);
      if (!person) return;
      const current = state.dataConns.get(remoteId);
      if (current && current.open) return;
      if (Date.now() - (person.lastSeenAt || 0) < 4000) return;
      removeParticipant(remoteId, true);
    }, 5000);
    return;
  }
  removeParticipant(remoteId, true);
}

function attachDataPcMonitoring(remoteId, conn, tries) {
  const pc = conn && conn.peerConnection;
  if (!pc) {
    if ((tries || 0) < 20 && state.dataConns.get(remoteId) === conn) {
      setTimeout(() => attachDataPcMonitoring(remoteId, conn, (tries || 0) + 1), 500);
    }
    return;
  }
  if (conn._calltelaDataMonitored) return;
  conn._calltelaDataMonitored = true;
  const onState = () => {
    if (state.dataConns.get(remoteId) !== conn) return;
    const ice = pc.iceConnectionState;
    const connection = pc.connectionState;
    if (ice === 'failed' || ice === 'closed'
        || connection === 'failed' || connection === 'closed') {
      handleDataConnGone(remoteId, conn);
    }
    // 'disconnected' pode se recuperar; o heartbeat/stale de 15s decide.
  };
  try {
    pc.addEventListener('iceconnectionstatechange', onState);
    pc.addEventListener('connectionstatechange', onState);
  } catch (e) { /* close/error/heartbeat ainda cobrem */ }
}

function setupDataConn(conn, incoming) {
  if (isRosterProbeConn(conn)) { setupRosterProbeConn(conn); return conn; }
  const remoteId = conn.peer;
  const existing = state.dataConns.get(remoteId);
  if (existing && existing !== conn && existing.open
      && existing.metadata
      && existing.metadata.calltela === 'reverse-join'
      && conn.metadata && conn.metadata.calltela === 'reverse-join') {
    // Duas conexões reversas ao mesmo tempo: a primeira vence, a
    // segunda não derruba a que já está de pé.
    try { conn.close(); } catch (e) {}
    return existing;
  }
  if (existing && existing !== conn && existing.open
      && existing._calltelaProven
      && !dataConnLooksDead(existing, remoteId)) {
    try { conn.close(); } catch (e) {}
    return existing;
  }
  if (existing && existing !== conn) {
    // Conexão antiga morta/presa — ou aberta mas ainda NÃO comprovada
    // (nenhum dado voltou por ela: é a conexão iniciada por mim que
    // pode cair em seguida) — não pode bloquear a nova, principalmente
    // a iniciada pela outra pessoa (sentido que fecha entre as redes).
    state.dataConns.delete(remoteId);
    try { existing.close(); } catch (e) {}
  }
  conn._calltelaIncoming = !!incoming;
  conn._calltelaCreatedAt = Date.now();
  state.dataConns.set(remoteId, conn);
  if (incoming && state.isHost && state.joined && !state.participants.has(remoteId)) {
    toast('Alguém está entrando na sala…');
  }

  conn.on('open', () => {
    touchParticipant(remoteId);
    const reverseJoin = !!(conn.metadata
      && conn.metadata.calltela === 'reverse-join');
    if (!incoming || reverseJoin) {
      // Saindo: hello normal. Entrando pela entrada reversa (quem
      // está dentro iniciou a conexão comigo): mando meu hello por
      // esta conexão para receber o welcome de volta por ela.
      try { conn.send(presencePayload('hello')); } catch (e) {}
    }
  });
  conn.on('data', (msg) => {
    conn._calltelaProven = true;
    if (conn.metadata && conn.metadata.calltela === 'reverse-join') {
      state.dataInitiatorPref.set(remoteId, incoming ? 'remote' : 'me');
    }
    handleDataMessage(remoteId, msg);
  });
  conn.on('close', () => handleDataConnGone(remoteId, conn));
  conn.on('error', () => {
    // Erro pode ser transitório: dá uma carência curta para uma conexão
    // nova/heartbeat aparecer; senão o participante é fantasma.
    setTimeout(() => {
      if (state.dataConns.get(remoteId) !== conn) return;
      const p = state.participants.get(remoteId);
      if (!conn.open || (p && Date.now() - (p.lastSeenAt || 0) > 8000)) {
        handleDataConnGone(remoteId, conn);
      }
    }, 3000);
  });
  attachDataPcMonitoring(remoteId, conn, 0);
  return conn;
}

function connectDataTo(remoteId, opts) {
  if (state.transportMode === 'livekit' || serverModeBlocksP2p()) return null;
  if (!remoteId || remoteId === state.myId || !state.peer) return null;
  let existing = state.dataConns.get(remoteId);
  if (existing && opts && opts.reverseJoin && existing._calltelaIncoming
      && !(existing.metadata
        && existing.metadata.calltela === 'reverse-join')) {
    // Conexão atual foi iniciada pela outra pessoa e pode ser
    // justamente a que cai entre as redes (hello chega, welcome se
    // perde). Para a entrada/malha reversa, troco por uma iniciada
    // por mim em vez de reutilizar a condenada.
    state.dataConns.delete(remoteId);
    try { existing.close(); } catch (e) {}
    existing = null;
  }
  if (existing && existing.open && !dataConnLooksDead(existing, remoteId)) {
    try { existing.send(presencePayload('hello')); } catch (e) {}
    return existing;
  }
  if (existing && !existing.open && !existing.closed
      && Date.now() - (existing._calltelaCreatedAt || 0) < 12000) {
    // Conexão ainda abrindo: reutiliza. Antes, o heartbeat de 5s
    // criava um RTCPeerConnection novo para cada participante cuja
    // conexão não tinha aberto ainda — churn que somava no teto.
    return existing;
  }
  if (existing) {
    state.dataConns.delete(remoteId);
    closeConn(existing);
  }
  const connOpts = { reliable: true };
  if (opts && opts.reverseJoin) {
    connOpts.metadata = {
      calltela: 'reverse-join',
      appVersion: ownAppVersion(),
      nonce: String(opts.nonce || '').slice(0, 40)
    };
  }
  const conn = state.peer.connect(remoteId, connOpts);
  setupDataConn(conn, false);
  return conn;
}

function recordGhostEviction(p, reason) {
  state.ghostEvictions.push({
    name: (p && p.name) || '?', reason: String(reason || '').slice(0, 80),
    at: Date.now()
  });
  if (state.ghostEvictions.length > 12) state.ghostEvictions.shift();
  entryTimelineLog('fantasma removido: ' + ((p && p.name) || '?')
    + ' (' + reason + ')');
}
function cleanupSameNameGhosts(name, exceptId, identity) {
  // Reentrada da MESMA pessoa (personId igual, sessao nova) substitui
  // o fantasma na hora, mesmo se a conexao antiga parecer aberta
  // (meio-aberta apos queda de internet). Mesmo nome sem personId:
  // so remove se a conexao morreu/parou de dar sinal, para nao tirar
  // duas pessoas ativas com o mesmo nome.
  const normalized = String(name || '').trim().toLowerCase();
  const personId = identity && /^[a-z0-9]{8,32}$/.test(String(identity.personId || ''))
    ? String(identity.personId) : '';
  const sessionId = identity && identity.sessionId
    ? String(identity.sessionId) : '';
  for (const [id, p] of Array.from(state.participants.entries())) {
    if (id === exceptId) continue;
    const samePerson = personId && p.personId === personId
      && (!sessionId || !p.sessionId || p.sessionId !== sessionId);
    if (samePerson) {
      const incomingClaim = sanitizeCallClaim(identity && identity.callClaim);
      if (incomingClaim && p.callClaim
          && compareCallClaims(incomingClaim, p.callClaim) < 0) {
        continue; // quem ja esta tem claim mais novo: nao derruba
      }
      state.sessionTakeovers += 1;
      recordGhostEviction(p, 'mesma pessoa reentrou com sessao nova');
      removeParticipant(id, false, { silentSound: true });
      continue;
    }
    if (!normalized) continue;
    if (String(p.name || '').trim().toLowerCase() !== normalized) continue;
    const conn = state.dataConns.get(id);
    const stale = Date.now()
      - Math.max(p.lastSeenAt || 0, p.lastMediaAt || 0) > PARTICIPANT_STALE_MS;
    if (!conn || dataConnLooksDead(conn, id) || stale) {
      recordGhostEviction(p, 'mesmo nome sem sinal recente');
      removeParticipant(id, false, { silentSound: true });
    }
  }
}
function evictStaleParticipants(now) {
  now = now || Date.now();
  // No modo servidor quem manda é a lista do LiveKit (participant-
  // Disconnected); não expulsar por heartbeat atrasado.
  if (state.transportMode === 'livekit') {
    for (const p of state.participants.values()) p.lastSeenAt = now;
    return 0;
  }
  let evicted = 0;
  for (const [remoteId, p] of Array.from(state.participants.entries())) {
    const lastActivity = Math.max(p.lastSeenAt || 0, p.lastMediaAt || 0);
    const noHeartbeatMs = now - (p.lastSeenAt || 0);
    // Sem dados nem midia por 15s = fantasma. Sem heartbeat de dados
    // por 45s tambem sai, mesmo com midia velha fluindo, e libera a
    // entrada se era ele quem segurava (removeParticipant repara).
    if ((lastActivity && now - lastActivity > PARTICIPANT_STALE_MS)
        || (p.lastSeenAt && noHeartbeatMs > 45000)) {
      recordGhostEviction(p, 'sem sinal ha '
        + Math.round((now - lastActivity) / 1000) + 's');
      removeParticipant(remoteId, true);
      evicted += 1;
    }
  }
  return evicted;
}

// Lista de quem já está na call para o welcome de quem chega
// (fantasmas sem sinal recente ficam de fora).
function buildWelcomeParticipants(remoteId) {
  const now = Date.now();
  const profile = loadProfile();
  return [{
    id: state.myId, name: state.myName, muted: state.muted, inCall: true,
    sharing: state.sharing,
    shareSessionId: state.sharing ? state.shareSessionId : null,
    isHost: !!(state.isHost || state.discoveryPeer || state.entryPeers.size),
    hostOnline: !!state.hostOnlineActive,
    lastSeenAgeMs: 0, profileHash: profileHash(),
    appVersion: ownAppVersion(),
    handle: profile.handle || '', status: profile.status || '',
    personId: profile.personId || '', sessionId: state.mySessionId || '',
    account: ownAccountKey(),
    callClaim: state.joined ? ownCallClaimPayload() : null,
    accent: validAccent(profile.accent, profile.displayName)
  }].concat(Array.from(state.participants.values())
    .filter((p) => p.id !== remoteId
      && now - Math.max(p.lastSeenAt || 0, p.lastMediaAt || 0)
        <= PARTICIPANT_STALE_MS)
    .map((p) => ({
      id: p.id, name: p.name, inCall: p.inCall !== false,
      muted: p.inCall === false ? false : p.muted,
      sharing: p.inCall === false ? false : p.sharing,
      shareSessionId: p.shareSessionId || null, isHost: p.isHost,
      hostOnline: !!p.hostOnline,
      profileHash: p.profileHash || null,
      appVersion: p.appVersion || '',
      personId: p.personId || '', sessionId: p.sessionId || '',
      account: p.account || '', callClaim: p.callClaim || null,
      handle: (p.profile && p.profile.handle) || '',
      status: (p.profile && p.profile.status) || '',
      presenceStatus: sanitizePresenceStatus(p.presenceStatus || (p.profile && p.profile.presenceStatus)),
      accent: (p.profile && p.profile.accent) || '',
      lastSeenAgeMs: Math.max(0, now - (p.lastSeenAt || now))
    })));
}
function welcomePayload(remoteId, entryId, discovery) {
  return {
    type: 'welcome',
    hostId: entryId || state.myId,
    hostMainId: state.myId,
    discovery: !!discovery,
    participants: buildWelcomeParticipants(remoteId),
    groupIdentity: state.entryMode === 'group' && currentCallGroup()
      ? groupIdentityPayload(currentCallGroup()) : null,
    appVersion: ownAppVersion()
  };
}

function handleDataMessage(remoteId, msg) {
  if (!msg || typeof msg !== 'object') return;
  touchParticipant(remoteId);
  // 1.7.30: claim na presenca vale igual a mensagem dedicada (quem
  // perdeu o broadcast converge pelo heartbeat de estado).
  if (msg.type !== 'call-takeover' && msg.callClaim) {
    handleCallTakeoverClaim(msg.callClaim, remoteId);
  }
  // Primeira mensagem de alguém novo comigo já dentro: anúncio de
  // entrada fica pendente até confirmar (ver deferJoinAnnounce).
  // Mensagem seguinte dele (estado/perfil/chat) confirma com atraso
  // curto, se a conexão continuar viva.
  const knownSender = state.participants.get(remoteId);
  if (state.joined && !state.leaving && remoteId !== state.myId
      && msg.inCall !== false
      && !(knownSender && knownSender.inCall === false && msg.inCall !== true)
      && msg.type !== 'roster-probe' && msg.type !== 'welcome'
      && msg.type !== 'peer-joined' && msg.type !== 'participant-left'
      && msg.type !== 'call-takeover') {
    if (!state.participants.has(remoteId)
        && !state.pendingJoinAnnounce.has(remoteId)
        && !state.soundPresence.has(remoteId)) {
      deferJoinAnnounce(remoteId, msg.name, { broadcast: msg.type === 'hello' });
    } else if (state.pendingJoinAnnounce.has(remoteId)
        && msg.type !== 'hello') {
      setTimeout(() => confirmJoinAnnounce(remoteId, 1200), 30);
    }
  }
  switch (msg.type) {
    case 'roster-probe': {
      // Sonda sem metadados preservados: responde a lista e encerra,
      // sem adicionar participante nem tocar som/chat.
      const probeConn = state.dataConns.get(remoteId);
      state.dataConns.delete(remoteId);
      if (probeConn) handleRosterProbe(probeConn, msg);
      break;
    }
    case 'hello': {
      const wasKnown = state.participants.has(remoteId);
      // Hello de quem ainda não é participante = entrada em andamento:
      // varre os slots reversos já, caso o caminho dele seja o reverso.
      if (!wasKnown && state.joined && state.entryMode === 'group'
          && state.transportMode !== 'livekit') {
        triggerJoinSlotScan('hello de quem chega');
      }
      // Quem segura a entrada responde welcome a TODO hello, inclusive
      // de quem já era conhecido: se o primeiro welcome se perdeu e a
      // pessoa tenta de novo com o mesmo id, ela não pode ficar sem
      // resposta até desistir e abrir uma call separada. No grupo,
      // QUALQUER pessoa já dentro responde welcome (1.1.1): é o que
      // permite a entrada reversa, em que quem está dentro inicia a
      // conexão com quem espera no slot e o welcome volta por ela.
      // O anúncio "entrou" (som/chat/peer-joined) só vai depois da
      // confirmação de entrada (deferJoinAnnounce), sem duplicar e
      // sem "entrou e saiu" de conexão que cai em seguida.
      if (state.joined && (state.isHost || state.entryMode === 'group')) {
        cleanupSameNameGhosts(msg.name, remoteId, msg);
      }
      upsertParticipant(remoteId, { name: msg.name, inCall: msg.inCall, muted: msg.muted, sharing: msg.sharing, shareSessionId: msg.shareSessionId || null, stateSeq: msg.stateSeq, profileHash: msg.profileHash, handle: msg.handle, status: msg.status, presenceStatus: msg.presenceStatus, accent: msg.accent, appVersion: msg.appVersion, hostOnline: msg.hostOnline, personId: msg.personId, sessionId: msg.sessionId, account: msg.account, callClaim: msg.callClaim, watching: msg.watching });
      const conn = state.dataConns.get(remoteId);
      if (conn && conn.open) {
        if (state.joined && (state.isHost || state.entryMode === 'group')) {
          try { conn.send(welcomePayload(remoteId, state.myId, false)); } catch (e) {}
        } else {
          try { conn.send(presencePayload('state')); } catch (e) {}
        }
      }
      if (msg.sharing) {
        ensurePendingRemoteShare(remoteId, msg.name, msg.shareSessionId || null);
        maybePullScreen(remoteId);
      }
      maybeCallVoice(remoteId);
      checkRemoteVersion(remoteId, msg.appVersion, msg.name,
        { protocol: msg.protocol, platform: msg.platform });
      maybeRequestProfile(remoteId, msg.profileHash);
      sendProfileTo(remoteId);
      maybeRequestGroupIdentity(remoteId, msg.groupIdentityHash);
      sendGroupIdentityTo(remoteId);
      publishMemberRoster(remoteId);
      requestMemberRoster(remoteId);
      setTimeout(() => sendChatHistoryTo(remoteId), 600);
      rememberKnownMember(participantPerson(state.participants.get(remoteId) || { id: remoteId, name: msg.name }));
      if (state.sharing && state.screenStream) {
        announceShareStart(remoteId);
        maybeProactivePush(remoteId);
      }
      break;
    }
    case 'welcome': {
      if (state.joined) break;
      // Corrida de entrada (1.4.1): o primeiro welcome vence e diz
      // qual caminho fechou, para lembrar e cancelar os outros.
      if (state.entryRace && !state.entryRace.settled) {
        const raceConn = state.dataConns.get(remoteId);
        const callCode = currentCallCode();
        let winPath = 'reverse';
        if (raceConn && (raceConn._calltelaIncoming
            || (raceConn.metadata
              && raceConn.metadata.calltela === 'reverse-join'))) {
          // Quem já estava dentro iniciou a conexão: reversa, mesmo
          // que o id de quem conectou seja o da entrada principal.
          winPath = 'reverse';
        } else if (remoteId === hostPeerId(callCode)) {
          winPath = 'guest-main';
        } else {
          const alt = String(remoteId || '').match(/-e(\d+)$/);
          if (alt && String(remoteId).startsWith(hostPeerId(callCode))) {
            winPath = 'guest-alt' + alt[1];
          }
        }
        state.entryRace.winPath = winPath;
        state.entryRace.winRemoteId = remoteId;
        state.entryWinningPath = winPath;
      }
      state.hostId = msg.hostId;
      const seenIds = new Set();
      const ownPersonId = (loadProfile() || {}).personId || '';
      const welcomeList = (Array.isArray(msg.participants)
        ? msg.participants.slice(0, 64) : []).filter((p) => {
        if (!p || !p.id || p.id === state.myId || seenIds.has(p.id)) return false;
        if (ownPersonId && p.personId === ownPersonId) return false;
        const personKey = p.personId || p.id;
        if (seenIds.has(personKey)) return false;
        seenIds.add(p.id); seenIds.add(personKey);
        if (typeof p.lastSeenAgeMs === 'number'
            && p.lastSeenAgeMs > PARTICIPANT_STALE_MS) return false;
        return true;
      });
      for (const p of welcomeList) {
        if (p.callClaim) noteSeenCallClaim(p.callClaim);
        upsertParticipant(p.id, p);
        if (p.sharing) ensurePendingRemoteShare(p.id, p.name, p.shareSessionId || null);
      }
      if (msg.discovery) state.discoveryConnId = msg.hostId;
      if (msg.groupIdentity) {
        applyRemoteGroupIdentity(msg.hostMainId || msg.hostId, msg.groupIdentity);
      }
      checkRemoteVersion(msg.hostMainId || msg.hostId, msg.appVersion,
        'Quem abriu a call', { banner: true });
      for (const p of welcomeList) {
        checkRemoteVersion(p.id, p.appVersion, p.name);
      }
      if (state.entryMode === 'group') {
        state.groupHostId = msg.hostMainId || msg.hostId || null;
        state.groupDiscoveryState = 'other';
      }
      finishJoin();
      for (const p of welcomeList) {
        connectDataTo(p.id);
        maybeCallVoice(p.id);
        maybeRequestProfile(p.id, p.profileHash);
        setTimeout(() => sendProfileTo(p.id), 400);
        setTimeout(() => sendGroupIdentityTo(p.id), 500);
        if (p.sharing) maybePullScreen(p.id);
      }
      if (msg.discovery && msg.hostId !== msg.hostMainId) {
        // A conexão com a descoberta já cumpriu o papel; presença/voz/tela
        // seguem direto com as pessoas da lista (sem fantasma). Se quem
        // segura a entrada é a própria pessoa (abriu a call), esta
        // conexão É o canal de dados com ela — não fecha.
        const discoveryConn = state.dataConns.get(msg.hostId);
        if (discoveryConn) {
          state.dataConns.delete(msg.hostId);
          setTimeout(() => { try { discoveryConn.close(); } catch (e) {} }, 300);
        }
      }
      break;
    }
    case 'peer-joined': {
      if (msg.peer && msg.peer.id !== state.myId && !state.participants.has(msg.peer.id)) {
        // Anúncio só após confirmar conexão com quem chegou (sem
        // "entrou e saiu" se ele cair antes de conectar comigo).
        if (msg.peer.inCall !== false) {
          deferJoinAnnounce(msg.peer.id, msg.peer.name, { broadcast: false });
        }
        upsertParticipant(msg.peer.id, {
          name: msg.peer.name, inCall: msg.peer.inCall, muted: msg.peer.muted,
          sharing: msg.peer.sharing, shareSessionId: msg.peer.shareSessionId || null,
          appVersion: msg.peer.appVersion || '',
          account: msg.peer.account, callClaim: msg.peer.callClaim,
          personId: msg.peer.personId
        });
        checkRemoteVersion(msg.peer.id, msg.peer.appVersion, msg.peer.name);
        if (msg.peer.sharing) {
          ensurePendingRemoteShare(msg.peer.id, msg.peer.name, msg.peer.shareSessionId || null);
          maybePullScreen(msg.peer.id);
        }
        // Eu inicio a conexão de dados com quem chegou (sentido
        // reverso): se o sentido dele para mim falha entre as redes,
        // o meu para ele pode fechar, igual na entrada reversa.
        connectDataTo(msg.peer.id, { reverseJoin: true });
        maybeCallVoice(msg.peer.id);
        if (state.sharing && state.screenStream) {
          setTimeout(() => {
            if (state.sharing && state.screenStream && state.participants.has(msg.peer.id)) {
              announceShareStart(msg.peer.id);
              maybeProactivePush(msg.peer.id);
            }
          }, 2500);
        }
      }
      break;
    }
    case 'state': {
      upsertParticipant(remoteId, { name: msg.name, inCall: msg.inCall, muted: msg.muted, sharing: msg.sharing, shareSessionId: msg.shareSessionId || null, stateSeq: msg.stateSeq, profileHash: msg.profileHash, handle: msg.handle, status: msg.status, presenceStatus: msg.presenceStatus, accent: msg.accent, appVersion: msg.appVersion, hostOnline: msg.hostOnline, personId: msg.personId, sessionId: msg.sessionId, account: msg.account, callClaim: msg.callClaim, watching: msg.watching });
      reconcileRelayedPeers(msg.peers, remoteId);
      maybeRequestProfile(remoteId, msg.profileHash);
      checkRemoteVersion(remoteId, msg.appVersion, msg.name,
        { protocol: msg.protocol, platform: msg.platform });
      maybeRequestGroupIdentity(remoteId, msg.groupIdentityHash);
      if (msg.sharing) {
        ensurePendingRemoteShare(remoteId, msg.name, msg.shareSessionId || null);
        maybePullScreen(remoteId);
      }
      break;
    }
    case 'screen-push-request': {
      // Espectador pediu o caminho em que quem transmite inicia (push):
      // ou é o caminho lembrado como bom, ou o pull falhou sem frames.
      if (state.sharing && state.screenStream
          && (!msg.shareSessionId || msg.shareSessionId === state.shareSessionId)) {
        announceShareStart(remoteId);
        callScreenTo(remoteId);
      }
      break;
    }
    case 'screen-ok': {
      // Espectador confirmou frames: aprendo quem inicia bem entre nós.
      if (msg.mode === 'pull' || msg.mode === 'push') {
        rememberInitiator(remoteId, msg.mode === 'push' ? 'me' : 'remote', 'screen-ok');
        const entry = state.screenOutAttempts.get(remoteId);
        if (entry && (!msg.shareSessionId || entry.sessionId === msg.shareSessionId)) {
          entry.mode = msg.mode;
          entry.lastReason = 'ok (frames no espectador)';
          const last = entry.attemptLog && entry.attemptLog[entry.attemptLog.length - 1];
          if (last && last.mode === msg.mode) last.reason = 'ok (frames)';
        }
      }
      break;
    }
    case 'share-start': {
      const pBefore = state.participants.get(remoteId);
      const isNewSession = !pBefore || !pBefore.sharing
        || (msg.shareSessionId && pBefore.shareSessionId !== msg.shareSessionId);
      upsertParticipant(remoteId, {
        name: msg.name, inCall: msg.inCall, muted: msg.muted, sharing: true,
        shareSessionId: msg.shareSessionId || null, stateSeq: msg.stateSeq
      });
      // share-start explícito (inclusive retry de quem transmite) sempre
      // libera a criação do tile para esta sessão.
      state.suppressedShares.delete(remoteId);
      ensurePendingRemoteShare(remoteId, msg.name, msg.shareSessionId || null);
      maybePullScreen(remoteId);
      if (isNewSession && state.joined) {
        const p = state.participants.get(remoteId);
        addChatMessage('', (msg.name || (p && p.name) || 'Alguém') + ' começou a transmitir a tela.', true);
      }
      break;
    }
    case 'share-stop': {
      const p = state.participants.get(remoteId);
      const wasSharing = !!(p && p.sharing) || state.shares.has(remoteId);
      // Atualiza presença mesmo se a chamada de mídia já tiver fechado.
      upsertParticipant(remoteId, {
        name: msg.name, inCall: msg.inCall, muted: msg.muted, sharing: false,
        shareSessionId: null, stateSeq: msg.stateSeq
      });
      const removed = removeRemoteShare(remoteId, {
        closeCall: true, sessionId: msg.shareSessionId || null
      });
      if ((wasSharing || removed) && state.joined) {
        addChatMessage('', (msg.name || (p && p.name) || 'Alguém') + ' parou de transmitir a tela.', true);
      }
      break;
    }
    case 'watch-state': {
      applyWatchState(remoteId, msg.watching);
      break;
    }
    case 'profile': {
      applyRemoteProfile(remoteId, msg.profile, msg.profileHash);
      break;
    }
    case 'profile-request': {
      sendProfileTo(remoteId);
      break;
    }
    case 'member-roster-request': {
      publishMemberRoster(remoteId);
      break;
    }
    case 'member-roster':
    case 'members-roster':
    case 'group-roster':
    case 'known-members': {
      applyMemberRoster(Array.isArray(msg.members) ? msg.members
        : (Array.isArray(msg.roster) ? msg.roster : []));
      break;
    }
    case 'group-identity': {
      applyRemoteGroupIdentity(remoteId, msg.identity);
      break;
    }
    case 'group-identity-request': {
      sendGroupIdentityTo(remoteId);
      break;
    }
    case 'voice-retry': {
      handleVoiceRetryMessage(remoteId, msg);
      break;
    }
    case 'chat': {
      const p = state.participants.get(remoteId);
      const author = msg.name || (p && p.name) || 'Convidado';
      const text = String(msg.text || '').slice(0, 500);
      addChatMessage(author, text, false,
        { id: msg.id, at: msg.at, replyTo: msg.replyTo });
      if (mentionsMe(text)) {
        notifyDesktop('Call do Rato — ' + author + ' mencionou você',
          text.slice(0, 180), 'mention');
      }
      break;
    }
    case 'chat-reaction': {
      applyReaction(String(msg.messageId || '').slice(0, 80),
        String(msg.emoji || ''),
        String(msg.personKey || '').slice(0, 80), msg.active === true);
      break;
    }
    case 'chat-pin': {
      if (msg.scope === chatScopeKey()) {
        const settings = loadSettings();
        if (msg.pinned && msg.pinned.id) {
          settings.pinnedMessages[msg.scope] = {
            id: String(msg.pinned.id).slice(0, 80),
            author: String(msg.pinned.author || 'Convidado').slice(0, 40),
            text: String(msg.pinned.text || '').slice(0, 200),
            at: Math.min(Math.max(0, Number(msg.pinned.at) || Date.now()),
              Date.now())
          };
        } else {
          delete settings.pinnedMessages[msg.scope];
        }
        saveSettings(settings);
        renderPinnedBar();
      }
      break;
    }
    case 'soundboard': {
      handleSoundboard(remoteId, msg);
      break;
    }
    case 'soundboard-custom': {
      // 1.7.17: audio personalizado de outra pessoa. Cliente antigo
      // (1.7.16) nao conhece este tipo e ignora sem quebrar.
      handleCustomSound(remoteId, msg);
      break;
    }
    case 'file-start':
    case 'file-chunk':
    case 'file-request': {
      // Versao antiga tentando enviar/pedir arquivo: recusa educada,
      // sem baixar nada e sem gastar cota (ver declineIncomingFile).
      declineIncomingFile(remoteId, msg);
      break;
    }
    case 'file-cancel':
    case 'file-error': {
      break; // nada em andamento para cancelar
    }
    case 'chat-history': {
      if (msg.scope === chatScopeKey()) mergeChatHistoryEntries(msg.entries);
      break;
    }
    case 'chat-history-request': {
      sendChatHistoryTo(remoteId);
      break;
    }
    case 'call-takeover': {
      handleCallTakeoverClaim(msg, remoteId);
      break;
    }
    case 'leave': {
      removeParticipant(remoteId, true);
      break;
    }
    case 'group-claiming': {
      // Outra pessoa anunciou que está reabrindo a entrada: não compito
      // com ela. Se eu também estava tentando e ela tem prioridade
      // (id menor na eleição), cedo e deixo só ela reivindicar.
      if (state.entryMode === 'group' && msg.claimerId
          && msg.claimerId !== state.myId
          && state.participants.has(msg.claimerId)) {
        state.groupClaimPeerId = msg.claimerId;
        state.groupClaimPeerAt = Date.now();
        if (state.groupClaimTimer) {
          clearTimeout(state.groupClaimTimer);
          state.groupClaimTimer = null;
        }
        if (state.groupClaiming && String(msg.claimerId) < String(state.myId)) {
          state.groupClaimAbort = true;
        }
        if (!state.discoveryPeer
            && !(state.isHost && state.myId === hostPeerId(currentCallCode()))) {
          announceDiscovery('reopening');
        }
        updateGroupEntryButton();
      }
      break;
    }
    case 'group-host': {
      if (state.entryMode === 'group' && msg.hostMainId
          && msg.hostMainId !== state.myId) {
        state.groupHostId = msg.hostMainId;
        state.groupDiscoveryState = 'other';
        if (state.groupClaimTimer) {
          clearTimeout(state.groupClaimTimer);
          state.groupClaimTimer = null;
        }
        for (const p of state.participants.values()) {
          p.isHost = p.id === msg.hostMainId;
        }
        state.groupClaimPeerId = null;
        state.groupClaimBackoffMs = 20000;
        state.groupClaimNextTryAt = 0;
        announceDiscovery('open');
        renderParticipants();
        updateGroupEntryButton();
      }
      break;
    }
    case 'participant-left': {
      // Anfitrião avisando que alguém saiu/foi removido (fantasma incluso):
      // todo mundo converge para a mesma lista.
      if (msg.peerId && msg.peerId !== state.myId
          && state.participants.has(msg.peerId)) {
        removeParticipant(msg.peerId, true, { fromBroadcast: true });
      }
      break;
    }
  }
}

function removeParticipant(remoteId, announce, opts) {
  const p = state.participants.get(remoteId);
  if (!p) { cancelPendingJoinAnnounce(remoteId); return; }
  if (p.inCall === false) announce = false; // so estava na sala
  // Quem caiu antes de a entrada confirmar sai em silêncio: sem som
  // de sair, sem chat e sem participant-left (nunca foi anunciado).
  const silentJoin = cancelPendingJoinAnnounce(remoteId);
  if (silentJoin) announce = false;
  // Fica na lista de membros do grupo como "Fora da call", com o
  // horário desta saída como último visto.
  rememberKnownMember(participantPerson(p));
  const announcedKey = personKeyOf(participantPerson(p));
  const announced = announcedKey
    ? state.announcedPeople.get(announcedKey) : null;
  if (announced && announced.id === remoteId) {
    state.announcedPeople.delete(announcedKey);
  }
  state.lkPendingVoice.delete(remoteId);
  state.participants.delete(remoteId);
  for (const other of state.participants.values()) {
    if (samePersonForDisplay(participantPerson(other),
        participantPerson(p))) {
      applyRemoteVoiceVolume(other.id);
    }
  }
  // Som de sair: só quem estava presente de verdade (marcado no
  // soundPresence), uma vez, e nunca para fantasma substituído.
  const wasSoundPresent = state.soundPresence.delete(remoteId);
  if (wasSoundPresent && announce && !silentJoin && !(opts && opts.silentSound)
      && state.joined && !state.leaving) {
    playCallSound('leave');
  }
  if (state.isHost && state.joined && !state.leaving && !silentJoin
      && !(opts && opts.fromBroadcast)) {
    broadcast({ type: 'participant-left', peerId: remoteId, name: p.name }, remoteId);
  }
  const dc = state.dataConns.get(remoteId);
  if (dc) { try { dc.close(); } catch (e) {} state.dataConns.delete(remoteId); }
  const vc = state.voiceCalls.get(remoteId);
  if (vc) { try { vc.close(); } catch (e) {} state.voiceCalls.delete(remoteId); }
  for (const map of [state.screenOutCalls, state.screenInCalls]) {
    const sc = map.get(remoteId);
    if (sc) { try { sc.close(); } catch (e) {} map.delete(remoteId); }
  }
  removeShare(remoteId);
  for (const [ownerId, set] of state.shareWatchers) {
    set.delete(remoteId); if (!set.size) state.shareWatchers.delete(ownerId);
  }
  state.suppressedShares.delete(remoteId);
  state.screenOutAttempts.delete(remoteId);
  const inInfo = state.screenInInfo.get(remoteId);
  if (inInfo) clearScreenInTimers(inInfo);
  state.screenInInfo.delete(remoteId);
  clearVoiceTimers(remoteId);
  state.voiceTimers.delete(remoteId);
  state.voiceInfo.delete(remoteId);
  state.voiceRetries.delete(remoteId);
  state.voiceStatusAnnounced.delete(remoteId);
  state.remoteAudioLevel.delete(remoteId);
  const audio = document.querySelector('audio[data-voice-for="' + CSS.escape(remoteId) + '"]');
  if (audio) { audio.srcObject = null; audio.remove(); }
  renderParticipants();
  if (announce && state.joined && !state.leaving) {
    addChatMessage('', p.name + ' saiu da call.', true);
  }
  if (state.transportMode !== 'livekit'
      && (p.isHost || state.groupHostId === remoteId)
      && state.entryMode === 'group' && state.joined && !state.leaving
      && !state.discoveryPeer
      && !(state.isHost && state.myId === hostPeerId(currentCallCode()))) {
    state.groupHostId = null;
    state.groupDiscoveryState = 'unknown';
    state.discoveryNotice = '';
    state.groupClaimPeerId = null;
    if (!silentJoin) addChatMessage('', 'Quem abriu a sala saiu. A call continua entre vocês e '
      + 'a entrada da sala será reaberta automaticamente para quem quiser entrar.', true);
    scheduleGroupDiscoveryClaim();
  }
  updateGroupEntryButton();
  if (state.transportMode !== 'livekit'
      && state.entryMode === 'group' && state.joined && !state.leaving) {
    maintainEntrySlots();
  }
}

/* ---------------- chamadas de mídia (voz e tela separadas) ----------------
   Voz: cada par tem uma chamada PeerJS própria (PC separado do canal de
   dados e da tela). Por isso dados/tela funcionarem NÃO garante a voz:
   cada PC negocia ICE por conta própria. A voz é monitorada (estado ICE,
   chegada do stream, bytes de áudio recebidos) e refeita automaticamente
   quando falha, alternando quem inicia a chamada nas tentativas seguintes
   (a tela, iniciada por quem transmite, já provou que o sentido da
   ligação pode importar entre duas redes). */

const VOICE_MAX_ATTEMPTS = 6;
const VOICE_STREAM_TIMEOUT_MS = 10000;
const VOICE_DISCONNECT_GRACE_MS = 5000;
const VOICE_BACKOFF_MS = [1500, 3000, 5000, 8000, 12000];

function iShouldCall(remoteId) {
  // Regra determinística inicial: só um liga, o outro atende.
  return String(state.myId) < String(remoteId);
}

function participantName(remoteId) {
  const p = state.participants.get(remoteId);
  return (p && p.name) || 'a outra pessoa';
}

function getVoiceInfo(remoteId) {
  let info = state.voiceInfo.get(remoteId);
  if (!info) {
    info = {
      status: 'idle', streamReceived: false, attempts: 0, totalAttempts: 0,
      initiator: null, startedAt: 0, connectedAt: 0, lastFailAt: 0,
      lastRetryRequestAt: 0, retryRequests: 0, waitingReverse: false,
      bytesReceived: null, lastBytesReceived: null, lastBytesAt: 0,
      lastReason: '', reconnects: 0, qualityLabel: ''
    };
    state.voiceInfo.set(remoteId, info);
  }
  return info;
}

function getVoiceTimers(remoteId) {
  let t = state.voiceTimers.get(remoteId);
  if (!t) {
    t = { checkTimer: null, disconnectTimer: null, retryTimer: null };
    state.voiceTimers.set(remoteId, t);
  }
  return t;
}

function clearVoiceTimers(remoteId) {
  const t = state.voiceTimers.get(remoteId);
  if (!t) return;
  for (const key of Object.keys(t)) {
    if (t[key]) { clearTimeout(t[key]); t[key] = null; }
  }
}

function announceVoice(remoteId, statusKey, msg) {
  if (state.voiceStatusAnnounced.get(remoteId) === statusKey) return;
  state.voiceStatusAnnounced.set(remoteId, statusKey);
  if (state.joined) addChatMessage('', msg, true);
}

function desiredInitiatorIsMe(remoteId, attemptNumber) {
  attemptNumber = ((Math.max(1, attemptNumber) - 1) % VOICE_MAX_ATTEMPTS) + 1;
  // Primeira tentativa: quem já provou iniciar bem entre nós (voz/tela).
  if (attemptNumber === 1) {
    const pref = getInitiatorPref(remoteId);
    const remembered = pref && (pref.voiceInitiator || pref.initiator);
    if (remembered === 'me') return true;
    if (remembered === 'remote') return false;
  }
  // Tentativas seguintes: regra determinística, invertendo em 3-4 e 6.
  const deterministic = iShouldCall(remoteId);
  const reverse = (attemptNumber === 3 || attemptNumber === 4 || attemptNumber === 6);
  return reverse ? !deterministic : deterministic;
}

function isVoiceHealthy(remoteId) {
  const info = state.voiceInfo.get(remoteId);
  const call = state.voiceCalls.get(remoteId);
  if (!info || !call || !info.streamReceived) return false;
  const pc = call.peerConnection;
  if (!pc) return false;
  const ice = pc.iceConnectionState;
  const conn = pc.connectionState;
  return ice === 'connected' || ice === 'completed' || conn === 'connected';
}

function scheduleVoiceCheck(remoteId, delayMs) {
  const t = getVoiceTimers(remoteId);
  if (t.checkTimer) clearTimeout(t.checkTimer);
  t.checkTimer = setTimeout(() => {
    t.checkTimer = null;
    evaluateVoice(remoteId);
  }, delayMs || 2000);
}

function maybeCallVoice(remoteId) {
  if (state.transportMode === 'livekit') return; // voz vem do servidor
  if (!state.joined || !state.micStream || remoteId === state.myId) return;
  const target = state.participants.get(remoteId);
  if (!target || target.inCall === false) return; // so na sala: sem voz
  if (isVoiceHealthy(remoteId)) return;
  const existing = state.voiceCalls.get(remoteId);
  const info = getVoiceInfo(remoteId);
  if (existing && Date.now() - info.startedAt < VOICE_STREAM_TIMEOUT_MS) {
    scheduleVoiceCheck(remoteId, 2000);
    return;
  }
  if (existing) { failVoice(remoteId, existing, 'sem-stream'); return; }
  const nextAttempt = info.attempts + 1;
  if (desiredInitiatorIsMe(remoteId, nextAttempt)) {
    callVoiceTo(remoteId);
  } else {
    info.status = 'connecting';
    info.initiator = 'remote';
    if (!info.startedAt) info.startedAt = Date.now();
    announceVoice(remoteId, 'connecting-' + nextAttempt,
      'Conectando voz com ' + participantName(remoteId) + '…');
    scheduleVoiceCheck(remoteId, 3000);
  }
}

function callVoiceTo(remoteId) {
  if (!state.peer || !state.micStream || state.voiceCalls.has(remoteId)) return;
  const target = state.participants.get(remoteId);
  if (!state.joined || !target || target.inCall === false) return;
  const info = getVoiceInfo(remoteId);
  info.attempts += 1;
  info.totalAttempts += 1;
  info.initiator = 'me';
  info.waitingReverse = false;
  info.status = 'connecting';
  info.streamReceived = false;
  info.bytesReceived = null;
  info.lastBytesReceived = null;
  info.startedAt = Date.now();
  info.connectedAt = 0;
  announceVoice(remoteId, 'connecting-' + info.attempts,
    'Conectando voz com ' + participantName(remoteId) + '…');
  const call = state.peer.call(remoteId, state.micStream, {
    metadata: { type: 'voice', name: state.myName, attempt: info.attempts }
  });
  if (!call) { failVoice(remoteId, null, 'sem-chamada'); return; }
  state.voiceCalls.set(remoteId, call);
  wireVoiceCall(remoteId, call);
}

function tuneVoiceSender(call) {
  const apply = () => {
    try {
      const sender = voiceAudioSender(call);
      if (!sender || !sender.track) return;
      const params = sender.getParameters() || {};
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = VOICE_MAX_BITRATE;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      const r = sender.setParameters(params);
      if (r && r.catch) r.catch(() => {});
    } catch (e) { /* prioridade da voz e opcional */ }
  };
  apply();
  setTimeout(apply, 1200);
}
function wireVoiceCall(remoteId, call) {
  tuneVoiceSender(call);
  const info = getVoiceInfo(remoteId);
  if (!info.startedAt) info.startedAt = Date.now();
  info.status = info.streamReceived ? 'connected' : 'connecting';
  attachVoicePcMonitoring(remoteId, call, 0);
  scheduleVoiceCheck(remoteId, 2000);
  call.on('stream', (remoteStream) => {
    if (state.voiceCalls.get(remoteId) !== call) return;
    info.streamReceived = true;
    confirmJoinAnnounce(remoteId);
    info.status = 'connected';
    info.connectedAt = Date.now();
    info.retryRequests = 0;
    state.voiceRetries.delete(remoteId);
    playRemoteVoice(remoteId, remoteStream);
    announceVoice(remoteId, 'connected-' + info.totalAttempts,
      'Voz conectada com ' + participantName(remoteId) + '.');
    scheduleVoiceCheck(remoteId, 3000);
  });
  call.on('close', () => {
    if (state.voiceCalls.get(remoteId) === call) failVoice(remoteId, call, 'fechou');
  });
  call.on('error', () => {
    if (state.voiceCalls.get(remoteId) === call) failVoice(remoteId, call, 'erro');
  });
}

function attachVoicePcMonitoring(remoteId, call, tries) {
  const pc = call && call.peerConnection;
  if (!pc) {
    if (tries < 20 && state.voiceCalls.get(remoteId) === call) {
      setTimeout(() => attachVoicePcMonitoring(remoteId, call, tries + 1), 500);
    }
    return;
  }
  if (call._calltelaMonitored) return;
  call._calltelaMonitored = true;
  const onState = () => {
    if (state.voiceCalls.get(remoteId) !== call) return;
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    const timers = getVoiceTimers(remoteId);
    if (ice === 'failed' || conn === 'failed') {
      failVoice(remoteId, call, 'ice-failed');
    } else if (ice === 'closed' || conn === 'closed') {
      failVoice(remoteId, call, 'ice-closed');
    } else if (ice === 'disconnected' || conn === 'disconnected') {
      if (!timers.disconnectTimer) {
        timers.disconnectTimer = setTimeout(() => {
          timers.disconnectTimer = null;
          if (state.voiceCalls.get(remoteId) === call
              && (pc.iceConnectionState === 'disconnected' || pc.connectionState === 'disconnected')) {
            failVoice(remoteId, call, 'ice-disconnected');
          }
        }, VOICE_DISCONNECT_GRACE_MS);
      }
    } else if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
      if (timers.disconnectTimer) { clearTimeout(timers.disconnectTimer); timers.disconnectTimer = null; }
      const info = getVoiceInfo(remoteId);
      if (info.streamReceived) {
        info.status = 'connected';
        announceVoice(remoteId, 'connected-' + info.totalAttempts,
          'Voz conectada com ' + participantName(remoteId) + '.');
      }
    }
    scheduleVoiceCheck(remoteId, 2000);
  };
  try {
    pc.addEventListener('iceconnectionstatechange', onState);
    pc.addEventListener('connectionstatechange', onState);
  } catch (e) { /* monitoramento por polling continua em evaluateVoice */ }
}

function evaluateVoice(remoteId) {
  if (state.leaving || !state.joined || !state.participants.has(remoteId)) return;
  const info = getVoiceInfo(remoteId);
  const call = state.voiceCalls.get(remoteId);
  const now = Date.now();

  if (!call) {
    // Sem chamada de voz ativa: ou eu ligo, ou peço para o outro ligar.
    // Ciclos silenciosos sem teto: queda de voz nunca expulsa da call.
    const nextAttempt = info.attempts + 1;
    if (desiredInitiatorIsMe(remoteId, nextAttempt)) {
      callVoiceTo(remoteId);
    } else if (!info.startedAt) {
      info.startedAt = now;
      scheduleVoiceCheck(remoteId, 3000);
    } else if (now - info.startedAt > VOICE_STREAM_TIMEOUT_MS) {
      // Quem devia ligar não ligou / a ligação não chegou: pede nova
      // tentativa; depois de 2 pedidos, eu mesmo ligo no sentido contrário.
      if (info.retryRequests >= 2 && !info.waitingReverse) {
        startReverseVoice(remoteId);
      } else {
        requestVoiceRetry(remoteId, false);
        info.startedAt = now;
        scheduleVoiceCheck(remoteId, 3000);
      }
    } else {
      scheduleVoiceCheck(remoteId, 3000);
    }
    return;
  }

  const pc = call.peerConnection;
  const ice = pc ? pc.iceConnectionState : '';
  const conn = pc ? pc.connectionState : '';
  if (ice === 'failed' || conn === 'failed') { failVoice(remoteId, call, 'ice-failed'); return; }
  if (ice === 'closed' || conn === 'closed') { failVoice(remoteId, call, 'ice-closed'); return; }

  if (!info.streamReceived && now - info.startedAt > VOICE_STREAM_TIMEOUT_MS) {
    failVoice(remoteId, call, 'sem-stream');
    return;
  }
  // Stream chegou mas nenhum byte de áudio: mídia não está fluindo.
  const remote = state.participants.get(remoteId);
  if (info.streamReceived && info.bytesReceived === 0
      && info.connectedAt && now - info.connectedAt > 12000
      && !(remote && remote.muted)) {
    failVoice(remoteId, call, 'sem-audio');
    return;
  }
  if (info.streamReceived && (ice === 'connected' || ice === 'completed' || conn === 'connected')) {
    if (info.status !== 'connected') {
      info.status = 'connected';
      announceVoice(remoteId, 'connected-' + info.totalAttempts,
        'Voz conectada com ' + participantName(remoteId) + '.');
    }
    // Saudável: checa de novo daqui a pouco (queda de ICE é pega no evento).
    scheduleVoiceCheck(remoteId, 5000);
    return;
  }
  scheduleVoiceCheck(remoteId, 2000);
}

function sendVoiceMessage(remoteId, msg) {
  const conn = state.dataConns.get(remoteId);
  if (conn && conn.open) {
    try { conn.send(msg); return true; } catch (e) { return false; }
  }
  connectDataTo(remoteId);
  return false;
}

function requestVoiceRetry(remoteId, reverse) {
  const info = getVoiceInfo(remoteId);
  const now = Date.now();
  if (now - info.lastRetryRequestAt < 3000) return;
  info.lastRetryRequestAt = now;
  info.retryRequests += 1;
  sendVoiceMessage(remoteId, {
    type: 'voice-retry', reverse: !!reverse, attempt: info.attempts, name: state.myName
  });
}

function startReverseVoice(remoteId) {
  // Eu passo a iniciar a chamada de voz (sentido contrário ao da regra).
  const info = getVoiceInfo(remoteId);
  info.waitingReverse = false;
  info.retryRequests = 0;
  sendVoiceMessage(remoteId, {
    type: 'voice-retry', reverse: true, attempt: info.attempts, name: state.myName
  });
  const existing = state.voiceCalls.get(remoteId);
  if (existing) {
    state.voiceCalls.delete(remoteId);
    try { existing.close(); } catch (e) {}
  }
  info.startedAt = Date.now();
  setTimeout(() => {
    if (state.joined && state.participants.has(remoteId) && !state.voiceCalls.has(remoteId)
        ) {
      callVoiceTo(remoteId);
    }
  }, 800);
}

function handleVoiceRetryMessage(remoteId, msg) {
  if (!state.joined || !state.participants.has(remoteId)) return;
  const info = getVoiceInfo(remoteId);
  if (typeof msg.attempt === 'number') {
    info.attempts = Math.max(info.attempts, msg.attempt);
  }
  if (isVoiceHealthy(remoteId)) return;
  const existing = state.voiceCalls.get(remoteId);
  if (msg.reverse) {
    // O outro lado vai iniciar: fecho a minha e espero a ligação dele.
    if (existing) {
      state.voiceCalls.delete(remoteId);
      try { existing.close(); } catch (e) {}
    }
    info.waitingReverse = true;
    info.initiator = 'remote';
    info.status = 'connecting';
    info.streamReceived = false;
    info.startedAt = Date.now();
    announceVoice(remoteId, 'connecting-reverse-' + info.attempts,
      'Conectando voz com ' + participantName(remoteId) + '…');
    scheduleVoiceCheck(remoteId, 3000);
    return;
  }
  // Pediram para eu (re)ligar.
  const now = Date.now();
  if (now - info.lastRetryRequestAt < 3000 && existing) return;
  info.lastRetryRequestAt = now;
  if (existing) {
    state.voiceCalls.delete(remoteId);
    try { existing.close(); } catch (e) {}
  }
  info.streamReceived = false;
  info.startedAt = now;
  const timers = getVoiceTimers(remoteId);
  if (timers.retryTimer) clearTimeout(timers.retryTimer);
  timers.retryTimer = setTimeout(() => {
    timers.retryTimer = null;
    if (state.joined && state.participants.has(remoteId) && !state.voiceCalls.has(remoteId)
        ) {
      callVoiceTo(remoteId);
    }
  }, 600);
}

function failVoice(remoteId, call, reason) {
  if (state.leaving || !state.joined || !state.participants.has(remoteId)) {
    if (call && state.voiceCalls.get(remoteId) === call) {
      state.voiceCalls.delete(remoteId);
      closeConn(call);
    }
    return;
  }
  const info = getVoiceInfo(remoteId);
  const now = Date.now();
  if (call && state.voiceCalls.get(remoteId) !== call) return;
  if (now - info.lastFailAt < 1500 && !call) return;
  info.lastFailAt = now;
  info.lastReason = reason || '';
  info.status = 'failed';
  info.streamReceived = false;
  info.waitingReverse = false;
  const timers = getVoiceTimers(remoteId);
  if (timers.disconnectTimer) { clearTimeout(timers.disconnectTimer); timers.disconnectTimer = null; }
  if (timers.checkTimer) { clearTimeout(timers.checkTimer); timers.checkTimer = null; }
  if (call) {
    state.voiceCalls.delete(remoteId);
    try { call.close(); } catch (e) {}
  }
  const audio = document.querySelector('audio[data-voice-for="' + CSS.escape(remoteId) + '"]');
  if (audio) audio.srcObject = null;
  state.remoteAudioLevel.delete(remoteId);

  if (info.attempts >= VOICE_MAX_ATTEMPTS) {
    // Fim de um ciclo: zera e continua tentando em silêncio (só Logs),
    // alternando quem inicia. Sem sair da call e sem som de sair/entrar.
    info.attempts = 0;
    info.reconnects = (info.reconnects || 0) + 1;
    addLogMessage('Voz com ' + participantName(remoteId)
      + ': ciclo de reconexão ' + info.reconnects
      + ' (continuando em segundo plano).', false);
  }

  announceVoice(remoteId, 'failed-' + info.totalAttempts + '-' + reason,
    'A voz com ' + participantName(remoteId) + ' falhou, tentando de novo…');
  const nextAttempt = info.attempts + 1;
  const backoff = VOICE_BACKOFF_MS[Math.min(Math.max(info.attempts, info.reconnects ? 2 : 0), VOICE_BACKOFF_MS.length - 1)] || 3000;
  if (timers.retryTimer) clearTimeout(timers.retryTimer);
  timers.retryTimer = setTimeout(() => {
    timers.retryTimer = null;
    if (state.leaving || !state.joined || !state.participants.has(remoteId)) return;
    if (state.voiceCalls.has(remoteId) || isVoiceHealthy(remoteId)) return;
    if (desiredInitiatorIsMe(remoteId, nextAttempt)) {
      if (iShouldCall(remoteId)) {
        callVoiceTo(remoteId);
      } else {
        // Tentativa em sentido contrário iniciada por mim.
        startReverseVoice(remoteId);
      }
    } else {
      // Quem deve iniciar é o outro lado: peço a nova tentativa e espero.
      info.startedAt = Date.now();
      info.initiator = 'remote';
      info.status = 'connecting';
      requestVoiceRetry(remoteId, false);
      scheduleVoiceCheck(remoteId, 3000);
    }
  }, backoff);
}

let audioPlaybackRetryArmed = false;
function retryBlockedAudioPlayback() {
  document.querySelectorAll('audio[data-voice-for]').forEach((audio) => {
    if (audio.srcObject && audio.paused) {
      const promise = audio.play();
      if (promise && promise.catch) {
        promise.catch(() => armAudioPlaybackRetry());
      }
    }
  });
  if (state.audioCtx && state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().then(() => {
      for (const id of state.participants.keys()) applyRemoteVoiceVolume(id);
    }).catch(() => {});
  }
}
function armAudioPlaybackRetry() {
  if (audioPlaybackRetryArmed) return;
  audioPlaybackRetryArmed = true;
  const retry = () => {
    audioPlaybackRetryArmed = false;
    retryBlockedAudioPlayback();
  };
  window.addEventListener('click', retry, { once: true });
  window.addEventListener('keydown', retry, { once: true });
}

function playRemoteVoice(remoteId, stream) {
  let audio = document.querySelector('audio[data-voice-for="' + CSS.escape(remoteId) + '"]');
  if (!audio) {
    audio = document.createElement('audio');
    audio.autoplay = true;
    audio.dataset.voiceFor = remoteId;
    $('audio-sink').appendChild(audio);
  }
  audio.volume = loadSettings().speakerVolume;
  audio.muted = state.deafened;
  applyRemoteVoiceVolume(remoteId);
  if (typeof audio.setSinkId === 'function') {
    audio.setSinkId(loadSettings().speakerDeviceId || '').catch(() => {});
  }
  // 1.7.11: reproducao com latencia minima — sem buffer extra de
  // playout segurando a voz de quem fala.
  try {
    const tracks = stream && stream.getAudioTracks ? stream.getAudioTracks() : [];
    for (const t of tracks) {
      try { t.playoutDelayHint = 0; } catch (e) {}
      // Chrome: segura o jitter buffer da voz pequeno (delay
      // menor; o adaptativo cresce sob TCP e atrasa a conversa).
      try { t.jitterBufferTarget = 50; } catch (e) {}
    }
  } catch (e) {}
  if (audio.srcObject !== stream) audio.srcObject = stream;
  const playPromise = audio.play();
  if (playPromise && playPromise.catch) {
    playPromise.catch(() => {
      // Autoplay bloqueado: tenta de novo em silêncio no próximo
      // clique/tecla, sem notificação na parte de baixo da janela.
      armAudioPlaybackRetry();
    });
  }
  // Sem analisador WebAudio no stream remoto (ver indicador de fala).
}

/* ---------------- estabilidade: qualidade de conexão e da tela ----
   Voz tem prioridade: quando a rede aperta, a transmissão de tela
   perde resolução/bitrate primeiro. Automática usa getStats() do
   remetente com histerese (só sobe depois de vários checks bons e
   com espera mínima, para não ficar oscilando). */

function connectionQualityLabel(metrics) {
  const m = metrics || {};
  const rtt = typeof m.rttMs === 'number' ? m.rttMs : null;
  const jitter = typeof m.jitterMs === 'number' ? m.jitterMs : null;
  let lossPct = typeof m.lossPct === 'number' ? m.lossPct : null;
  if (lossPct === null && typeof m.packetsLost === 'number'
      && typeof m.packetsReceived === 'number'
      && (m.packetsLost + m.packetsReceived) > 0) {
    lossPct = (m.packetsLost / (m.packetsLost + m.packetsReceived)) * 100;
  }
  if ((rtt !== null && rtt > 350) || (jitter !== null && jitter > 60)
      || (lossPct !== null && lossPct > 8)) return 'ruim';
  if ((rtt !== null && rtt > 180) || (jitter !== null && jitter > 30)
      || (lossPct !== null && lossPct > 3)) return 'regular';
  if (rtt === null && jitter === null && lossPct === null) return '';
  return 'boa';
}
/* 1.7.31 ping honesto (print do Gabriel: 261 ms sem ping real alto):
   o badge mostrava a amostra INSTANTANEA crua, sem suavizacao, e o
   par ICE era o ultimo 'succeeded' iterado no relatorio -- par velho
   de sondagem (ex.: relay/TURN probado e nao usado) tem
   currentRoundTripTime alto e nao e o caminho da midia. Correcao:
   (a) so o par NOMINATED (o selecionado, por onde a voz passa); sem
   nominated, o succeeded com mais trafego; (b) candidate-pair manda,
   remote-inbound-rtp (RTCP, raro/defasado) so sem par; (c) exibido =
   MEDIANA das amostras recentes (~5 s): pico isolado nao vira numero
   fixo, latencia alta sustentada continua aparecendo e volta ao
   normal quando as amostras normalizam. Cor sai do valor exibido. */
function candidatePairRttMs(pairs) {
  const usable = (pairs || []).filter((pair) => pair
    && typeof pair.currentRoundTripTime === 'number'
    && pair.currentRoundTripTime >= 0
    && (pair.nominated || pair.state === 'succeeded'));
  if (!usable.length) return null;
  const nominated = usable.filter((pair) => pair.nominated);
  const pool = nominated.length ? nominated : usable;
  pool.sort((a, b) => ((b.bytesSent || 0) + (b.bytesReceived || 0))
    - ((a.bytesSent || 0) + (a.bytesReceived || 0)));
  return pool[0].currentRoundTripTime * 1000;
}
function smoothedSampleMs(prevSamples, value, now) {
  const samples = (prevSamples || []).filter((sample) => now - sample.at <= 6000);
  if (typeof value === 'number' && isFinite(value) && value >= 0) {
    samples.push({ v: value, at: now });
  }
  while (samples.length > 7) samples.shift();
  if (!samples.length) return { samples, median: null };
  const sorted = samples.map((sample) => sample.v).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2
    ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { samples, median: Math.round(median) };
}
function updateConnectionQuality(remoteId, metrics) {
  const prev = state.connectionQuality.get(remoteId);
  const m = metrics || {};
  const now = Date.now();
  const rtt = smoothedSampleMs(prev && prev.rttSamples, m.rttMs, now);
  const jitter = smoothedSampleMs(prev && prev.jitterSamples, m.jitterMs, now);
  let lossPct = null;
  if (typeof m.packetsLost === 'number'
      && typeof m.packetsReceived === 'number'
      && (m.packetsLost + m.packetsReceived) > 0) {
    lossPct = (m.packetsLost / (m.packetsLost + m.packetsReceived)) * 100;
  }
  const label = connectionQualityLabel({
    rttMs: rtt.median, jitterMs: jitter.median,
    lossPct, packetsLost: m.packetsLost, packetsReceived: m.packetsReceived
  });
  if (!label) {
    // Sem amostra nova o ping velho sai da tela, nao fica fixo.
    state.connectionQuality.delete(remoteId);
    return label;
  }
  state.connectionQuality.set(remoteId, {
    label,
    rttMs: rtt.median,
    jitterMs: jitter.median,
    rttSamples: rtt.samples,
    jitterSamples: jitter.samples,
    lossPct: lossPct === null ? null : Math.round(lossPct * 10) / 10,
    at: now
  });
  const info = state.voiceInfo.get(remoteId);
  if (info) info.qualityLabel = label;
  if (!prev || prev.label !== label) renderParticipants();
  renderOwnConnectionQuality();
  return label;
}

/* 1.7.11 live 4K sem roubar a voz: captura ate 3840x2160 na
   resolucao real (sem upscale), mas teto total menor — 4K 5,5
   Mbps (antes 8) e camadas 1080p 1,5 / 360p 0,3 Mbps. O total
   simulcast (ate ~7,3 Mbps) nao satura o uplink/TURN nem cria
   fila atrasando a voz; dynacast pausa camada sem espectador. */
const SCREEN_QUALITY_PROFILES = [
  { key: '2160', label: '4K', maxHeight: 2160, maxBitrate: 5500000, maxFramerate: 30 },
  { key: '1080', label: '1080p', maxHeight: 1080, maxBitrate: 1800000, maxFramerate: 30 },
  { key: '720', label: '720p', maxHeight: 720, maxBitrate: 1000000, maxFramerate: 30 },
  { key: '480', label: '480p', maxHeight: 480, maxBitrate: 500000, maxFramerate: 24 }
];
const SCREEN_AUDIO_MAX_BITRATE = 64000;
const VOICE_MAX_BITRATE = 32000; // 1.7.11: opus voz 32k, menos fila
function screenQualityMode() {
  const mode = loadSettings().screenQuality;
  return ['auto', '2160', '1080', '720', '480'].includes(mode) ? mode : 'auto';
}
function effectiveScreenQualityLevel() {
  const mode = screenQualityMode();
  if (mode === '2160') return 0;
  if (mode === '1080') return 1;
  if (mode === '720') return 2;
  if (mode === '480') return 3;
  return Math.min(3, Math.max(0, state.screenQualityLevel || 0));
}
function effectiveScreenQualityProfile() {
  return SCREEN_QUALITY_PROFILES[effectiveScreenQualityLevel()];
}
function applyScreenQualityToSender(sender) {
  if (!sender || !sender.track || sender.track.kind !== 'video') return false;
  const profile = effectiveScreenQualityProfile();
  try {
    const params = sender.getParameters() || {};
    // 1.7.10: fluidez sempre (maintain-resolution derrubava fps e
    // parecia lag); a resolucao ja e limitada pelo perfil/escala.
    params.degradationPreference = 'maintain-framerate';
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    const settings = sender.track.getSettings ? sender.track.getSettings() : {};
    const sourceHeight = Number(settings && settings.height) || 1080;
    params.encodings[0].maxBitrate = screenTopBitrate(profile, sourceHeight);
    params.encodings[0].maxFramerate = profile.maxFramerate;
    params.encodings[0].priority = 'low';
    params.encodings[0].networkPriority = 'low';
    params.encodings[0].scaleResolutionDownBy = Math.max(1,
      Math.round((sourceHeight / profile.maxHeight) * 100) / 100);
    const result = sender.setParameters(params);
    if (result && result.catch) result.catch(() => {});
    return true;
  } catch (e) { return false; }
}
function applyScreenQualityToAllSenders() {
  let applied = 0;
  for (const call of state.screenOutCalls.values()) {
    const pc = call && call.peerConnection;
    if (!pc || !pc.getSenders) continue;
    for (const sender of pc.getSenders()) {
      if (applyScreenQualityToSender(sender)) applied += 1;
    }
  }
  return applied;
}
function setScreenQualityMode(mode) {
  loadSettings().screenQuality = ['auto', '2160', '1080', '720', '480'].includes(mode)
    ? mode : 'auto';
  saveSettings();
  if (loadSettings().screenQuality === 'auto') {
    state.screenQualityLevel = 0;
    state.screenQualityGoodChecks = 0;
    state.screenQualityBadChecks = 0;
  }
  state.screenQualityChangedAt = Date.now();
  applyScreenQualityToAllSenders();
  lkApplyScreenQuality();
  addLogMessage('Qualidade da transmissão: '
    + (loadSettings().screenQuality === 'auto'
      ? 'automática (começa em 4K e baixa se a rede apertar)'
      : effectiveScreenQualityProfile().label) + '.', false);
}
/* 1.7.10: queda adaptativa tambem no servidor. Com simulcast o
   LiveKit ja entrega camada menor a quem tem rede fraca; se a MINHA
   subida apertar, limito a qualidade publicada (sem republicar nem
   piscar) antes de a voz sofrer. */
function lkApplyScreenQuality() {
  const LK = typeof window !== 'undefined' ? window.LivekitClient : null;
  if (!LK || !LK.VideoQuality) return false;
  const level = effectiveScreenQualityLevel();
  // 1.7.36: nivel 2 (720p) nao vira LOW (camada 640x360, o
  // ~400p reportado); MEDIUM entrega a camada do meio e LOW
  // fica so para o nivel 3 (480p).
  const quality = level >= 3 ? LK.VideoQuality.LOW
    : level >= 1 ? LK.VideoQuality.MEDIUM : LK.VideoQuality.HIGH;
  let applied = false;
  for (const pub of state.lkScreenPublications) {
    const track = pub && pub.track;
    if (track && typeof track.setPublishingQuality === 'function'
        && pub.source === LK.Track.Source.ScreenShare) {
      try { track.setPublishingQuality(quality); applied = true; } catch (e) {}
    }
  }
  return applied;
}
async function monitorScreenQuality() {
  if (!state.joined || !state.sharing || screenQualityMode() !== 'auto') return;
  let limited = false;
  let healthy = false;
  if (state.transportMode === 'livekit') {
    for (const pub of state.lkScreenPublications) {
      const track = pub && pub.track;
      if (!track || typeof track.getRTCStatsReport !== 'function') continue;
      try {
        const stats = await track.getRTCStatsReport();
        if (!stats) continue;
        stats.forEach((r) => {
          if (r.type === 'outbound-rtp'
              && (r.kind === 'video' || r.mediaType === 'video')) {
            const reason = r.qualityLimitationReason || '';
            if (reason === 'bandwidth' || reason === 'cpu') limited = true;
            else if (typeof r.bytesSent === 'number' && r.bytesSent > 0) healthy = true;
          }
          // 1.7.11: atraso/perda na subida derrubam a tela NA HORA,
          // antes de a fila atrasar a voz.
          if (r.type === 'remote-inbound-rtp'
              && (r.kind === 'video' || r.mediaType === 'video')) {
            if ((typeof r.roundTripTime === 'number' && r.roundTripTime > 0.45)
                || (typeof r.jitter === 'number' && r.jitter > 0.08)
                || (typeof r.fractionLost === 'number' && r.fractionLost > 0.08)) {
              limited = true; healthy = false;
            }
          }
          // 1.7.36: so o par nomeado (caminho real da midia);
          // pares succeeded de sonda via TURN tinham RTT alto e
          // derrubavam a qualidade sem a rede estar ruim.
          if (r.type === 'candidate-pair'
              && r.nominated
              && typeof r.currentRoundTripTime === 'number'
              && r.currentRoundTripTime > 0.45) {
            limited = true; healthy = false;
          }
        });
      } catch (e) { /* stats sao opcionais */ }
    }
  }
  for (const [remoteId, call] of Array.from(state.screenOutCalls.entries())) {
    const pc = call && call.peerConnection;
    if (!pc || typeof pc.getStats !== 'function') continue;
    try {
      const stats = await pc.getStats();
      let outbound = null; let rttMs = null; let availKbps = null;
      stats.forEach((r) => {
        if (r.type === 'outbound-rtp'
            && (r.kind === 'video' || r.mediaType === 'video')) outbound = r;
        if (r.type === 'candidate-pair'
            && (r.nominated || r.state === 'succeeded')) {
          if (typeof r.currentRoundTripTime === 'number') {
            rttMs = r.currentRoundTripTime * 1000;
          }
          if (typeof r.availableOutgoingBitrate === 'number') {
            availKbps = r.availableOutgoingBitrate / 1000;
          }
        }
      });
      if (!outbound) continue;
      const now = Date.now();
      const prev = state.screenOutStats.get(remoteId);
      let bitrateKbps = null;
      if (prev && typeof outbound.bytesSent === 'number'
          && typeof prev.bytes === 'number' && now > prev.at) {
        bitrateKbps = ((outbound.bytesSent - prev.bytes) * 8)
          / ((now - prev.at) / 1000) / 1000;
      }
      state.screenOutStats.set(remoteId, {
        bytes: outbound.bytesSent, frames: outbound.framesEncoded,
        at: now, bitrateKbps,
        qualityLimitationReason: outbound.qualityLimitationReason || '',
        frameWidth: outbound.frameWidth || null,
        frameHeight: outbound.frameHeight || null,
        rttMs, availKbps
      });
      const profile = effectiveScreenQualityProfile();
      const reason = outbound.qualityLimitationReason || '';
      if (reason === 'bandwidth' || reason === 'cpu'
          || (rttMs !== null && rttMs > 300)
          || (availKbps !== null && availKbps < profile.maxBitrate / 2000)) {
        limited = true;
      } else if (bitrateKbps !== null && bitrateKbps > 300
          && (rttMs === null || rttMs < 180)) {
        healthy = true;
      }
    } catch (e) { /* stats são opcionais */ }
  }
  const now = Date.now();
  if (limited) {
    state.screenQualityBadChecks += 1;
    state.screenQualityGoodChecks = 0;
    // 1.7.36: exige 3 checks ruins seguidos (~3s). Sample
    // isolado via TURN/Funnel derrubava a live e ela nao
    // voltava, virando ~400p permanente para quem assiste.
    if (state.screenQualityBadChecks >= 3
        && state.screenQualityLevel < 3
        && now - state.screenQualityChangedAt > 4000) {
      state.screenQualityLevel += 1;
      state.screenQualityBadChecks = 0;
      state.screenQualityChangedAt = now;
      applyScreenQualityToAllSenders();
      lkApplyScreenQuality();
      addLogMessage('Rede apertou: transmissão baixou para '
        + effectiveScreenQualityProfile().label
        + ' para proteger a voz.', false);
    }
  } else if (healthy) {
    state.screenQualityGoodChecks += 1;
    state.screenQualityBadChecks = 0;
    if (state.screenQualityGoodChecks >= 5
        && state.screenQualityLevel > 0
        && now - state.screenQualityChangedAt > 15000) {
      state.screenQualityLevel -= 1;
      state.screenQualityGoodChecks = 0;
      state.screenQualityChangedAt = now;
      applyScreenQualityToAllSenders();
      lkApplyScreenQuality();
      addLogMessage('Rede melhorou: transmissão voltou para '
        + effectiveScreenQualityProfile().label + '.', false);
    }
  }
}
setInterval(monitorScreenQuality, 1000); // 1.7.11: reage em 1s, nao 3s

function tuneScreenSender(call) {
  const apply = () => {
    try {
      const pc = call.peerConnection;
      if (!pc) return;
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === 'audio') {
          // Audio da tela com teto e prioridade baixa (voz primeiro).
          try {
            const params = sender.getParameters() || {};
            if (!params.encodings || !params.encodings.length) params.encodings = [{}];
            params.encodings[0].maxBitrate = SCREEN_AUDIO_MAX_BITRATE;
            params.encodings[0].priority = 'low';
            params.encodings[0].networkPriority = 'low';
            const r = sender.setParameters(params);
            if (r && r.catch) r.catch(() => {});
          } catch (e) {}
        } else {
          applyScreenQualityToSender(sender);
        }
      }
    } catch (e) { /* ajuste é opcional */ }
  };
  apply();
  setTimeout(apply, 1200);
}

/* Tela: iniciação adaptativa (pull/push) com memória por pessoa.
   Diagnósticos reais: conexões de mídia iniciadas pelo Carllos fecham;
   chamadas iniciadas pelo Braus falham no ICE — independente da direção
   da mídia. Pull puro (espectador inicia) consertou Braus->Carllos e
   quebrou Carllos->Braus; push puro fazia o contrário. Então o programa
   aprende quem inicia bem entre cada par (da voz fluindo e dos frames
   da tela), tenta esse caminho primeiro e, se não vierem frames em ~5s,
   troca para o outro caminho sem queimar várias tentativas longas.
   Sequência por sessão: preferido, outro, preferido, outro (máx. 2 por
   modo, pior caso ~21s). Sem memória, a voz já conectada indica quem
   inicia bem; sem nenhum sinal, começa por pull. */

const SCREEN_MAX_ATTEMPTS_PER_MODE = 2;
const SCREEN_NO_FRAMES_TIMEOUT_MS = 5000;
const SCREEN_RETRY_BACKOFF_MS = 500;
const SCREEN_PUSH_WAIT_TIMEOUT_MS = 6000;
const SCREEN_OUT_PUSH_MAX_ATTEMPTS = 3;
const INITIATOR_PREFS_KEY = 'calltela-initiator-prefs-v1';
let initiatorPrefsCache = null;

function loadInitiatorPrefs() {
  if (initiatorPrefsCache) return initiatorPrefsCache;
  try {
    const parsed = JSON.parse(localStorage.getItem(INITIATOR_PREFS_KEY) || '{}');
    initiatorPrefsCache = (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) { initiatorPrefsCache = {}; }
  return initiatorPrefsCache;
}
function saveInitiatorPrefs() {
  try {
    localStorage.setItem(INITIATOR_PREFS_KEY, JSON.stringify(loadInitiatorPrefs()));
  } catch (e) { /* memória é otimização; sem ela o fallback cobre */ }
}
function initiatorPrefKey(remoteId) {
  const participant = state.participants.get(remoteId);
  const name = String((participant && participant.name) || remoteId || '')
    .trim().toLowerCase();
  const context = state.entryMode === 'group'
    ? 'group:' + String(state.roomCode || '') : 'room';
  return context + '|' + name;
}
function getInitiatorPref(remoteId) {
  if (!remoteId) return null;
  return loadInitiatorPrefs()[initiatorPrefKey(remoteId)] || null;
}
function rememberInitiator(remoteId, initiator, source) {
  if (initiator !== 'me' && initiator !== 'remote') return;
  const prefs = loadInitiatorPrefs();
  const key = initiatorPrefKey(remoteId);
  const screenMode = initiator === 'me' ? 'pull' : 'push';
  const existing = prefs[key];
  if (existing && existing.initiator === initiator
      && existing.voiceInitiator === initiator
      && existing.screenMode === screenMode) return;
  prefs[key] = {
    initiator: initiator,
    voiceInitiator: initiator,
    screenMode: screenMode,
    source: source || '',
    updatedAt: Date.now()
  };
  saveInitiatorPrefs();
}
function rememberScreenSuccess(remoteId, mode) {
  rememberInitiator(remoteId, mode === 'pull' ? 'me' : 'remote', 'screen');
}
function forgetScreenModePref(remoteId) {
  const prefs = loadInitiatorPrefs();
  const pref = prefs[initiatorPrefKey(remoteId)];
  if (pref && pref.screenMode) {
    pref.screenMode = null;
    saveInitiatorPrefs();
  }
}
function preferredScreenMode(remoteId) {
  const pref = getInitiatorPref(remoteId);
  if (pref && (pref.screenMode === 'pull' || pref.screenMode === 'push')) {
    return pref.screenMode;
  }
  const voice = state.voiceInfo.get(remoteId);
  if (voice && voice.streamReceived
      && (voice.initiator === 'me' || voice.initiator === 'remote')) {
    return voice.initiator === 'me' ? 'pull' : 'push';
  }
  const remembered = pref && (pref.voiceInitiator || pref.initiator);
  if (remembered === 'me') return 'pull';
  if (remembered === 'remote') return 'push';
  return null;
}
function formatScreenAttemptLog(log) {
  if (!log || log.length === 0) return '(nenhuma)';
  return log.map((a) => a.mode + '/' + (a.initiator === 'me' ? 'eu' : 'outro')
    + ':' + (a.reason || 'tentando')).join(' -> ');
}

function getScreenInInfo(remoteId, sessionId) {
  let info = state.screenInInfo.get(remoteId);
  if (!info || (sessionId && info.sessionId && info.sessionId !== sessionId)) {
    if (info) clearScreenInTimers(info);
    info = {
      sessionId: sessionId || null, mode: null, initiator: null,
      pullAttempts: 0, pushAttempts: 0, phase: 'idle',
      lastReason: '', startedAt: 0, pushRequestedAt: 0,
      timer: null, retryTimer: null, exhaustedAnnounced: false,
      preferredMode: null, preferredInitiator: null,
      sequence: null, sequenceIndex: 0, attemptLog: [],
      currentAttemptLog: null
    };
    state.screenInInfo.set(remoteId, info);
  }
  if (sessionId && !info.sessionId) info.sessionId = sessionId;
  return info;
}

function clearScreenInTimers(info) {
  if (!info) return;
  if (info.timer) { clearTimeout(info.timer); info.timer = null; }
  if (info.retryTimer) { clearTimeout(info.retryTimer); info.retryTimer = null; }
}

function getScreenOutInfo(remoteId) {
  let entry = state.screenOutAttempts.get(remoteId);
  if (!entry || entry.sessionId !== state.shareSessionId) {
    const pref = getInitiatorPref(remoteId);
    entry = {
      sessionId: state.shareSessionId, attempts: 0, mode: null,
      pullAnswers: 0, pushAttempts: 0, lastReason: '', lastAttemptAt: 0,
      attemptLog: [],
      preferredInitiator: pref ? (pref.initiator || pref.voiceInitiator || null) : null
    };
    state.screenOutAttempts.set(remoteId, entry);
  }
  return entry;
}

// Stream mínimo para o espectador poder iniciar a chamada no PeerJS (que
// exige um stream de quem liga): vídeo 2x2 a 1fps + áudio silencioso.
// Quem transmite ignora esse stream; o que vale é o sentido da ligação
// e as linhas de vídeo/áudio negociadas para a tela voltar.
function getDummyPullStream() {
  if (state.dummyPullStream
      && state.dummyPullStream.getTracks().some((t) => t.readyState === 'live')) {
    return state.dummyPullStream;
  }
  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  if (ctx) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 2, 2); }
  const tracks = [];
  if (typeof canvas.captureStream === 'function') {
    tracks.push(...canvas.captureStream(1).getVideoTracks());
  }
  try {
    const ac = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    state.audioCtx = ac;
    if (ac.state === 'suspended') ac.resume().catch(() => {});
    tracks.push(...ac.createMediaStreamDestination().stream.getAudioTracks());
  } catch (e) { /* sem áudio dummy, vídeo já negocia a tela */ }
  state.dummyPullStream = new MediaStream(tracks);
  return state.dummyPullStream;
}

function capDummySenders(call) {
  const apply = () => {
    try {
      const pc = call.peerConnection;
      if (!pc) return;
      for (const sender of pc.getSenders()) {
        if (!sender.track) continue;
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = sender.track.kind === 'video' ? 30000 : 8000;
        sender.setParameters(params).catch(() => {});
      }
    } catch (e) { /* teto do dummy é opcional */ }
  };
  apply();
  setTimeout(apply, 800);
}

function screenShareWanted(remoteId, sessionId) {
  const p = state.participants.get(remoteId);
  return !!(state.joined && !state.leaving && state.peer && p && p.sharing
    && (!sessionId || !p.shareSessionId || p.shareSessionId === sessionId));
}

function initScreenSequence(remoteId, info) {
  const preferred = preferredScreenMode(remoteId);
  const first = preferred || 'pull';
  const other = first === 'pull' ? 'push' : 'pull';
  info.preferredMode = preferred;
  info.preferredInitiator = preferred
    ? (preferred === 'pull' ? 'me' : 'remote') : null;
  info.sequence = [first, other, first, other];
  info.sequenceIndex = 0;
}

// Nome histórico mantido (vários chamadores): hoje é o início adaptativo
// da tela remota — pull ou pedido de push, conforme memória/fallback.
function maybePullScreen(remoteId) {
  if (state.transportMode === 'livekit') return; // tela vem do servidor
  const p = state.participants.get(remoteId);
  if (!p || !p.sharing || remoteId === state.myId) return;
  const info = getScreenInInfo(remoteId, p.shareSessionId || null);
  if (state.screenInCalls.has(remoteId)) return;
  if (info.phase === 'connected' || info.phase === 'exhausted'
      || info.phase === 'push-wait' || info.phase === 'pushing'
      || info.retryTimer) return;
  // Antes da primeira tentativa, a sequência pode ser refeita se a voz
  // conectou nesse meio-tempo e indicou quem inicia bem.
  if (info.pullAttempts + info.pushAttempts === 0) {
    initScreenSequence(remoteId, info);
  }
  if (!info.sequence) initScreenSequence(remoteId, info);
  if (info.sequenceIndex >= info.sequence.length) {
    exhaustScreenIn(remoteId, info, info.lastReason || 'sem-frames');
    return;
  }
  const mode = info.sequence[info.sequenceIndex];
  if (mode === 'push') requestScreenPush(remoteId, info);
  else pullScreenFrom(remoteId);
}

function pullScreenFrom(remoteId) {
  const p = state.participants.get(remoteId);
  if (!p || !screenShareWanted(remoteId, p.shareSessionId || null)) return;
  if (state.screenInCalls.has(remoteId)) return;
  const sessionId = p.shareSessionId || null;
  const info = getScreenInInfo(remoteId, sessionId);
  if (!info.sequence) initScreenSequence(remoteId, info);
  info.sequenceIndex += 1;
  info.pullAttempts += 1;
  info.mode = 'pull';
  info.initiator = 'me';
  info.phase = 'pulling';
  info.startedAt = Date.now();
  info.currentAttemptLog = { mode: 'pull', initiator: 'me', reason: 'tentando' };
  info.attemptLog.push(info.currentAttemptLog);
  ensurePendingRemoteShare(remoteId, p.name, sessionId);
  let call = null;
  try {
    call = state.peer.call(remoteId, getDummyPullStream(), {
      metadata: {
        type: 'screen-pull', kind: 'screen-pull', name: state.myName,
        shareSessionId: sessionId, attempt: info.pullAttempts
      },
      constraints: { offerToReceiveVideo: true, offerToReceiveAudio: true }
    });
  } catch (e) { call = null; }
  if (!call) {
    handleScreenInFailure(remoteId, null, sessionId, 'call-failed');
    return;
  }
  state.screenInCalls.set(remoteId, call);
  capDummySenders(call);
  wireScreenInCall(remoteId, call, sessionId);
}

function wireScreenInCall(remoteId, call, sessionId) {
  const info = getScreenInInfo(remoteId, sessionId);
  attachScreenPcMonitoring(remoteId, call, 'in', sessionId, 0);
  if (info.timer) clearTimeout(info.timer);
  info.timer = setTimeout(() => {
    info.timer = null;
    if (state.screenInCalls.get(remoteId) !== call) return;
    const share = state.shares.get(remoteId);
    if (share && share.framesSeen) return;
    handleScreenInFailure(remoteId, call, sessionId, 'no-frames');
  }, SCREEN_NO_FRAMES_TIMEOUT_MS);
  call.on('stream', (remoteStream) => {
    if (state.screenInCalls.get(remoteId) !== call) return;
    const p = state.participants.get(remoteId);
    addShare(remoteId, remoteStream, (p && p.name) || 'Convidado', false, sessionId);
    if (state.participants.has(remoteId)) {
      upsertParticipant(remoteId, { sharing: true, shareSessionId: sessionId });
    }
  });
  call.on('close', () => handleScreenInFailure(remoteId, call, sessionId, 'closed'));
  call.on('error', () => handleScreenInFailure(remoteId, call, sessionId, 'error'));
}

function requestScreenPush(remoteId, info) {
  if (info.pushAttempts >= SCREEN_MAX_ATTEMPTS_PER_MODE) {
    exhaustScreenIn(remoteId, info, info.lastReason || 'push-esgotado');
    return;
  }
  const sent = sendTo(remoteId, {
    type: 'screen-push-request', shareSessionId: info.sessionId
  });
  if (!sent) {
    // Sem canal de dados agora: tenta o pedido de novo sem gastar a
    // tentativa nem avançar a sequência.
    info.phase = 'retry-wait';
    if (!info.retryTimer) {
      info.retryTimer = setTimeout(() => {
        info.retryTimer = null;
        maybePullScreen(remoteId);
      }, 1500);
    }
    return;
  }
  info.sequenceIndex += 1;
  info.pushAttempts += 1;
  info.mode = 'push';
  info.initiator = 'remote';
  info.phase = 'push-wait';
  info.pushRequestedAt = Date.now();
  info.startedAt = Date.now();
  info.currentAttemptLog = { mode: 'push', initiator: 'remote', reason: 'tentando' };
  info.attemptLog.push(info.currentAttemptLog);
  const share = state.shares.get(remoteId);
  if (share && !share.framesSeen) {
    share.overlay = 'receiving';
    if (info.attemptLog.length > 1) share.receivingNote = 'tentando outro caminho…';
    updateShareOverlay(remoteId);
  }
  if (info.timer) clearTimeout(info.timer);
  info.timer = setTimeout(() => {
    info.timer = null;
    if (state.screenInCalls.has(remoteId)) return;
    if (!screenShareWanted(remoteId, info.sessionId)) return;
    handleScreenInFailure(remoteId, null, info.sessionId, 'push-no-call');
  }, SCREEN_PUSH_WAIT_TIMEOUT_MS);
}

function exhaustScreenIn(remoteId, info, reason) {
  clearScreenInTimers(info);
  info.phase = 'exhausted';
  if (reason) info.lastReason = reason;
  forgetScreenModePref(remoteId);
  const share = state.shares.get(remoteId);
  if (share && !share.framesSeen) {
    share.overlay = 'black';
    share.receivingNote = '';
    share.blackAnnounced = true;
    updateShareOverlay(remoteId);
    updateResolutionLabels();
  }
  if (!info.exhaustedAnnounced && state.joined && state.participants.has(remoteId)) {
    info.exhaustedAnnounced = true;
    addChatMessage('', 'A tela de ' + participantName(remoteId)
      + ' não chegou até você, mesmo tentando nos dois sentidos. '
      + 'Confira se o Call do Rato está permitido no firewall dos dois PCs '
      + '(redes privada e pública) e, se continuar preta, cliquem em '
      + '"Copiar diagnóstico" e enviem para o Carllos.', true);
  }
}

function handleScreenInFailure(remoteId, call, sessionId, reason) {
  if (call && state.screenInCalls.get(remoteId) !== call) return;
  if (call) {
    state.screenInCalls.delete(remoteId);
    try { call.close(); } catch (e) {}
  }
  const info = getScreenInInfo(remoteId, sessionId);
  if (info.timer) { clearTimeout(info.timer); info.timer = null; }
  info.lastReason = reason;
  if (info.currentAttemptLog && info.currentAttemptLog.reason === 'tentando') {
    info.currentAttemptLog.reason = reason;
  }
  const share = state.shares.get(remoteId);
  const hadFrames = !!(share && share.framesSeen);
  if (!screenShareWanted(remoteId, sessionId)) {
    info.phase = 'idle';
    return;
  }
  if (hadFrames) {
    // Estava fluindo e caiu: ciclo novo começando pelo caminho que
    // acabou de funcionar, sem gastar o orçamento anterior.
    info.pullAttempts = 0;
    info.pushAttempts = 0;
    info.exhaustedAnnounced = false;
    initScreenSequence(remoteId, info);
    if (share) {
      share.framesSeen = false;
      share.overlay = 'receiving';
      share.receivingNote = 'tentando outro caminho…';
      updateShareOverlay(remoteId);
    }
  }
  const totalAttempts = info.pullAttempts + info.pushAttempts;
  if (!hadFrames && (totalAttempts >= SCREEN_MAX_ATTEMPTS_PER_MODE * 2
      || (info.sequence && info.sequenceIndex >= info.sequence.length))) {
    exhaustScreenIn(remoteId, info, reason);
    return;
  }
  info.phase = 'retry-wait';
  if (share && !share.framesSeen) {
    share.overlay = 'receiving';
    share.receivingNote = 'tentando outro caminho…';
    updateShareOverlay(remoteId);
  }
  if (info.retryTimer) clearTimeout(info.retryTimer);
  info.retryTimer = setTimeout(() => {
    info.retryTimer = null;
    maybePullScreen(remoteId);
  }, SCREEN_RETRY_BACKOFF_MS);
}

// Compatibilidade: nome antigo usado pelo monitoramento de ICE.
function cleanupScreenInCall(remoteId, call, sessionId, reason) {
  handleScreenInFailure(remoteId, call, sessionId, reason);
}

function handleScreenOutFailure(remoteId, call, sessionId, reason) {
  if (state.screenOutCalls.get(remoteId) !== call) return;
  state.screenOutCalls.delete(remoteId);
  try { call.close(); } catch (e) {}
  const entry = state.screenOutAttempts.get(remoteId);
  if (entry && entry.sessionId === sessionId) {
    entry.lastReason = reason;
    const last = entry.attemptLog && entry.attemptLog[entry.attemptLog.length - 1];
    if (last && last.reason === 'tentando') last.reason = reason;
  }
}

function attachScreenPcMonitoring(remoteId, call, direction, sessionId, tries) {
  const pc = call && call.peerConnection;
  if (!pc) {
    const map = direction === 'in' ? state.screenInCalls : state.screenOutCalls;
    if ((tries || 0) < 20 && map.get(remoteId) === call) {
      setTimeout(() => attachScreenPcMonitoring(remoteId, call, direction, sessionId, (tries || 0) + 1), 500);
    }
    return;
  }
  if (call._calltelaScreenMonitored) return;
  call._calltelaScreenMonitored = true;
  const fail = (reason) => {
    if (direction === 'in') cleanupScreenInCall(remoteId, call, sessionId, reason);
    else handleScreenOutFailure(remoteId, call, sessionId, reason);
  };
  const onState = () => {
    const map = direction === 'in' ? state.screenInCalls : state.screenOutCalls;
    if (map.get(remoteId) !== call) return;
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === 'failed' || conn === 'failed') {
      fail('ice-failed');
    } else if (ice === 'closed' || conn === 'closed') {
      fail('closed');
    } else if (ice === 'disconnected' || conn === 'disconnected') {
      if (!call._calltelaDisconnectTimer) {
        call._calltelaDisconnectTimer = setTimeout(() => {
          call._calltelaDisconnectTimer = null;
          if (map.get(remoteId) !== call) return;
          if (pc.iceConnectionState !== 'disconnected'
              && pc.connectionState !== 'disconnected') return;
          if (direction === 'in') {
            const share = state.shares.get(remoteId);
            // Tela estática válida pode ficar disconnected um tempo;
            // só derruba se nenhum frame chegou ou o último é antigo.
            if (share && share.framesSeen && Date.now() - share.lastFrameAt < 15000) return;
          }
          fail('ice-disconnected');
        }, 5000);
      }
    } else if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
      if (call._calltelaDisconnectTimer) {
        clearTimeout(call._calltelaDisconnectTimer);
        call._calltelaDisconnectTimer = null;
      }
    }
  };
  try {
    pc.addEventListener('iceconnectionstatechange', onState);
    pc.addEventListener('connectionstatechange', onState);
  } catch (e) { /* close/error/track/monitor ainda cobrem a limpeza */ }
}

// Push: quem transmite inicia a ligação. Usado quando esse é o caminho
// lembrado como bom para esse espectador (proativo ou a pedido dele) ou
// como fallback rápido quando o pull não entrega frames.
function maybeProactivePush(remoteId) {
  if (!state.sharing || !state.screenStream) return;
  const target = state.participants.get(remoteId);
  if (target && target.inCall === false) return; // so na sala
  const pref = getInitiatorPref(remoteId);
  if (pref && (pref.initiator === 'me' || pref.voiceInitiator === 'me')) {
    callScreenTo(remoteId);
  }
}

function callScreenTo(remoteId) {
  if (!state.peer || !state.screenStream || !state.sharing || remoteId === state.myId) return;
  const sessionId = state.shareSessionId;
  const entry = getScreenOutInfo(remoteId);
  const existing = state.screenOutCalls.get(remoteId);
  if (existing && entry.mode === 'push'
      && Date.now() - entry.lastAttemptAt < SCREEN_NO_FRAMES_TIMEOUT_MS + 1000) {
    return; // push recente já a caminho; pedido duplicado não reinicia
  }
  if (entry.pushAttempts >= SCREEN_OUT_PUSH_MAX_ATTEMPTS) return;
  if (existing) {
    state.screenOutCalls.delete(remoteId);
    try { existing.close(); } catch (e) {}
  }
  entry.pushAttempts += 1;
  entry.attempts += 1;
  entry.mode = 'push';
  entry.lastAttemptAt = Date.now();
  entry.lastReason = '';
  entry.attemptLog.push({ mode: 'push', initiator: 'me', reason: 'tentando' });
  const call = state.peer.call(remoteId, state.screenStream, {
    metadata: {
      type: 'screen', kind: 'screen', name: state.myName,
      shareSessionId: sessionId, attempt: entry.attempts
    }
  });
  if (!call) {
    entry.lastReason = 'call-failed';
    const last = entry.attemptLog[entry.attemptLog.length - 1];
    if (last) last.reason = 'call-failed';
    return;
  }
  state.screenOutCalls.set(remoteId, call);
  tuneScreenSender(call);
  attachScreenPcMonitoring(remoteId, call, 'out', sessionId, 0);
  call.on('close', () => handleScreenOutFailure(remoteId, call, sessionId, 'closed'));
  call.on('error', () => handleScreenOutFailure(remoteId, call, sessionId, 'error'));
}

function handleIncomingCall(call) {
  const remoteId = call.peer;
  const meta = call.metadata || {};
  const type = (meta.type === 'screen-pull' || meta.kind === 'screen-pull')
    ? 'screen-pull'
    : (meta.type === 'screen' || meta.kind === 'screen') ? 'screen' : 'voice';
  // Chamada de mídia sozinha não cria participante sem nome ("Convidado"
  // fantasma): presença vem do canal de dados (hello/heartbeat).
  if (meta.name || state.participants.has(remoteId)) {
    upsertParticipant(remoteId, { name: meta.name });
    touchParticipant(remoteId);
  }

  if (type === 'voice') {
    const existing = state.voiceCalls.get(remoteId);
    if (existing && existing !== call) {
      if (isVoiceHealthy(remoteId)) {
        try { call.close(); } catch (e) {}
        return;
      }
      // Chamada anterior quebrada/congelada não pode bloquear a nova.
      state.voiceCalls.delete(remoteId);
      try { existing.close(); } catch (e) {}
    }
    const info = getVoiceInfo(remoteId);
    if (typeof meta.attempt === 'number') {
      info.attempts = Math.max(info.attempts, meta.attempt);
    } else if (!existing) {
      info.attempts += 1;
    }
    info.totalAttempts += 1;
    info.initiator = 'remote';
    info.waitingReverse = false;
    info.status = 'connecting';
    info.streamReceived = false;
    info.bytesReceived = null;
    info.lastBytesReceived = null;
    info.startedAt = Date.now();
    info.connectedAt = 0;
    announceVoice(remoteId, 'connecting-' + info.attempts,
      'Conectando voz com ' + participantName(remoteId) + '…');
    state.voiceCalls.set(remoteId, call);
    call.answer(state.micStream || undefined);
    wireVoiceCall(remoteId, call);
  } else if (type === 'screen-pull') {
    // Espectador ligou pedindo minha tela: atendo com o stream da tela
    // (vídeo + som do sistema) só se a sessão é a minha transmissão atual.
    const sessionId = meta.shareSessionId || null;
    if (!state.sharing || !state.screenStream
        || (sessionId && sessionId !== state.shareSessionId)) {
      try { call.close(); } catch (e) {}
      return;
    }
    const entry = getScreenOutInfo(remoteId);
    const existing = state.screenOutCalls.get(remoteId);
    if (existing && existing !== call) {
      const pref = getInitiatorPref(remoteId);
      if (entry.mode === 'push'
          && Date.now() - entry.lastAttemptAt < SCREEN_NO_FRAMES_TIMEOUT_MS + 1000
          && pref && (pref.initiator === 'me' || pref.voiceInitiator === 'me')) {
        // Meu push (iniciador lembrado como bom) já está a caminho; o
        // pull simultâneo do espectador não pode derrubá-lo. Fechar o
        // pull faz o espectador avançar para pedir/aceitar o push.
        try { call.close(); } catch (e) {}
        return;
      }
      // Pull novo do mesmo espectador substitui o anterior.
      state.screenOutCalls.delete(remoteId);
      try { existing.close(); } catch (e) {}
    }
    entry.pullAnswers += 1;
    entry.attempts += 1;
    entry.mode = 'pull';
    entry.lastAttemptAt = Date.now();
    entry.lastReason = '';
    entry.attemptLog.push({ mode: 'pull', initiator: 'remote', reason: 'tentando' });
    state.screenOutCalls.set(remoteId, call);
    call.answer(state.screenStream);
    tuneScreenSender(call);
    attachScreenPcMonitoring(remoteId, call, 'out', state.shareSessionId, 0);
    // Stream que volta é o dummy do espectador: ignorar (sem tile).
    call.on('close', () => handleScreenOutFailure(remoteId, call, state.shareSessionId, 'closed'));
    call.on('error', () => handleScreenOutFailure(remoteId, call, state.shareSessionId, 'error'));
  } else {
    const sessionId = meta.shareSessionId || null;
    const existing = state.screenInCalls.get(remoteId);
    if (existing && existing !== call) {
      const share = state.shares.get(remoteId);
      const existingPc = existing.peerConnection;
      const existingHealthy = share && share.framesSeen
        && (!sessionId || !share.sessionId || share.sessionId === sessionId)
        && existingPc && (existingPc.iceConnectionState === 'connected'
          || existingPc.iceConnectionState === 'completed'
          || existingPc.connectionState === 'connected');
      if (existingHealthy) {
        try { call.close(); } catch (e) {} // duplicada da mesma transmissão boa
        return;
      }
      // Chamada antiga presa/preta não pode bloquear a retransmissão.
      state.screenInCalls.delete(remoteId);
      try { existing.close(); } catch (e) {}
      if (share && sessionId && share.sessionId && share.sessionId !== sessionId) {
        removeShare(remoteId);
      }
    }
    state.suppressedShares.delete(remoteId);
    if (meta.name || state.participants.has(remoteId)) {
      upsertParticipant(remoteId, {
        name: meta.name, sharing: true, shareSessionId: sessionId
      });
    }
    const pending = ensurePendingRemoteShare(remoteId, meta.name, sessionId);
    if (pending && !pending.framesSeen) {
      pending.overlay = 'receiving';
      pending.startedAt = Date.now();
      pending.blackAnnounced = false;
      updateShareOverlay(remoteId);
    }
    const inInfo = getScreenInInfo(remoteId, sessionId);
    if (inInfo.phase !== 'push-wait') {
      // Push proativo (ou enquanto um pull meu estava pendente): conta
      // como tentativa e substitui a chamada pendente/quebrada acima.
      if (!inInfo.sequence) initScreenSequence(remoteId, inInfo);
      inInfo.pushAttempts += 1;
      inInfo.sequenceIndex = Math.min(
        inInfo.sequence.length, inInfo.sequenceIndex + 1);
      inInfo.currentAttemptLog = { mode: 'push', initiator: 'remote', reason: 'tentando' };
      inInfo.attemptLog.push(inInfo.currentAttemptLog);
      if (inInfo.timer) { clearTimeout(inInfo.timer); inInfo.timer = null; }
      if (inInfo.retryTimer) { clearTimeout(inInfo.retryTimer); inInfo.retryTimer = null; }
    }
    inInfo.mode = 'push';
    inInfo.initiator = 'remote';
    inInfo.phase = 'pushing';
    inInfo.startedAt = Date.now();
    state.screenInCalls.set(remoteId, call);
    call.answer(); // só recebo a tela; minha voz vai em outra chamada
    wireScreenInCall(remoteId, call, sessionId);
  }
}

/* ---------------- transmissão de tela ---------------- */

async function openPicker() {
  const modal = $('picker-modal');
  const grid = $('picker-grid');
  const err = $('picker-error');
  grid.textContent = '';
  err.hidden = true;
  const audioToggle = $('picker-share-audio');
  if (audioToggle) audioToggle.checked = loadSettings().shareSystemAudio !== false;
  modal.hidden = false;
  const loading = document.createElement('p');
  loading.className = 'picker-hint';
  loading.textContent = 'Carregando telas e janelas…';
  grid.appendChild(loading);
  try {
    if (!window.calltela || !window.calltela.getSources) {
      throw new Error('Este navegador não permite transmitir a tela. Use Chrome ou Edge no computador.');
    }
    const sources = await window.calltela.getSources();
    grid.textContent = '';
    if (!sources || sources.length === 0) {
      err.textContent = 'Nenhuma tela ou janela foi encontrada para transmitir.';
      err.hidden = false;
      return;
    }
    // Telas primeiro, depois janelas.
    sources.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'screen' ? -1 : 1));
    for (const source of sources) {
      const btn = document.createElement('button');
      btn.className = 'picker-item';
      const img = document.createElement('img');
      img.src = source.thumbnail;
      img.alt = '';
      const nm = document.createElement('span');
      nm.className = 'picker-name';
      nm.textContent = source.name;
      nm.title = source.name;
      const kind = document.createElement('span');
      kind.className = 'picker-kind';
      kind.textContent = source.kind === 'screen'
        ? 'Tela inteira (recomendado)'
        : 'Janela (jogo/app pode ficar preto; se ficar, use a tela inteira)';
      btn.append(img, nm, kind);
      btn.addEventListener('click', () => {
        const toggle = $('picker-share-audio');
        const withAudio = !toggle || toggle.checked;
        loadSettings().shareSystemAudio = withAudio;
        saveSettings();
        startShare(source.id, source.kind, withAudio);
      });
      grid.appendChild(btn);
    }
  } catch (e) {
    grid.textContent = '';
    err.textContent = 'Não foi possível listar as telas: ' + (e && e.message ? e.message : e);
    err.hidden = false;
  }
}

/* 1.7.33: eco das vozes na live. O loopback do Windows captura
   TODO o audio do sistema, inclusive as vozes da call tocando
   neste PC (e a minha voz voltando pelo outro lado). A exclusao
   nativa (restrictOwnAudio) exige Chromium 141+/Electron 43+ e o
   runtime empacotado e o Electron 33, que o auto-update (so asar)
   nao troca. Alternativa que elimina o eco perceptivel: o audio
   da live passa por um ganho que abaixa para ~8% enquanto alguem
   esta falando (eu ou qualquer participante) e volta suave no
   silencio. O som do jogo continua na live, so recua sob a voz;
   quem transmite continua ouvindo as pessoas normalmente. */
function shareVoiceActive() {
  const threshold = loadSettings().sensitivity || 0.035;
  if (!state.muted && state.micLevel > threshold) return true;
  for (const [id, level] of state.remoteAudioLevel) {
    const p = state.participants.get(id);
    if (level > threshold * 0.6 && p && !p.muted
        && p.inCall !== false) return true;
  }
  return false;
}
function updateShareAudioDuck(now) {
  const duck = state.shareAudioDuck;
  if (!duck) return state.shareAudioDuckGain;
  const t = typeof now === 'number' ? now : Date.now();
  if (shareVoiceActive()) duck.lastVoiceAt = t;
  const target = (t - duck.lastVoiceAt < 350) ? 0.08 : 1;
  if (target !== duck.target) {
    duck.target = target;
    try {
      duck.gain.gain.setTargetAtTime(target,
        duck.ctx.currentTime || 0, target < 1 ? 0.03 : 0.25);
    } catch (e) { duck.gain.gain.value = target; }
  }
  state.shareAudioDuckGain = target;
  return target;
}
function setupShareAudioDuck(stream) {
  teardownShareAudioDuck();
  state.shareAudioDuckGain = 1;
  const rawTrack = stream.getAudioTracks()[0];
  if (!rawTrack) return stream;
  try {
    if (!state.audioCtx) {
      state.audioCtx = new (window.AudioContext
        || window.webkitAudioContext)();
    }
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
      if (ctx.state !== 'running') return stream;
    }
    const source = ctx.createMediaStreamSource(
      new MediaStream([rawTrack]));
    const gain = ctx.createGain();
    gain.gain.value = 1;
    const dest = ctx.createMediaStreamDestination();
    source.connect(gain);
    gain.connect(dest);
    const processed = dest.stream.getAudioTracks()[0];
    if (!processed) return stream;
    if (stream.removeTrack && stream.addTrack) {
      stream.removeTrack(rawTrack);
      stream.addTrack(processed);
    } else {
      return stream;
    }
    state.shareAudioDuck = {
      ctx, source, gain, rawTrack, processed,
      target: 1, lastVoiceAt: 0,
      timer: setInterval(() => updateShareAudioDuck(), 80)
    };
    return stream;
  } catch (e) {
    // Sem WebAudio, a live segue com o loopback cru (como antes).
    state.shareAudioDuck = null;
    return stream;
  }
}
function teardownShareAudioDuck() {
  const duck = state.shareAudioDuck;
  if (!duck) return;
  state.shareAudioDuck = null;
  state.shareAudioDuckGain = 1;
  if (duck.timer) clearInterval(duck.timer);
  try { duck.source.disconnect(); } catch (e) {}
  try { duck.gain.disconnect(); } catch (e) {}
  try { duck.rawTrack.stop(); } catch (e) {}
}

async function startShare(sourceId, sourceKind, withSystemAudio) {
  $('picker-modal').hidden = true;
  if (state.sharing || state.startingShare) return;
  state.startingShare = true;
  try {
    await startShareInner(sourceId, sourceKind, withSystemAudio);
  } finally {
    state.startingShare = false;
  }
}
async function startShareInner(sourceId, sourceKind, withSystemAudio) {
  const joinedAtStart = state.joined;
  try {
    const capture = async (withAudio) => {
      await window.calltela.setSelectedSource(sourceId);
      return navigator.mediaDevices.getDisplayMedia({
        video: {
          // 1.7.10: ate 4K na resolucao real da tela/janela
          // escolhida (ideal nao faz upscale de tela menor).
          width: { ideal: 3840, max: 3840 },
          height: { ideal: 2160, max: 2160 },
          frameRate: { ideal: 30, max: 30 }
        },
        // 1.7.33: restrictOwnAudio pede ao Chromium para excluir o
        // audio do proprio app (vozes da call) do loopback. O
        // runtime atual (Electron 33/Chromium 130) ainda ignora a
        // restricao, entao o ducking abaixo segura o eco; quando o
        // runtime atualizar, a exclusao passa a valer sozinha.
        audio: withAudio ? {
          restrictOwnAudio: true,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        } : false
      });
    };
    // 1.7.20: audio do sistema e opcao do seletor. No Windows o
    // loopback so existe para tela inteira (main.js); janela vai sem
    // audio em vez de derrubar a captura. Desligado = so video.
    const wantAudio = withSystemAudio !== false;
    const audioPossible = wantAudio && sourceKind === 'screen';
    let stream;
    try {
      stream = await capture(audioPossible);
    } catch (err) {
      // Alguns PCs rejeitam o áudio do sistema (loopback); tenta só o vídeo.
      if (err && err.name === 'NotReadableError') stream = await capture(false);
      else throw err;
    }
    if (joinedAtStart && !state.joined) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch (e) {}
      }
      return;
    }
    const shareAudioActive = stream.getAudioTracks().length > 0;
    state.shareAudioActive = shareAudioActive;
    if (shareAudioActive) setupShareAudioDuck(stream);
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('Nenhuma imagem de tela foi capturada.');
    try { videoTrack.contentHint = 'motion'; } catch (e) {} // fluidez > detalhe parado (1.7.10)
    const sessionId = randomSuffix(10);
    state.screenStream = stream;
    state.sharing = true;
    state.shareSessionId = sessionId;
    state.shareSourceKind = sourceKind || '';
    state.screenOutAttempts.clear();
    if (screenQualityMode() === 'auto') {
      state.screenQualityLevel = 0;
      state.screenQualityGoodChecks = 0;
      state.screenQualityBadChecks = 0;
      state.screenQualityChangedAt = Date.now();
    }
    videoTrack.addEventListener('ended', () => {
      if (state.shareSessionId === sessionId) stopShare(true);
    });
    videoTrack.addEventListener('mute', () => {
      if (state.shareSessionId !== sessionId || !state.sharing) return;
      toast('A captura da sua tela ficou sem imagem. Se não voltar, pare e transmita a tela inteira.');
      if (state.localShareMutedTimer) clearTimeout(state.localShareMutedTimer);
      state.localShareMutedTimer = setTimeout(() => {
        state.localShareMutedTimer = null;
        if (state.shareSessionId === sessionId && state.sharing && videoTrack.muted) {
          stopShare(true, 'Sua transmissão foi encerrada porque a captura ficou sem imagem. '
            + 'Transmita a tela inteira de novo.');
        }
      }, 6000);
    });
    videoTrack.addEventListener('unmute', () => {
      if (state.localShareMutedTimer) {
        clearTimeout(state.localShareMutedTimer);
        state.localShareMutedTimer = null;
      }
    });
    if (shareAudioActive) stopLocalSoundboardPlayback();
    addShare(state.myId, stream, state.myName, true, sessionId);
    state.focusedShareId = state.myId;
    renderStage();
    renderParticipants();
    updateControls();
    // Avisa a sessão nova ANTES das chamadas de mídia, para o outro lado
    // criar o tile "Recebendo…" e saber qual sessão esperar.
    announceShareStart();
    sendState();
    if (state.transportMode === 'livekit') {
      lkPublishScreen(stream).catch((err) => {
        addLogMessage('Não consegui publicar sua tela no servidor '
          + '(LiveKit): ' + ((err && err.message) || err)
          + '. A voz continua; pare e transmita de novo.', true);
      });
    } else {
      // Para quem já provou que eu inicio bem, já ligo a tela direto (push);
      // os demais puxam ou pedem conforme a memória deles.
      for (const remoteId of state.participants.keys()) {
        maybeProactivePush(remoteId);
      }
    }
    const s = videoTrack.getSettings ? videoTrack.getSettings() : {};
    if (s.width && s.height) {
      toast('Transmitindo em ' + s.width + '×' + s.height + (s.height >= 2000 ? ' (4K)' : s.width >= 1920 && s.height >= 1080 ? ' (1080p)' : '') + '.'
        + (sourceKind === 'window' ? ' Se o outro lado vir preto, transmita a tela inteira.' : ''));
    } else {
      toast('Transmissão de tela iniciada.');
    }
    if (wantAudio && sourceKind !== 'screen') {
      toast('Janela transmitida sem o áudio do sistema. Para incluir o som do jogo, transmita a tela inteira.');
    } else if (wantAudio && !shareAudioActive) {
      toast('A tela está transmitindo, mas o áudio do sistema não entrou neste PC.');
      addLogMessage('Áudio do sistema não capturado (loopback indisponível); a live segue só com imagem e a voz normal.', false);
    } else if (shareAudioActive) {
      addLogMessage('Transmitindo tela com o áudio do sistema/jogo junto. '
        + 'O som da live recua enquanto alguém fala para as vozes da '
        + 'call não ecoarem na transmissão, e os efeitos do soundboard '
        + 'não tocam neste PC durante a live para não duplicar.', false);
    }
    refreshSoundboardPanelIfOpen();
    addChatMessage('', 'Você começou a transmitir a tela.', true);
  } catch (err) {
    state.screenStream = null;
    state.sharing = false;
    state.shareAudioActive = false;
    refreshSoundboardPanelIfOpen();
    state.shareSessionId = null;
    state.shareSourceKind = '';
    updateControls();
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      toast('Transmissão cancelada.');
    } else {
      showBanner('Não foi possível transmitir a tela: ' + (err && err.message ? err.message : err));
      setTimeout(() => showBanner(''), 7000);
    }
  }
}

function stopShare(fromTrackEnded, customMessage, opts) {
  if (!state.sharing && !state.screenStream) return;
  const sessionId = state.shareSessionId;
  const stream = state.screenStream;
  const outCalls = Array.from(state.screenOutCalls.entries());
  state.sharing = false;
  state.shareSessionId = null;
  state.shareSourceKind = '';
  state.shareAudioActive = false;
  state.screenStream = null;
  teardownShareAudioDuck();
  if (state.localShareMutedTimer) {
    clearTimeout(state.localShareMutedTimer);
    state.localShareMutedTimer = null;
  }
  // share-stop + estado vão ANTES de parar tracks/fechar chamadas, com uma
  // pequena espera para a mensagem sair — tile preso do outro lado era
  // exatamente o fechamento da mídia sem aviso confiável.
  announceShareStop(sessionId);
  sendState();
  refreshSoundboardPanelIfOpen();
  if (state.transportMode === 'livekit') lkUnpublishScreen();
  removeShare(state.myId);
  renderParticipants();
  updateControls();
  if (opts && opts.silent) {
    // Transferencia de call: quem avisa e o fluxo de takeover.
  } else if (customMessage) {
    toast(customMessage);
    addChatMessage('', customMessage, true);
  } else if (fromTrackEnded) {
    toast('A captura da tela foi encerrada. A call de voz continua.');
    addChatMessage('', 'Sua transmissão de tela foi encerrada (captura interrompida).', true);
  } else {
    toast('Transmissão de tela encerrada. A call de voz continua.');
    addChatMessage('', 'Você parou de transmitir a tela.', true);
  }
  setTimeout(() => {
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch (e) {}
      }
    }
    for (const [remoteId, call] of outCalls) {
      if (state.screenOutCalls.get(remoteId) === call) {
        state.screenOutCalls.delete(remoteId);
      }
      try { call.close(); } catch (e) {}
    }
  }, 300);
}

/* ---------------- controles ---------------- */

function updateControls() {
  // Controles únicos, no painel inferior esquerdo: microfone/ouvir ao
  // lado da engrenagem e, dentro da call, Transmitir tela + Sair.
  const callActions = $('call-actions');
  if (callActions) callActions.hidden = !state.joined;
  const shareBtn = $('share-btn');
  if (shareBtn) shareBtn.classList.toggle('sharing', state.sharing);
  const shareLabel = $('share-label');
  if (shareLabel) {
    shareLabel.textContent = state.sharing ? 'Parar transmissão' : 'Transmitir tela';
  }
  const userMute = $('user-mute-btn');
  if (userMute) {
    userMute.classList.toggle('off', state.muted);
    userMute.classList.toggle('ptt-live',
      pttModeEnabled() && state.pttHeld && !state.muted);
    userMute.innerHTML = iconSvg(state.muted ? 'mic-off' : 'mic');
    userMute.title = pttModeEnabled()
      ? (state.pttHeld && !state.muted
        ? 'Push-to-talk: falando agora (solte a tecla para mutar)'
        : 'Push-to-talk: segure ' + shortcutLabel(loadSettings().pttKey)
          + ' para falar')
      : (state.muted ? 'Desmutar microfone' : 'Mutar microfone');
  }
  const userDeafen = $('user-deafen-btn');
  if (userDeafen) {
    userDeafen.classList.toggle('off', state.deafened);
    userDeafen.innerHTML = iconSvg(state.deafened ? 'eye-off' : 'headphones');
  }
  renderOwnPanel();
}

function pttModeEnabled() { return loadSettings().inputMode === 'ptt'; }
function effectiveMuted() {
  return state.manualMuted
    || (pttModeEnabled() && state.joined && !state.pttHeld);
}
async function applyEffectiveMute() {
  const muted = effectiveMuted();
  state.muted = muted;
  if (state.micStream) {
    for (const track of state.micStream.getAudioTracks()) track.enabled = !muted;
  }
  if (state.micRawStream) {
    for (const track of state.micRawStream.getAudioTracks()) track.enabled = !muted;
  }
  if (state.transportMode === 'livekit' && state.lkRoom && state.micStream) {
    try {
      await ensureLiveKitMicPublication(
        state.micStream, muted ? 'mutar' : 'desmutar');
    } catch (e) {
      showBanner('Nao consegui ' + (muted ? 'mutar' : 'desmutar')
        + ' o microfone no servidor: ' + (e && e.message ? e.message : e));
    }
  }
  updateControls();
  renderParticipants();
  sendState();
}
async function setMuted(muted) {
  state.manualMuted = !!muted;
  return applyEffectiveMute();
}
function setPttHeld(held) {
  if (state.pttHeld === !!held) return;
  state.pttHeld = !!held;
  if (pttModeEnabled() && state.joined) applyEffectiveMute();
  else updateControls();
}
async function registerGlobalShortcuts() {
  const settings = loadSettings();
  if (!window.calltela || typeof window.calltela.setShortcuts !== 'function') {
    state.globalShortcutsOk = { mute: false, deafen: false };
    return state.globalShortcutsOk;
  }
  try {
    state.globalShortcutsOk = await window.calltela.setShortcuts({
      mute: shortcutAccelerator(settings.muteKey),
      deafen: shortcutAccelerator(settings.deafenKey)
    }) || {};
  } catch (e) { state.globalShortcutsOk = { mute: false, deafen: false }; }
  const status = $('shortcut-status');
  if (status) {
    status.textContent = state.globalShortcutsOk.mute
      && state.globalShortcutsOk.deafen
      ? 'Atalhos globais ativos: mutar e ensurdecer funcionam com o jogo em foco.'
      : 'Atalho global indisponível para alguma combinação (outro programa pode estar usando); dentro do Call do Rato ela continua funcionando.';
  }
  return state.globalShortcutsOk;
}
function handleShortcutAction(action) {
  if (action === 'mute') setMuted(!state.manualMuted);
  else if (action === 'deafen') setDeafened(!state.deafened);
}
function isTypingTarget(e) {
  const t = e && e.target;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
    || t.tagName === 'SELECT' || t.isContentEditable);
}
function handleShortcutKeyDown(e) {
  if (state.shortcutCapture) {
    if (e.preventDefault) e.preventDefault();
    if (e.code === 'Escape') { state.shortcutCapture = null; renderShortcutButtons(); return; }
    if (['ControlLeft','ControlRight','ShiftLeft','ShiftRight','AltLeft','AltRight','MetaLeft','MetaRight'].includes(e.code)) return;
    const settings = loadSettings();
    const binding = { code: e.code, ctrl: !!e.ctrlKey, shift: !!e.shiftKey, alt: !!e.altKey };
    if (state.shortcutCapture === 'ptt') settings.pttKey = binding;
    else if (state.shortcutCapture === 'mute') settings.muteKey = binding;
    else settings.deafenKey = binding;
    state.shortcutCapture = null;
    saveSettings(settings);
    renderShortcutButtons();
    registerGlobalShortcuts();
    return;
  }
  const settings = loadSettings();
  if (pttModeEnabled() && shortcutMatches(e, settings.pttKey)
      && !isTypingTarget(e)) {
    if (!e.repeat) setPttHeld(true);
    return;
  }
  if (isTypingTarget(e)) return;
  if (shortcutMatches(e, settings.muteKey) && !state.globalShortcutsOk.mute) {
    if (e.preventDefault) e.preventDefault();
    handleShortcutAction('mute');
  } else if (shortcutMatches(e, settings.deafenKey)
      && !state.globalShortcutsOk.deafen) {
    if (e.preventDefault) e.preventDefault();
    handleShortcutAction('deafen');
  }
}
function handleShortcutKeyUp(e) {
  const settings = loadSettings();
  if (pttModeEnabled() && e && e.code === settings.pttKey.code) {
    setPttHeld(false);
  }
}
function renderShortcutButtons() {
  const settings = loadSettings();
  const map = [['ptt-key-btn', settings.pttKey, 'ptt'],
    ['mute-key-btn', settings.muteKey, 'mute'],
    ['deafen-key-btn', settings.deafenKey, 'deafen']];
  for (const [id, binding, action] of map) {
    const btn = $(id);
    if (!btn) continue;
    btn.textContent = state.shortcutCapture === action
      ? 'Aperte a tecla…' : shortcutLabel(binding);
    btn.classList.toggle('capturing', state.shortcutCapture === action);
  }
}

function setDeafened(deafened) {
  state.deafened = deafened;
  if (!deafened && state.deafenMutedMic) {
    // Ensurdecer mutou meu mic; desensurdecer devolve (antes ficava
    // mutado esquecido: ouvia todo mundo, ninguem ouvia a pessoa).
    state.deafenMutedMic = false;
    setMuted(false);
  }
  document.querySelectorAll('audio[data-voice-for]').forEach((a) => {
    applyRemoteVoiceVolume(a.dataset.voiceFor);
  });
  document.querySelectorAll('.share-tile').forEach((tile) => {
    const video = tile.querySelector('video[data-remote="1"]');
    if (video) applyStreamVolumeToVideo(tile.dataset.ownerId, video);
  });
  if (deafened && !state.manualMuted) {
    state.deafenMutedMic = true;
    setMuted(true);
  }
  updateControls();
}

/* ---------------- entrar / criar / sair ---------------- */

function readName() {
  const profile = loadProfile();
  const input = $('name-input');
  const name = (profile.displayName || (input && input.value) || '').trim().slice(0, 30);
  if (!name) {
    showStartError('Coloque seu nome no perfil primeiro, para os outros saberem quem entrou na call.');
    openSettings('perfil');
    return null;
  }
  if (!profile.displayName) {
    profile.displayName = name;
    saveProfile(profile);
  }
  return name;
}

function enterCallScreen() {
  renderTextChannel();
  closeModal('group-modal');
  renderGroups();
  renderParticipants();
  updateControls();
  renderStage();
  updateGroupEntryButton();
}

function updateGroupEntryButton() {
  const btn = $('reopen-group-btn');
  if (!btn) return;
  // Visível sempre que a entrada do grupo não está confirmada aberta
  // (nem por mim, nem por outra pessoa anunciada).
  const show = state.transportMode !== 'livekit'
    && state.entryMode === 'group' && state.joined
    && !state.discoveryPeer
    && !state.groupHostId
    && !(state.isHost && state.myId === hostPeerId(currentCallCode()));
  btn.hidden = !show;
}

function finishJoin() {
  const firstFinish = !state.joined;
  if (firstFinish) {
    state.mySessionId = randomSuffix(16);
    state.wasInCallCode = state.roomCode || '';
    state.netDroppedAt = 0;
  }
  state.joined = true;
  state.joinSettled = true;
  state.callTransferredNotice = '';
  if (firstFinish) {
    // 1.7.30: entrar na call logado reivindica a presenca ativa da
    // conta; outro aparelho da mesma conta sai so da call.
    claimCallTakeover();
    flushPendingRemoteVoice();
    if (state.transportMode === 'livekit' && state.lkRoom
        && state.lkRoom.remoteParticipants) {
      for (const participant of state.lkRoom.remoteParticipants.values()) {
        lkScanRemoteParticipant(participant);
      }
    }
  }
  // Quem já estava na call entra no controle de presença em silêncio;
  // só a MINHA entrada toca o som, uma única vez.
  seedCallSoundPresence();
  if (firstFinish && !state.ownJoinSoundPlayed) {
    state.ownJoinSoundPlayed = true;
    primeCallSounds();
    playCallSound('join');
  }
  clearTimeout(state.joinTimer);
  clearTimeout(state.joinRetryTimer);
  if (state.entryStatusTimer) {
    clearInterval(state.entryStatusTimer);
    state.entryStatusTimer = null;
  }
  state.entryGuestFailQueue = [];
  if (state.entryPrewarm && state.entryPrewarm.peer === state.peer) {
    if (state.entryPrewarm.timer) clearTimeout(state.entryPrewarm.timer);
    state.entryPrewarm = null;
  }
  if (firstFinish && state.entryMode === 'group' && state.roomCode) {
    const winPath = state.entryWinningPath
      || (state.isHost && state.myId === hostPeerId(currentCallCode())
        ? 'open' : '');
    if (winPath) {
      const totalMs = state.entryStartedAt
        ? Date.now() - state.entryStartedAt : 0;
      rememberEntryPath(state.roomCode, state.voiceChannelId,
        winPath, totalMs);
      recordEntryTiming(winPath,
        state.entryStartedAt || Date.now(), 'entrou');
    }
  }
  setStartBusy(false);
  showStartStatus('');
  enterCallScreen();
  if (firstFinish) restoreChatHistory();
  attachAnalyser(state.myId, state.micStream);
  if (state.entryMode === 'group') {
    if (state.isHost && state.myId === hostPeerId(currentCallCode())) {
      state.groupDiscoveryState = 'opener';
      state.groupHostId = state.myId;
    } else if (state.groupHostId) {
      state.groupDiscoveryState = 'other';
    }
    const openedHere = state.isHost && state.myId === hostPeerId(currentCallCode());
    addChatMessage('', state.transportMode === 'livekit'
      ? 'Você entrou na call da Sala Geral pelo modo servidor (LiveKit). '
        + 'Quem tem o convite e o servidor configurado entra aqui.'
      : openedHere
        ? 'Você abriu a call da Sala Geral. '
          + 'Quem tem o convite pode entrar.'
        : 'Você entrou na call da Sala Geral.', true);
  } else {
    addChatMessage('', 'Você entrou na sala ' + state.roomCode + '. Passe o código para quem você quer chamar.', true);
  }
  if (!state.isHost) toast(state.entryMode === 'group'
    ? 'Você entrou na call da Sala Geral!'
    : 'Você entrou na call!');
  updateGroupEntryButton();
  destroyReverseJoin();
  if (state.entryMode === 'group') clearPendingInvite(state.roomCode);
  state.enteringGroupCode = '';
  state.discoveryNotice = '';
  state.groupClaimPeerId = null;
  if (state.entryMode === 'group' && state.roomCode
      && state.transportMode !== 'livekit' && !serverModeBlocksP2p()) {
    // Já dentro, ajudo o próximo a entrar segurando uma entrada
    // alternativa (se eu não for quem segura a principal).
    maintainEntrySlots();
    // Dentro da call a lista local manda; a sonda volta ao sair.
    const group = currentCallGroup()
      || { name: state.groupName, code: state.roomCode };
    const roster = buildRosterPayload();
    if (roster) applyPresenceRoster(group, roster);
    presenceProbeState(presenceProbeKey(state.roomCode, state.voiceChannelId)).nextDueAt = Date.now() + 30000;
    state.joinSlotIdleScans = 0;
    scheduleJoinSlotScan(300);
  }
  if (state.entryMode === 'group' && state.hostKeepOnlineCode === state.roomCode
      && state.voiceChannelId === 'geral') {
    state.hostOnlineActive = true;
    state.hostOnlineAttempts = 0;
    state.hostOnlineNextTryAt = 0;
    setDeafened(true); // também silencia o microfone
    notifyHostModeToMain(true);
    sendState();
    addLogMessage('Manter sala online ativo: você está no canal Geral '
      + 'mutado, segurando a entrada da sala. A sala fica online '
      + 'enquanto este PC estiver ligado com o Call do Rato aberto.', false);
    renderParticipants();
  }
  if (state.joinResolve) {
    const resolve = state.joinResolve;
    state.joinResolve = null;
    state.joinReject = null;
    resolve(true);
  }
}

// Limpa uma tentativa de entrada que falhou, preservando microfone, nome
// e grupo/sala para a próxima tentativa (claim <-> guest) poder acontecer.
function destroyEntryReusePeer() {
  const reuse = state.entryReusePeer;
  state.entryReusePeer = null;
  if (!reuse) return;
  if (reuse.timer) clearTimeout(reuse.timer);
  if (reuse.peer && reuse.peer !== state.peer) destroyPeer(reuse.peer);
  else if (reuse.peer && reuse.peer === state.peer) {
    destroyPeer(reuse.peer);
    state.peer = null;
  }
}
function cleanupJoinAttempt(opts) {
  const keepForRetry = !!(opts && opts.keepForRetry);
  if (!keepForRetry) {
    destroyReverseJoin();
    destroyEntryReusePeer();
  }
  closeAllCallConns();
  if (state.entryStatusTimer) {
    clearInterval(state.entryStatusTimer);
    state.entryStatusTimer = null;
  }
  state.entryGuestFailQueue = [];
  if (state.entryRace) state.entryRace.cancelled = true;
  state.entryRace = null;
  if (state.entryPrewarm && state.entryPrewarm.peer === state.peer) {
    if (state.entryPrewarm.timer) clearTimeout(state.entryPrewarm.timer);
    state.entryPrewarm = null;
  }
  for (const entry of state.pendingJoinAnnounce.values()) {
    clearTimeout(entry.timer);
    clearTimeout(entry.confirmTimer);
  }
  state.pendingJoinAnnounce.clear();
  destroyEntrySlots();
  clearTimeout(state.joinTimer);
  clearTimeout(state.joinRetryTimer);
  state.joinTimer = null;
  state.joinRetryTimer = null;
  state.joinResolve = null;
  state.joinReject = null;
  const reusePeer = keepForRetry && state.entryReusePeer
    ? state.entryReusePeer.peer : null;
  if (state.peer && state.peer !== reusePeer) {
    destroyPeer(state.peer);
    state.peer = null;
  } else if (reusePeer) {
    state.peer = null; // guardado p/ próximo ciclo, não destruído
  }
  state.joined = false;
  state.isHost = false;
  state.discoveryConnId = null;
  state.groupHostId = null;
  state.groupDiscoveryState = 'unknown';
  for (const remoteId of Array.from(state.voiceTimers.keys())) clearVoiceTimers(remoteId);
  state.voiceTimers.clear();
  state.voiceInfo.clear();
  state.voiceRetries.clear();
  state.voiceStatusAnnounced.clear();
  state.remoteAudioLevel.clear();
  state.participants.clear();
  state.soundPresence.clear();
  state.ownJoinSoundPlayed = false;
  state.dataConns.clear();
  state.voiceCalls.clear();
  state.screenOutCalls.clear();
  state.screenInCalls.clear();
  state.screenOutAttempts.clear();
  for (const info of state.screenInInfo.values()) clearScreenInTimers(info);
  state.screenInInfo.clear();
  state.suppressedShares.clear();
  state.shares.clear();
  state.watchingShareIds.clear();
  state.focusedShareId = null;
  state.sharing = false;
  state.shareSessionId = null;
  state.shareSourceKind = '';
  lkResetState();
}

function cleanupFailedStart() {
  scheduleLiveKitLobby(1200);
  destroyReverseJoin();
  destroyEntryReusePeer();
  destroyEntryPrewarm('entrada falhou');
  closeAllCallConns();
  state.lkFallbackArmed = false;
  state.enteringGroupCode = '';
  if (state.entryStatusTimer) {
    clearInterval(state.entryStatusTimer);
    state.entryStatusTimer = null;
  }
  state.entryGuestFailQueue = [];
  if (state.entryRace) state.entryRace.cancelled = true;
  state.entryRace = null;
  for (const entry of state.pendingJoinAnnounce.values()) {
    clearTimeout(entry.timer);
    clearTimeout(entry.confirmTimer);
  }
  state.pendingJoinAnnounce.clear();
  destroyEntrySlots();
  state.enteringGroupCode = '';
  state.joinSettled = true;
  clearTimeout(state.joinTimer);
  clearTimeout(state.joinRetryTimer);
  if (state.peer) { try { destroyPeer(state.peer); } catch (e) {} state.peer = null; }
  if (state.discoveryPeer) {
    try { destroyPeer(state.discoveryPeer); } catch (e) {}
    state.discoveryPeer = null;
  }
  if (state.groupClaimTimer) {
    clearTimeout(state.groupClaimTimer);
    state.groupClaimTimer = null;
  }
  state.groupClaiming = false;
  state.groupDiscoveryState = 'none';
  state.discoveryConnId = null;
  state.groupHostId = null;
  state.joinResolve = null;
  state.joinReject = null;
  stopStreamTracks(state.micStream);
  if (state.micRawStream && state.micRawStream !== state.micStream) {
    stopStreamTracks(state.micRawStream);
  }
  state.micStream = null;
  state.micRawStream = null;
  clearMicProcessingState();
  state.micForceRaw = false;
  state.joined = false;
  for (const remoteId of Array.from(state.voiceTimers.keys())) clearVoiceTimers(remoteId);
  state.voiceTimers.clear();
  state.voiceInfo.clear();
  state.voiceRetries.clear();
  state.voiceStatusAnnounced.clear();
  state.remoteAudioLevel.clear();
  state.participants.clear();
  state.soundPresence.clear();
  state.ownJoinSoundPlayed = false;
  state.dataConns.clear();
  state.voiceCalls.clear();
  state.screenOutCalls.clear();
  state.screenInCalls.clear();
  state.screenOutAttempts.clear();
  for (const info of state.screenInInfo.values()) clearScreenInTimers(info);
  state.screenInInfo.clear();
  state.suppressedShares.clear();
  state.shares.clear();
  state.watchingShareIds.clear();
  state.focusedShareId = null;
  state.sharing = false;
  state.shareSessionId = null;
  state.shareSourceKind = '';
  if (state.localShareMutedTimer) {
    clearTimeout(state.localShareMutedTimer);
    state.localShareMutedTimer = null;
  }
  lkResetState();
  setStartBusy(false);
  if (state.hostKeepOnlineCode) scheduleHostModeRetry('entrada falhou');
}

async function createRoom() {
  // Sala Geral única (1.5.0): não existe sala avulsa nova; entrar na
  // call abre a Sala Geral e quem tem o convite entra nela.
  enterGroup(ensureSalaGeral(), 'geral');
}

async function joinRoom() {
  const name = readName();
  if (!name) return;
  const codeInput = $('code-input');
  const rawCode = codeInput ? codeInput.value.trim() : '';
  const code = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const groupInvite = parseGroupInvite(rawCode);
  if ((groupInvite.code && groupInvite.code.length === 10)
      || groupInvite.error === 'checksum') {
    // Código/convite de grupo na janela avulsa usa o fluxo correto de
    // convite, preservando o texto original para o dígito verificador
    // barrar código digitado errado em vez de criar grupo separado.
    $('group-invite-input').value = rawCode;
    addGroup();
    return;
  }
  if (code.length >= 9) {
    // Comprimento de código de grupo, mas inválido/incompleto: nunca
    // tratar como sala avulsa nem abrir call separada em silêncio.
    showStartError('Isso parece um código de convite incompleto ou com algum caractere errado. Cole o convite inteiro da Sala Geral que te mandaram — nenhum grupo novo foi criado.');
    if (codeInput) codeInput.focus();
    return;
  }
  // Sala Geral única: código curto de sala avulsa não existe mais.
  // Só o convite da Sala Geral (10 caracteres) entra; qualquer outra
  // coisa é erro claro, nunca uma call separada silenciosa.
  showStartError('Nesta versão existe uma sala só, a Sala Geral. Cole o convite inteiro da Sala Geral que te mandaram — nenhum grupo novo foi criado.');
  if (codeInput) codeInput.focus();
}

// Entra como convidado numa sala/grupo já aberto (microfone já obtido).
// Com opts.retryable (entrada de grupo), resolve no welcome e rejeita com
// erro tipado (peer-unavailable / join-timeout / signaling) para o
// chamador alternar claim <-> guest; sem retryable, mantém o fluxo da
// sala avulsa (nova tentativa em 15s, desiste em ~30s com mensagem).
async function joinAsGuest(code, opts) {
  if (serverModeBlocksP2p()) {
    const typed = new Error('Modo servidor (LiveKit) configurado: '
      + 'a entrada é pelo servidor.');
    typed.type = 'server-mode';
    throw typed;
  }
  const options = opts || {};
  const retryable = !!options.retryable;
  state.isHost = false;
  state.roomCode = options.groupCode || code;
  state.callCode = code;
  // Entrada principal ou alternativa do grupo (quem está dentro segura
  // as alternativas e responde igual a quem abriu a call).
  state.hostId = options.targetId || hostPeerId(code);
  state.myId = 'calltela-u-' + randomSuffix(12);
  const peer = await createPeer(state.myId);
  state.peer = peer;
  showStartStatus('Conectando…');
  try {
    await waitPeerOpen(peer, 10000);
  } catch (err) {
    try { destroyPeer(peer); } catch (e) {}
    if (state.peer === peer) state.peer = null;
    const typed = new Error('Não foi possível conectar ao servidor de sinalização. Verifique sua internet e tente de novo.');
    typed.type = 'signaling';
    if (retryable) throw typed;
    cleanupFailedStart();
    showStartError(typed.message);
    return false;
  }
  setupPeerEvents(peer);
  state.joinSettled = false;
  state.joinAttempt = 0;
  const joinedPromise = new Promise((resolve, reject) => {
    state.joinResolve = resolve;
    state.joinReject = reject;
  });
  // Evita unhandled rejection no fluxo de sala avulsa (erro tratado na UI).
  joinedPromise.catch(() => {});
  const failJoin = (err) => {
    if (state.joined || state.joinSettled) return;
    if (retryable) {
      state.joinSettled = true;
      if (state.joinReject) {
        const reject = state.joinReject;
        state.joinResolve = null;
        state.joinReject = null;
        reject(err);
      }
      return;
    }
    cleanupFailedStart();
    showStartError(err && err.message ? err.message : String(err));
  };
  peer.on('error', (err) => {
    if (!state.joined && !state.joinSettled && err && err.type === 'peer-unavailable') {
      const typed = new Error(state.entryMode === 'group'
        ? 'A entrada da sala não respondeu (pode estar reabrindo).'
        : 'Sala não encontrada ou quem criou a sala está offline. Confira o código ' + code + ' e peça para a pessoa criar a sala e ficar na call enquanto você entra.');
      typed.type = 'peer-unavailable';
      failJoin(typed);
    }
  });
  const attemptJoin = () => {
    if (state.joined || state.joinSettled) return;
    state.joinAttempt += 1;
    const where = state.entryMode === 'group'
      ? 'na Sala Geral' : 'na sala ' + code;
    showStartStatus(state.joinAttempt === 1
      ? 'Entrando ' + where + '… conectando com quem já está na call (pode levar alguns segundos em outra rede).'
      : 'Ainda tentando entrar ' + where + '… testando um caminho alternativo de conexão (relay).');
    const old = state.dataConns.get(state.hostId);
    if (old) {
      state.dataConns.delete(state.hostId);
      try { old.close(); } catch (e) {}
    }
    connectDataTo(state.hostId);
  };
  attemptJoin();
  if (retryable) {
    // Hello sem welcome (descoberta presa / id velho no broker): esta
    // tentativa expira e o chamador alterna para reivindicar o grupo.
    state.joinTimer = setTimeout(() => {
      const typed = new Error('A entrada da sala aceitou a conexão, mas não respondeu ao hello.');
      typed.type = 'join-timeout';
      failJoin(typed);
    }, options.timeoutMs || state.groupJoinAttemptTimeoutMs);
  } else {
    state.joinRetryTimer = setTimeout(attemptJoin, 15000);
    state.joinTimer = setTimeout(() => {
      if (!state.joined && !state.joinSettled) {
        const typed = new Error((state.entryMode === 'group'
          ? 'A call da Sala Geral foi encontrada, mas a conexão entre as redes de vocês foi bloqueada e não fechou. '
          : 'A sala ' + code + ' foi encontrada, mas a conexão entre as redes de vocês foi bloqueada e não fechou. ')
          + 'Confira se os dois estão com a versão mais nova do Call do Rato, permita o Call do Rato no firewall/antivírus dos dois PCs e tente de novo com quem já está na call dentro dela.');
        typed.type = 'join-timeout';
        failJoin(typed);
      }
    }, 30000);
  }
  return joinedPromise;
}

/* ---------------- grupos fixos locais (sem conta/backend) ----------------
   O grupo é um código permanente salvo neste PC (localStorage). Quem tem
   o convite adiciona uma vez e depois entra com um clique: o primeiro a
   entrar abre a call (reivindica o id do grupo); os próximos entram como
   convidados. Se quem abriu sair, quem ficou reabre a entrada com um
   Peer de descoberta separado, que não aparece como participante. */

const GROUPS_KEY = 'calltela-groups-v1';

function loadGroups() {
  try {
    const parsed = JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((g) => g && g.name && g.code)
      .map((g) => ({
        name: (g.owner === false && String(g.name) === 'Meu grupo'
          ? 'Grupo do convite' : String(g.name)).slice(0, 40),
        code: String(g.code).toUpperCase().replace(/[^A-Z0-9]/g, ''),
        accent: validAccent(g.accent, g.name),
        icon: validImageDataUrl(g.icon, 500000) ? g.icon : '',
        banner: validImageDataUrl(g.banner, 900000) ? g.banner : '',
        iconSync: validImageDataUrl(g.iconSync, 200000) ? g.iconSync : '',
        bannerSync: validImageDataUrl(g.bannerSync, 400000) ? g.bannerSync : '',
        // true = criei o grupo (autoridade da identidade); false =
        // entrei pelo convite; null = grupo de antes da 1.0.8.
        owner: g.owner === true ? true : (g.owner === false ? false : null),
        identityUpdatedAt: Math.max(0, Number(g.identityUpdatedAt) || 0),
        identitySyncedHash: String(g.identitySyncedHash || '').slice(0, 24),
        pendingInvite: g.pendingInvite === true,
        pendingError: String(g.pendingError || '').slice(0, 40),
        pendingAt: Math.max(0, Number(g.pendingAt) || 0),
        keepOnline: g.keepOnline === true,
        lastUsedAt: Math.max(0, Number(g.lastUsedAt) || 0),
        voiceChannels: sanitizeVoiceChannels(g.voiceChannels),
        channelsUpdatedAt: Math.max(0, Number(g.channelsUpdatedAt) || 0)
      }));
  } catch (e) { return []; }
}
function saveGroups(groups) {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(groups));
    return true;
  } catch (e) { return false; }
}

/* ---------------- Sala Geral única (1.5.0) ----------------
   Versão de teste sem parâmetro de grupo: uma sala só, a Sala Geral,
   com identidade/convite único persistido. Por baixo ela usa a mesma
   máquina de entrada resiliente da 1.4.3 (principal/alternativas/
   reversa), com o código da sala como chave — por isso o convite de
   quem já tinha grupo continua funcionando e quem está na 1.4.3 no
   mesmo código/canal Geral cai na mesma call.
   Migração: se já existiam grupos salvos, a Sala Geral adota o grupo
   selecionado (ou o com manter-online, ou o usado/editado mais
   recentemente) e o convite dele vira o convite da sala. Os outros
   grupos ficam intactos no armazenamento para rollback — nada é
   apagado. Entrar com um convite de outro código substitui a sala
   por esse código (a sala anterior continua salva, só deixa de ser
   a sala atual). */
const SALA_GERAL_KEY = 'calltela-sala-geral-v1';
const SALA_GERAL_NAME = 'Sala Geral';

function salaGeralSavedCode() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SALA_GERAL_KEY) || '{}');
    return String((parsed && parsed.code) || '').toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
  } catch (e) { return ''; }
}
function setSalaGeralCode(code, meta) {
  const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return '';
  try {
    const prev = JSON.parse(localStorage.getItem(SALA_GERAL_KEY) || '{}');
    localStorage.setItem(SALA_GERAL_KEY, JSON.stringify(Object.assign(
      {}, prev && typeof prev === 'object' ? prev : {},
      { code: clean, updatedAt: Date.now() }, meta || {})));
  } catch (e) {}
  state.selectedGroupCode = clean;
  try { localStorage.setItem(SELECTED_GROUP_KEY, clean); } catch (e) {}
  return clean;
}
function pickMigrationGroup(groups) {
  if (!groups.length) return null;
  let selectedCode = state.selectedGroupCode || '';
  if (!selectedCode) {
    try { selectedCode = localStorage.getItem(SELECTED_GROUP_KEY) || ''; }
    catch (e) {}
  }
  return groups.find((g) => g.code === selectedCode)
    || groups.find((g) => g.keepOnline === true)
    || groups.slice().sort((a, b) =>
      Math.max(b.lastUsedAt || 0, b.identityUpdatedAt || 0,
        b.pendingAt || 0)
      - Math.max(a.lastUsedAt || 0, a.identityUpdatedAt || 0,
        a.pendingAt || 0))[0]
    || groups[0];
}
function ensureSalaGeral() {
  const groups = loadGroups();
  const savedCode = salaGeralSavedCode();
  let sala = savedCode
    ? groups.find((g) => g.code === savedCode) : null;
  if (!sala && savedCode && isGroupCodeChars(savedCode)) {
    // Ponteiro da sala existe mas o registro sumiu: recria o registro
    // com o mesmo código para o convite continuar valendo.
    sala = {
      name: SALA_GERAL_NAME, code: savedCode,
      accent: derivedAccent(SALA_GERAL_NAME), icon: '', banner: '',
      iconSync: '', bannerSync: '', owner: false,
      identityUpdatedAt: 0, identitySyncedHash: '',
      pendingInvite: true, pendingError: '', pendingAt: Date.now()
    };
    groups.push(sala);
    saveGroups(groups);
  }
  if (!sala) {
    sala = pickMigrationGroup(groups);
    if (sala) {
      setSalaGeralCode(sala.code, { migratedFromGroupCode: sala.code });
    } else {
      let code = newGroupCode();
      while (groups.some((g) => g.code === code)) code = newGroupCode();
      sala = {
        name: SALA_GERAL_NAME, code,
        accent: derivedAccent(SALA_GERAL_NAME), icon: '', banner: '',
        iconSync: '', bannerSync: '', owner: true,
        identityUpdatedAt: Date.now(), identitySyncedHash: ''
      };
      sala.identitySyncedHash = groupIdentityPayload(sala).hash;
      groups.push(sala);
      saveGroups(groups);
      setSalaGeralCode(code, { createdAt: Date.now(), fresh: true });
    }
  }
  state.selectedGroupCode = sala.code;
  return loadGroups().find((g) => g.code === sala.code) || sala;
}
function salaGeral() { return ensureSalaGeral(); }
// Entrar com convite de outro código: esse código vira a Sala Geral
// deste PC (substitui a sala atual, sem apagar a anterior do
// armazenamento) e a entrada segue para a call dele.
function replaceSalaGeral(group) {
  if (!group || !group.code) return group;
  const previousCode = salaGeralSavedCode();
  if (previousCode && previousCode !== group.code) {
    if (state.enteringGroupCode
        && state.enteringGroupCode !== group.code) {
      cancelGroupEntry(state.enteringGroupCode, 'convite de outra sala');
    }
    if (state.entryPrewarm
        && state.entryPrewarm.groupCode !== group.code) {
      destroyEntryPrewarm('convite de outra sala');
    }
    if (state.hostKeepOnlineCode
        && state.hostKeepOnlineCode !== group.code) {
      deactivateHostMode('sala substituída por convite', false);
      const groups = loadGroups();
      for (const g of groups) {
        if (g.code === previousCode) g.keepOnline = false;
      }
      saveGroups(groups);
    }
  }
  setSalaGeralCode(group.code, { replacedAt: Date.now(), fresh: false });
  scheduleAccountSync('sala');
  return loadGroups().find((g) => g.code === group.code) || group;
}

function markPendingInvite(group, err) {
  if (!group || group.owner !== false) return;
  const groups = loadGroups();
  const saved = groups.find((g) => g.code === group.code);
  if (!saved) return;
  saved.pendingInvite = true;
  saved.pendingError = (err && err.type) || 'erro';
  saved.pendingAt = Date.now();
  if (saved.name === 'Meu grupo') saved.name = 'Grupo do convite';
  saveGroups(groups);
}
function clearPendingInvite(code) {
  if (!code) return;
  const groups = loadGroups();
  const saved = groups.find((g) => g.code === code);
  if (!saved || !saved.pendingInvite) return;
  saved.pendingInvite = false;
  saved.pendingError = '';
  saved.pendingAt = 0;
  saveGroups(groups);
}
function pendingInviteReason(group) {
  const type = (group && group.pendingError) || '';
  if (type === 'join-timeout' || type === 'reverse-timeout'
      || type === 'join-slots-busy') {
    return 'a conexão entre as redes foi bloqueada nas duas direções '
      + '(entrada normal e reversa)';
  }
  if (type === 'signaling') return 'falha no servidor de sinalização/internet';
  if (type === 'peer-unavailable') {
    return 'a entrada da sala não respondeu (call vazia ou reabrindo)';
  }
  return 'a entrada não confirmou';
}
function isGroupCodeChars(code) {
  return /^[A-Z0-9]{10}$/.test(code)
    && Array.from(code).every((ch) => CODE_ALPHABET.includes(ch));
}
// Dígito verificador dos convites novos: último caractere do código.
// Convites antigos (sem o marcador CT-) continuam aceitos sem verificação.
function groupCodeChecksum(firstNine) {
  let sum = 0;
  for (let i = 0; i < firstNine.length; i++) {
    sum += (CODE_ALPHABET.indexOf(firstNine[i]) + 1) * (i + 3);
  }
  return CODE_ALPHABET[sum % CODE_ALPHABET.length];
}
function newGroupCode() {
  const base = randomCode(9);
  return base + groupCodeChecksum(base);
}
function hasValidGroupChecksum(code) {
  return isGroupCodeChars(code)
    && groupCodeChecksum(code.slice(0, 9)) === code[9];
}
function formatGroupCode(code) {
  const clean = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 10) return clean;
  const grouped = clean.slice(0, 5) + '-' + clean.slice(5);
  // Marcador CT- = código novo, com dígito verificador conferido ao colar.
  return hasValidGroupChecksum(clean) ? 'CT-' + grouped : grouped;
}
function groupInviteText(group) {
  return 'Convite para a Sala Geral no Call do Rato: '
    + formatGroupCode(group.code)
    + '. Para entrar: abra o Call do Rato, clique em "Entrar com convite", '
    + 'cole este convite inteiro e clique em "Entrar na call" — você '
    + 'cai direto na call da Sala Geral. Se a call ainda não estiver '
    + 'aberta, você abre ela e quem te convidou entra em seguida na '
    + 'mesma call. É uma sala só: não crie grupo nenhum.';
}
async function copyTextToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMsg);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast(successMsg);
    } catch (e2) {
      toast(text);
    }
    ta.remove();
  }
}

function selectedGroup() {
  const groups = loadGroups();
  if (state.joined && state.entryMode === 'group') {
    return groups.find((g) => g.code === state.roomCode)
      || { name: SALA_GERAL_NAME, code: state.roomCode, accent: derivedAccent(SALA_GERAL_NAME), icon: '', banner: '', owner: null, identityUpdatedAt: 0, identitySyncedHash: '' };
  }
  // Sala Geral única: fora da call, a sala atual é sempre a Sala Geral.
  return ensureSalaGeral();
}
function selectGroup(group) {
  // Sem lista de grupos: selecionar é sempre a Sala Geral atual.
  const sala = group && group.code && group.code === salaGeralSavedCode()
    ? group : ensureSalaGeral();
  if (state.joined && sala.code !== state.roomCode) {
    toast('Você já está numa call. Saia dela para trocar de sala.');
    return;
  }
  state.selectedGroupCode = sala.code;
  try { localStorage.setItem(SELECTED_GROUP_KEY, sala.code); } catch (e) {}
  renderGroups();
  renderParticipants();
  if (!state.joined) {
    schedulePresenceProbe(sala, 150);
    scheduleLiveKitLobby(300);
  }
}
function renderGroupChrome() {
  const group = selectedGroup();
  const inGroupCall = state.joined && state.entryMode === 'group';
  const gearBtn = $('group-edit-gear-btn');
  if (gearBtn) gearBtn.hidden = !group;
  const title = $('room-title');
  const label = $('room-code-label');
  const strip = $('group-banner-strip');
  const copyBtn = $('copy-code-btn');
  const mainTitle = $('main-channel-title');
  if (group) {
    if (title) title.textContent = SALA_GERAL_NAME;
    if (label) label.textContent = inGroupCall
        ? (state.hostOnlineActive
          ? 'Você está na call · mantendo a sala online'
          : 'Você está na call')
        : (group.keepOnline
          ? 'Sala única · manter online ligado neste PC'
          : (group.pendingInvite ? 'Sala única · entrada pendente' : 'Sala única'));
    if (strip) {
      strip.className = group.banner ? 'has-banner' : '';
      strip.style.backgroundImage = group.banner ? 'url("' + group.banner + '")' : '';
      strip.style.backgroundColor = group.banner ? '' : validAccent(group.accent, group.name);
      if (!group.banner) strip.className = '';
    }
    if (copyBtn) { copyBtn.innerHTML = iconSvg('link'); copyBtn.hidden = false; }
    if (mainTitle) mainTitle.textContent = SALA_GERAL_NAME;
  } else {
    if (title) title.textContent = SALA_GERAL_NAME;
    if (label) label.textContent = 'Sala única';
    if (strip) { strip.className = ''; strip.style.backgroundImage = ''; }
    if (copyBtn) copyBtn.hidden = true;
    if (mainTitle) mainTitle.textContent = SALA_GERAL_NAME;
  }
  const welcome = $('welcome-empty');
  const overview = $('group-overview');
  if (welcome && overview) {
    const showOverview = !!group && !state.joined;
    overview.hidden = !showOverview;
    welcome.hidden = true; // sala única: abre direto na Sala Geral
    if (showOverview) {
      const enterBtn = $('group-overview-enter-btn');
      if (enterBtn) {
        enterBtn.textContent = group.pendingInvite
          ? 'Tentar entrar de novo' : 'Entrar na call';
      }
      const overviewNote = $('group-overview-note');
      if (overviewNote) {
        const probe = presenceAggregateForGroup(group);
        overviewNote.textContent = group.pendingInvite
          ? 'Entrada pendente na Sala Geral: ' + pendingInviteReason(group)
            + '. O convite continua salvo aqui — clique em "Tentar '
            + 'entrar de novo" com quem já está na call dentro dela e '
            + 'todos com o Call do Rato atualizado no aparelho de cada um.'
          : probe.status === 'ok' && probe.count
            ? (probe.count === 1
              ? '1 pessoa já está na call: '
              : probe.count + ' pessoas já estão na call: ')
              + probe.people.map((person) => person.displayName
                + (person.hostOnline ? ' (online segurando a sala)' : '')
                + (person.voiceChannelName
                  ? ' (' + person.voiceChannelName + ')' : '')).join(', ')
              + ' (' + presenceFreshnessLabel(probe.lastSuccessAt) + ').'
            : probe.status === 'empty'
              ? 'Ninguém na call agora. Quem tem o convite pode entrar quando quiser.'
              : probe.status === 'error'
                ? 'Não deu para verificar quem está na call agora. Quem tem o convite pode entrar mesmo assim.'
                : 'Verificando quem está na call…';
      }
    }
  }
  renderMemberList();
}

function renderGroups() {
  // Sala Geral única: sem trilho/lista de grupos. O nome da função
  // fica porque o resto do app chama renderGroups() ao mudar estado.
  const rail = $('group-rail');
  if (rail) rail.hidden = true;
  const list = $('groups-rail-list');
  if (list) list.textContent = '';
  renderGroupChrome();
}

function openGroupModal(tab) {
  // Sala única: o modal só tem Entrar com convite e Sala Geral
  // (foto/banner/manter online). Criar grupo não existe mais.
  showGroupTab(tab === 'edit' ? 'edit' : 'add');
  openModal('group-modal');
}
function showGroupTab(tab) {
  for (const name of ['create', 'add', 'edit']) {
    const pane = $('group-pane-' + name);
    const btn = $('group-tab-' + name);
    if (pane) pane.hidden = name !== tab;
    if (btn) btn.classList.toggle('active', name === tab);
  }
  const titles = { create: 'Entrar com convite', add: 'Entrar com convite', edit: 'Sala Geral' };
  if ($('group-modal-title')) $('group-modal-title').textContent = titles[tab] || 'Grupo';
  if (tab === 'edit') {
    const group = selectedGroup();
    state.groupDraft = group ? Object.assign({}, group) : null;
    if (group) {
      $('group-edit-name-input').value = group.name;
      setColorPickerValue('group-accent-input', group.accent, { silent: true });
      const keepOnlineInput = $('group-keep-online-input');
      if (keepOnlineInput) keepOnlineInput.checked = group.keepOnline === true;
      const note = $('group-identity-note');
      if (note) {
        note.textContent = group.owner === false
          ? 'Você entrou nesta sala pelo convite: a foto e o banner '
            + 'oficiais são definidos por quem criou a sala e '
            + 'sincronizam na call. Editar aqui muda só neste computador '
            + 'e a identidade oficial volta na próxima sincronização.'
          : 'A foto, o banner e a cor que você definir aqui '
            + 'sincronizam para todo mundo na call — quem entrar pelo '
            + 'convite vê a Sala Geral igual a você.';
      }
    }
  }
}
function saveGroupEdit() {
  const group = selectedGroup();
  if (!group || !state.groupDraft) return;
  // Sala única: o nome exibido é sempre Sala Geral; o nome salvo
  // (identidade migrada) não muda para o convite/rollback valerem.
  const name = group.name || SALA_GERAL_NAME;
  const groups = loadGroups();
  const target = groups.find((g) => g.code === group.code);
  if (!target) return;
  // Editar identidade NUNCA muda código/entrada do grupo: código é a
  // chave da call. Snapshot para rollback se salvar falhar.
  const snapshot = JSON.stringify(groups);
  const preservedCode = target.code;
  const preservedChannels = target.voiceChannels;
  const preservedChannelsAt = target.channelsUpdatedAt;
  target.name = name;
  target.accent = validAccent($('group-accent-input').value, name);
  target.icon = validImageDataUrl(state.groupDraft.icon, 500000)
    ? state.groupDraft.icon : '';
  target.banner = validImageDataUrl(state.groupDraft.banner, 900000)
    ? state.groupDraft.banner : '';
  target.iconSync = validImageDataUrl(state.groupDraft.iconSync, 200000)
    ? state.groupDraft.iconSync : target.icon;
  target.bannerSync = validImageDataUrl(state.groupDraft.bannerSync, 400000)
    ? state.groupDraft.bannerSync : target.banner;
  target.code = preservedCode;
  const keepOnlineInput = $('group-keep-online-input');
  target.keepOnline = !!(keepOnlineInput && keepOnlineInput.checked);
  target.voiceChannels = preservedChannels;
  target.channelsUpdatedAt = preservedChannelsAt;
  const isAuthority = target.owner !== false;
  if (isAuthority) {
    // Quem criou define a identidade: marca dono, carimba a edição e
    // sincroniza para quem está na call agora.
    target.owner = true;
    target.identityUpdatedAt = Date.now();
    target.identitySyncedHash = groupIdentityPayload(target).hash;
  }
  // Quem entrou pelo convite edita só local: updatedAt/hash sincronizado
  // ficam os da identidade oficial, que vence na próxima sincronização.
  if (!saveGroups(groups)) {
    // Rollback: grupo salvo volta exatamente como estava; entrada não
    // pode quebrar por uma edição que não coube no armazenamento.
    try { localStorage.setItem(GROUPS_KEY, snapshot); } catch (e) {}
    addLogMessage('Edição da Sala Geral não foi salva (foto/banner grande demais) e foi desfeita. '
      + 'A sala continua como estava e a entrada não muda.', true);
    showStartError('Não consegui salvar a edição da sala (foto/banner '
      + 'grande demais neste PC). Nada foi alterado — tente uma imagem '
      + 'menor.');
    toast('A foto/banner da sala ficou grande demais para salvar neste PC.');
    renderGroups();
    return;
  }
  addLogMessage('Sala Geral editada'
    + (isAuthority ? ' (identidade oficial).' : ' (só neste PC).'), false);
  if (state.joined && state.roomCode === group.code) {
    state.groupName = name;
    if (isAuthority) broadcastGroupIdentity();
  }
  closeModal('group-modal');
  renderGroups();
  if (target.keepOnline) {
    activateHostMode(target);
  } else if (state.hostKeepOnlineCode === group.code) {
    deactivateHostMode('desligado em Sala Geral', false);
  }
  toast(isAuthority
    ? 'Sala Geral atualizada! Foto/banner sincronizam para quem está na call.'
    : 'Sala Geral atualizada só neste PC. A identidade oficial, de quem criou, volta na próxima sincronização na call.');
}
let pendingDeleteGroupCode = '';

function removeSelectedGroup() {
  // Sala Geral única: não há excluir grupo/sala nesta versão. Os
  // dados antigos continuam salvos para rollback.
  toast('A Sala Geral é a sala única do programa e não pode ser excluída. Para entrar em outra sala, use Entrar com convite.');
}

async function confirmDeleteGroup() {
  removeSelectedGroup();
}

function createGroup() {
  // Sala Geral única: não se cria grupo novo. Quem tem convite usa
  // Entrar com convite; quem não tem, copia o convite da Sala Geral.
  toast('Nesta versão existe uma sala só, a Sala Geral. Copie o convite dela ou entre com um convite recebido.');
  openGroupModal('add');
}

function parseGroupInvite(text) {
  const raw = String(text || '').toUpperCase();
  let name = '';
  const nameMatch = String(text || '').match(/(?:grupo|sala)\s+"([^"]+)"/i);
  if (nameMatch) name = nameMatch[1].trim().slice(0, 40);
  const clean = (candidate) => candidate.replace(/[^A-Z0-9]/g, '');
  // 1) Convite novo com marcador CT-: exige dígito verificador válido.
  //    Código digitado errado vira erro claro, nunca um grupo diferente.
  const marked = raw.match(
    /CT\s*-?\s*([A-Z0-9]{5})\s*[-\s]\s*([A-Z0-9]{5})(?![A-Z0-9])/);
  if (marked) {
    const code = clean(marked[1] + marked[2]);
    if (!hasValidGroupChecksum(code)) return { code: '', name, error: 'checksum' };
    return { code, name };
  }
  // 2) Código com hífen (formato do convite). Só aceita caracteres do
  //    alfabeto dos códigos — palavras do texto do convite como
  //    "GRUPO TROPA" contêm letras fora do alfabeto e são ignoradas.
  //    Havendo mais de um candidato, o código é o último (vem depois
  //    dos dois-pontos no convite).
  const hyphenated = Array.from(raw.matchAll(
    /(?<![A-Z0-9])[A-Z0-9]{5}\s*-\s*[A-Z0-9]{5}(?![A-Z0-9])/g))
    .map((m) => clean(m[0])).filter(isGroupCodeChars);
  if (hyphenated.length) return { code: hyphenated[hyphenated.length - 1], name };
  // 3) Código puro de 10 caracteres, sem hífen.
  const plain = Array.from(raw.matchAll(
    /(?<![A-Z0-9])[A-Z0-9]{10}(?![A-Z0-9])/g))
    .map((m) => m[0]).filter(isGroupCodeChars);
  if (plain.length) return { code: plain[plain.length - 1], name };
  // 4) Código agrupado com espaço, só quando é praticamente só isso
  //    que foi colado (senão palavras do convite viram falso código).
  const trimmed = raw.trim();
  const spaced = trimmed.match(/^([A-Z0-9]{5})\s+([A-Z0-9]{5})$/);
  if (spaced) {
    const code = clean(spaced[1] + spaced[2]);
    if (isGroupCodeChars(code)) return { code, name };
  }
  return { code: '', name };
}

function addGroup() {
  const inviteInput = $('group-invite-input');
  const nameInput = $('group-add-name-input');
  const parsed = parseGroupInvite(inviteInput.value);
  if (!parsed.code || parsed.code.length !== 10) {
    showStartError(parsed.error === 'checksum'
      ? 'Esse código do convite está com algum caractere errado (o dígito verificador não bateu). Confira o convite e cole de novo — nenhum grupo novo foi criado.'
      : 'Não achei o código da sala nesse convite. Cole o convite inteiro da Sala Geral que te mandaram, ou só o código.');
    inviteInput.focus();
    return;
  }
  showStartError('');
  const previousCode = salaGeralSavedCode();
  const groups = loadGroups();
  let group = groups.find((g) => g.code === parsed.code);
  const alreadyHad = !!group;
  if (!group) {
    // Placeholder de convidado: sem foto/banner ainda. Na call, a
    // identidade oficial (foto/banner de quem criou a sala)
    // sincroniza, substitui este placeholder e fica salva.
    group = {
      name: SALA_GERAL_NAME, code: parsed.code,
      accent: derivedAccent(SALA_GERAL_NAME),
      icon: '', banner: '', iconSync: '', bannerSync: '',
      owner: false, identityUpdatedAt: 0, identitySyncedHash: '',
      pendingInvite: true, pendingError: '', pendingAt: Date.now()
    };
    groups.push(group);
    saveGroups(groups);
  }
  // Convite de outro código substitui a Sala Geral deste PC por essa
  // sala (a anterior continua salva para rollback, só não é mais a
  // sala atual). Mesmo código: nada muda, só entra.
  group = replaceSalaGeral(group);
  inviteInput.value = '';
  if (nameInput) nameInput.value = '';
  closeModal('group-modal');
  renderGroups();
  renderParticipants();
  if (state.joined && state.roomCode === parsed.code) {
    toast('Você já está na call da Sala Geral!');
    return;
  }
  if (state.joined) {
    // Estava em outra call: sai dela e entra na sala do convite.
    toast('Convite recebido! Saindo da call atual para entrar na Sala Geral do convite…');
    leaveCall();
    setTimeout(() => {
      const fresh = loadGroups().find((g) => g.code === parsed.code);
      if (fresh && !state.joined) enterGroup(fresh, 'geral');
    }, 900);
    return;
  }
  toast(previousCode && previousCode !== parsed.code
    ? 'Convite recebido! Esta virou a sua Sala Geral. Entrando na call…'
    : alreadyHad
      ? 'Entrando na call da Sala Geral…'
      : 'Convite da Sala Geral recebido! Entrando na call…');
  enterGroup(group, 'geral');
}

/* ---------------- configurações ---------------- */

function renderProfilePreview() {
  const box = $('profile-preview');
  if (!box) return;
  const draft = state.profileDraft || loadProfile();
  box.textContent = '';
  box.appendChild(profileCardEl({
    displayName: draft.displayName || 'Seu nome',
    handle: draft.handle, status: draft.status,
    accent: draft.accent, avatar: draft.avatar, banner: draft.banner
  }, false));
}
function openSettings(section) {
  const profile = loadProfile();
  state.profileDraft = Object.assign({}, profile);
  $('name-input').value = profile.displayName || '';
  $('profile-handle-input').value = profile.handle || '';
  $('profile-status-input').value = profile.status || '';
  if ($('profile-presence-select')) $('profile-presence-select').value = sanitizePresenceStatus(profile.presenceStatus);
  setColorPickerValue('profile-accent-input', profile.accent, { silent: true });
  setColorPickerValue('appearance-accent-input', profile.accent, { silent: true });
  const settings = loadSettings();
  $('mic-volume-input').value = String(Math.round(settings.micVolume * 100));
  if ($('mic-volume-value')) $('mic-volume-value').textContent = Math.round(settings.micVolume * 100) + '%';
  $('speaker-volume-input').value = String(Math.round(settings.speakerVolume * 100));
  $('sensitivity-input').value = String(Math.round(settings.sensitivity * 1000));
  $('echo-cancel-input').checked = settings.echoCancellation !== false;
  if ($('noise-mode-select')) $('noise-mode-select').value = settings.noiseMode;
  if ($('noise-intensity-select')) {
    $('noise-intensity-select').value = settings.noiseIntensity;
    $('noise-intensity-select').disabled = settings.noiseMode !== 'forte';
  }
  if ($('auto-gain-input')) {
    $('auto-gain-input').checked = settings.autoGainControl === true;
  }
  $('call-sounds-input').checked = settings.callSounds !== false;
  const notifInput = $('desktop-notifications-input');
  if (notifInput) notifInput.checked = settings.desktopNotifications !== false;
  if ($('input-mode-select')) $('input-mode-select').value = settings.inputMode;
  renderShortcutButtons();
  if ($('soundboard-enabled-input')) {
    $('soundboard-enabled-input').checked = settings.soundboardEnabled !== false;
  }
  if ($('soundboard-volume-input')) {
    $('soundboard-volume-input').value =
      String(Math.round(settings.soundboardVolume * 100));
  }
  if ($('notify-join-input')) $('notify-join-input').checked = settings.notifyJoin !== false;
  if ($('notify-mention-input')) $('notify-mention-input').checked = settings.notifyMention !== false;
  const autoOpenInput = $('auto-open-share-input');
  if (autoOpenInput) autoOpenInput.checked = settings.autoOpenShare === true;
  const screenQualityInput = $('screen-quality-select');
  if (screenQualityInput) screenQualityInput.value = screenQualityMode();
  const autoStartInput = $('auto-start-input');
  if (autoStartInput) {
    autoStartInput.checked = settings.autoStart === true;
    if (window.calltela && window.calltela.getAutoStart) {
      window.calltela.getAutoStart().then((value) => {
        if (typeof value === 'boolean') {
          state.autoStartKnown = value;
          autoStartInput.checked = value;
          loadSettings().autoStart = value;
          saveSettings();
        }
      }).catch(() => {});
    }
  }
  $('call-sound-volume-input').value = String(Math.round(settings.callSoundVolume * 100));
  const lkWorkerInput = $('livekit-worker-url-input');
  if (lkWorkerInput) lkWorkerInput.value = settings.livekitWorkerUrl || '';
  const lkUrlInput = $('livekit-url-input');
  if (lkUrlInput) lkUrlInput.value = settings.livekitUrl || '';
  const lkEnabledInput = $('livekit-enabled-input');
  if (lkEnabledInput) lkEnabledInput.checked = settings.livekitEnabled !== false;
  renderLiveKitSettingsStatus();
  $('theme-select').value = settings.theme || 'dark';
  $('compact-members-input').checked = !!settings.compactMembers;
  if ($('about-version')) {
    $('about-version').textContent = 'Call do Rato ' + (state.appVersion || '1.7.42')
      + ' — voz + tela até 4K numa sala geral, sem login: só o convite. Versão do site: sem instalar nada.';
  }
  renderOwnPanel();
  renderProfilePreview();
  hideAllPasswords();
  renderAccountSection();
  showSettingsSection(section || 'perfil');
  refreshMicDevices();
  openModal('settings-modal');
}
function showSettingsSection(section) {
  if (section !== 'voz') stopMicTest();
  hideAllPasswords(); // trocar de aba sempre volta a ocultar
  for (const name of ['perfil', 'voz', 'servidor', 'aparencia', 'sobre']) {
    const pane = $('settings-section-' + name);
    if (pane) pane.hidden = name !== section;
  }
  document.querySelectorAll('.settings-nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsSection === section);
  });
}
function syncProfileDraftFromInputs() {
  if (!state.profileDraft) state.profileDraft = Object.assign({}, loadProfile());
  state.profileDraft.displayName = $('name-input').value.trim().slice(0, 30);
  state.profileDraft.handle = sanitizeHandle($('profile-handle-input').value);
  state.profileDraft.status = $('profile-status-input').value.trim().slice(0, 60);
  state.profileDraft.presenceStatus = sanitizePresenceStatus($('profile-presence-select') ? $('profile-presence-select').value : state.profileDraft.presenceStatus);
  state.profileDraft.accent = validAccent(
    $('profile-accent-input').value, state.profileDraft.displayName);
  renderProfilePreview();
  syncColorPicker('profile-accent-input');
  syncColorPicker('appearance-accent-input');
  state.rosterSentHash = '';
  publishMemberRoster();
  requestMemberRoster();
}
function applyProfileAccent(color) {
  setColorPickerValue('profile-accent-input', color, { silent: true });
  setColorPickerValue('appearance-accent-input', color, { silent: true });
  syncProfileDraftFromInputs();
}
function applyAppearanceAccent(color) {
  setColorPickerValue('appearance-accent-input', color, { silent: true });
  setColorPickerValue('profile-accent-input', color, { silent: true });
  syncProfileDraftFromInputs();
  const profile = loadProfile();
  profile.accent = validAccent(color, profile.displayName);
  saveProfile(profile);
  renderOwnPanel();
  renderParticipants();
  if (state.joined || state.lkLobby) {
    broadcastProfile();
    state.rosterSentHash = '';
    publishMemberRoster();
  }
}
colorPickerHandlers['profile-accent-input'] = applyProfileAccent;
colorPickerHandlers['appearance-accent-input'] = applyAppearanceAccent;
colorPickerHandlers['group-accent-input'] = () => {};
function saveProfileFromSettings() {
  syncProfileDraftFromInputs();
  const draft = state.profileDraft;
  if (!draft.displayName) {
    toast('Coloque seu nome de exibição primeiro.');
    $('name-input').focus();
    return;
  }
  if (!saveProfile(Object.assign({}, draft))) return;
  state.myName = draft.displayName;
  renderOwnPanel();
  renderParticipants();
  if (state.joined || state.lkLobby) {
    broadcastProfile();
    sendState();
    state.rosterSentHash = '';
    publishMemberRoster();
  }
  toast('Perfil salvo!');
}

/* ---------------- entrada reversa (rendezvous) ----------------
   Caso Braus: a call do grupo é encontrada, mas nenhuma conexão de
   dados INICIADA por quem chega fecha entre as redes (hello até
   alcança quem está dentro, o welcome se perde e a conexão cai —
   "entrou e depois saiu" na tela de quem está dentro). O padrão dos
   diagnósticos desde a 1.0.3: conexão iniciada por quem já está
   dentro (Carllos) fecha; iniciada por quem chega (Braus) falha.
   Voz/tela já alternam quem inicia; a entrada do grupo era só
   iniciada por quem chega. Agora:
   - Quem chega e não fecha por nenhuma entrada reivindica um slot
     de espera j1..j4 (id derivado do código) e aguarda, com status
     claro, sem criar call separada.
   - Quem já está na call varre os slots periodicamente e INICIA a
     conexão de dados com quem espera; hello/welcome/roster/
     identidade voltam por essa conexão e a malha segue normal.
   - A sonda de presença também pode esperar num slot: quem está
     dentro inicia e manda a lista (sem entrar na call). */

function destroyReverseJoin() {
  const waiter = state.reverseJoin;
  state.reverseJoin = null;
  if (waiter && waiter.renewTimer) clearInterval(waiter.renewTimer);
  if (waiter && waiter.peer) {
    try { destroyPeer(waiter.peer); } catch (e) {}
  }
}

// Reivindica o primeiro slot de espera livre (j1..j4) para o grupo.
// intent: 'join' (quero entrar) ou 'probe' (só quero a lista de quem
// está na call). Devolve o waiter ou null se todos os slots estão
// ocupados (outras pessoas esperando ao mesmo tempo).
async function claimJoinSlotWaiter(group, intent, mainId, onRoster) {
  if (serverModeBlocksP2p()) {
    const typed = new Error('Modo servidor configurado: sem slot P2P.');
    typed.type = 'server-mode';
    throw typed;
  }
  const nonce = randomSuffix(12);
  // Slots quase em paralelo (1.4.1): cada slot começa 150ms depois do
  // anterior e o primeiro livre vence, sem esperar o registro de cada
  // slot ocupado em sequência nem segurar todos os slots de uma vez
  // (outra pessoa esperando ao mesmo tempo ainda acha vaga).
  let winner = null;
  let signalingError = null;
  const attempts = [];
  for (let slot = 1; slot <= GROUP_JOIN_SLOTS; slot++) {
    const slotId = joinSlotPeerId(group.code, slot);
    const attempt = (async () => {
      await new Promise((resolve) => setTimeout(resolve, (slot - 1) * 150));
      if (winner) return null;
      let peer = null;
      try {
        peer = await createPeer(slotId, 'slot-reverso-j' + slot);
        if (winner) { destroyPeer(peer); return null; }
        const waiter = {
          code: group.code, groupName: group.name, slot, peer, nonce,
          intent, mainId, startedAt: Date.now(),
          acceptedFrom: null, acceptAt: 0, onRoster: onRoster || null,
          offers: 0, renewals: 0, lastRenewAt: Date.now(),
          renewTimer: null, log: []
        };
        peer.on('connection', (conn) => setupJoinSlotConn(conn, waiter));
        peer.on('disconnected', () => {
          entryTimelineLog('slot reverso j' + slot
            + ' desconectou do broker; reconectando registro');
          try { peer.reconnect(); } catch (e) {}
        });
        peer.on('error', (err) => {
          if (err && err.type && err.type !== 'unavailable-id') {
            entryTimelineLog('slot reverso j' + slot + ': erro '
              + err.type);
          }
        });
        await waitPeerOpen(peer, 7000);
        if (winner) {
          try { destroyPeer(peer); } catch (e) {}
          return null;
        }
        winner = waiter;
        return waiter;
      } catch (err) {
        try { if (peer) destroyPeer(peer); } catch (e) {}
        if (err && err.type !== 'unavailable-id'
            && err.type !== 'peer-cap' && err.type !== 'server-mode'
            && !signalingError) {
          signalingError = err;
        }
        return null;
      }
    })();
    attempts.push(attempt);
  }
  // 1.4.3: devolve o primeiro slot livre NA HORA. Antes esperava
  // todas as tentativas terminarem (slot ocupado/lento segurava o
  // anúncio da espera por segundos, e a varredura de quem está
  // dentro passava sem me ver). Tentativas restantes se destroem
  // sozinhas ao ver que já há vencedor.
  let allSettled = false;
  Promise.all(attempts).then(() => { allSettled = true; });
  while (!winner && !allSettled) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  if (winner) {
    entryTimelineLog('espera reversa anunciada no slot j' + winner.slot
      + ' (' + intent + ')');
    // Reanúncio/heartbeat da espera: mantém o registro vivo no
    // broker e renova a janela enquanto quem está dentro procura.
    winner.renewTimer = setInterval(() => {
      if (state.reverseJoin !== winner && intent === 'join') {
        clearInterval(winner.renewTimer);
        return;
      }
      winner.renewals += 1;
      winner.lastRenewAt = Date.now();
      if (winner.peer && winner.peer.disconnected) {
        try { winner.peer.reconnect(); } catch (e) {}
      }
    }, 5000);
    return winner;
  }
  if (signalingError) {
    const typed = new Error('Não foi possível conectar ao servidor de sinalização.');
    typed.type = 'signaling';
    throw typed;
  }
  return null;
}

// Lado de quem espera no slot: quem está na call inicia a conexão
// até aqui e manda a oferta; eu aceito uma oferta por vez (trava com
// prazo: se o welcome não vier, libero para outra pessoa tentar).
function setupJoinSlotConn(conn, waiter) {
  conn.on('data', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'roster' && waiter.intent === 'probe') {
      if (waiter.onRoster) waiter.onRoster(msg);
      setTimeout(() => { try { conn.close(); } catch (e) {} }, 200);
      return;
    }
    if (msg.type !== 'join-slot-offer') return;
    if (msg.fingerprint !== groupCodeFingerprint(waiter.code)) return;
    const now = Date.now();
    waiter.offers = (waiter.offers || 0) + 1;
    waiter.lastOfferAt = now;
    if (waiter.acceptedFrom && waiter.acceptedFrom !== msg.fromId
        && now - waiter.acceptAt < 12000) {
      waiter.log.push('oferta de outra pessoa recusada (já aceita, aguardando welcome)');
      entryTimelineLog('oferta reversa recusada: já aceita de outra pessoa há '
        + Math.round((now - waiter.acceptAt) / 1000) + 's');
      try { conn.send({ type: 'join-slot-busy', appVersion: ownAppVersion() }); } catch (e) {}
      setTimeout(() => { try { conn.close(); } catch (e) {} }, 200);
      return;
    }
    waiter.acceptedFrom = msg.fromId || null;
    waiter.acceptAt = now;
    waiter.log.push('oferta aceita de ' + (msg.name || 'quem está na call'));
    entryTimelineLog('oferta reversa aceita de '
      + (msg.name || 'quem está na call') + ' (versão '
      + (msg.appVersion || 'antiga') + ')');
    checkRemoteVersion(msg.fromId, msg.appVersion, msg.name);
    try {
      conn.send({
        type: 'join-slot-accept',
        intent: waiter.intent,
        joinerId: waiter.mainId,
        name: state.myName,
        appVersion: ownAppVersion(),
        nonce: waiter.nonce,
        fingerprint: groupCodeFingerprint(waiter.code)
      });
    } catch (e) {}
    if (waiter.intent === 'join') {
      showStartStatus('Quem já está na call da Sala Geral'
        + ' está conectando com você…');
    }
  });
  conn.on('error', () => {});
}

// Quem chega espera a entrada reversa: peer principal vivo (id que
// quem está dentro vai chamar) + slot de espera reivindicado.
// Resolve quando o welcome chega (finishJoin); rejeita com erro
// tipado no timeout, sem criar call separada.
async function waitReverseGroupJoin(group, timeoutMs, logEntry, channel) {
  const callCode = effectiveCallCode(group.code,
    channel ? channel.id : state.voiceChannelId);
  state.isHost = false;
  state.roomCode = group.code;
  state.callCode = callCode;
  state.hostId = hostPeerId(callCode);
  state.myId = 'calltela-u-' + randomSuffix(12);
  const peer = await createPeer(state.myId);
  state.peer = peer;
  try {
    await waitPeerOpen(peer, 10000);
  } catch (err) {
    try { destroyPeer(peer); } catch (e) {}
    if (state.peer === peer) state.peer = null;
    const typed = new Error('Não foi possível conectar ao servidor de sinalização. Verifique sua internet e tente de novo.');
    typed.type = 'signaling';
    throw typed;
  }
  setupPeerEvents(peer);
  let waiter = null;
  try {
    waiter = await claimJoinSlotWaiter(
      { code: callCode, name: group.name }, 'join', state.myId, null);
  } catch (err) {
    if (logEntry) logEntry('entrada reversa: ' + ((err && err.type) || 'erro'));
    destroyPeer(peer);
    if (state.peer === peer) state.peer = null;
    throw err;
  }
  if (!waiter) {
    destroyPeer(peer);
    if (state.peer === peer) state.peer = null;
    const typed = new Error('Todas as vagas de espera de entrada da sala estão ocupadas agora.');
    typed.type = 'join-slots-busy';
    if (logEntry) logEntry('entrada reversa: slots ocupados');
    throw typed;
  }
  state.reverseJoin = waiter;
  if (logEntry) {
    logEntry('entrada reversa: aguardando no slot j' + waiter.slot
      + ' (quem está na call inicia a conexão)');
  }
  showStartStatus('Aguardando quem está na call da Sala Geral'
    + (channel && channel.id !== 'geral' ? ' (canal ' + channel.name + ')' : '')
    + ' conectar com você… a conexão iniciada por você não fechou '
    + 'entre as redes, então agora quem já está dentro inicia. '
    + 'Não feche o programa.');
  state.joinSettled = false;
  const joinedPromise = new Promise((resolve, reject) => {
    state.joinResolve = resolve;
    state.joinReject = reject;
  });
  joinedPromise.catch(() => {});
  state.joinTimer = setTimeout(() => {
    if (state.joined || state.joinSettled) return;
    state.joinSettled = true;
    const typed = new Error('Ninguém da call conseguiu iniciar a conexão de volta a tempo.');
    typed.type = 'reverse-timeout';
    if (logEntry) logEntry('entrada reversa: timeout aguardando');
    if (state.joinReject) {
      const reject = state.joinReject;
      state.joinResolve = null;
      state.joinReject = null;
      reject(typed);
    }
  }, Math.max(5000, timeoutMs || 32000));
  return joinedPromise;
}

// Lado de quem já está na call: varre os slots de espera em paralelo
// e inicia a conexão com quem espera (1.4.1). Logo depois de entrar
// ou ao receber dica de que alguém quer entrar (sonda/hello), a
// varredura é imediata e frequente; só espaça (backoff) depois de
// várias varreduras seguidas sem ninguém esperando.
function joinSlotScanIntervalMs() {
  // 1.4.3: varredura contínua enquanto estou na call. Slot vazio
  // responde peer-unavailable na hora, então varrer seguido é
  // barato; o backoff antigo (até 15s) fazia quem espera no slot
  // estourar a janela reversa sem ser visto.
  const idle = state.joinSlotIdleScans;
  if (idle < 6) return 2500;
  if (idle < 20) return 4000;
  return 6000;
}
function scheduleJoinSlotScan(delayMs) {
  if (serverModeBlocksP2p()) return;
  if (state.joinSlotScanTimer) clearTimeout(state.joinSlotScanTimer);
  state.joinSlotScanTimer = null;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  const delay = Math.max(0, delayMs === undefined
    ? joinSlotScanIntervalMs() : delayMs);
  state.joinSlotNextScanAt = Date.now() + delay;
  state.joinSlotScanTimer = setTimeout(() => {
    state.joinSlotScanTimer = null;
    maybeScanJoinSlots();
  }, delay);
}
function triggerJoinSlotScan(reason) {
  if (state.transportMode === 'livekit' || serverModeBlocksP2p()) return;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (!state.peer || !state.roomCode) return;
  if (Date.now() < state.joinSlotScanPausedUntil) return;
  state.joinSlotHintAt = Date.now();
  state.joinSlotIdleScans = 0;
  if (state.joinSlotScanning) {
    // Já varrendo: marca pendente e varre de novo ao terminar,
    // sem perder a dica (antes a agenda podia ser empurrada pelo
    // intervalo mínimo e a dica se perdia).
    state.joinSlotScanPending = true;
    return;
  }
  if (Date.now() - state.joinSlotLastScanAt < 700) {
    scheduleJoinSlotScan(700);
    return;
  }
  scanJoinSlots();
}
function maybeScanJoinSlots() {
  if (serverModeBlocksP2p()) return;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (!state.peer || !state.roomCode || state.joinSlotScanning) return;
  if (Date.now() < state.joinSlotScanPausedUntil) {
    scheduleJoinSlotScan(
      Math.min(15000, state.joinSlotScanPausedUntil - Date.now()));
    return;
  }
  const stagger = Math.abs(String(state.myId || '').split('')
    .reduce((acc, ch) => acc + ch.charCodeAt(0), 0)) % 400;
  if (Date.now() - state.joinSlotLastScanAt
      < joinSlotScanIntervalMs() + stagger) {
    scheduleJoinSlotScan(joinSlotScanIntervalMs() + stagger
      - (Date.now() - state.joinSlotLastScanAt));
    return;
  }
  scanJoinSlots();
}

async function scanJoinSlots() {
  if (serverModeBlocksP2p()) return;
  if (state.joinSlotScanning) return;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (!state.peer || !state.roomCode) return;
  if (Date.now() < state.joinSlotScanPausedUntil) return;
  state.joinSlotScanning = true;
  state.joinSlotLastScanAt = Date.now();
  const code = currentCallCode();
  const scanStartedAt = Date.now();
  let foundWaiter = false;
  const attemptSlot = (slot) => new Promise((resolveAttempt) => {
    const slotId = joinSlotPeerId(code, slot);
    let done = false;
    const finishAttempt = (result) => {
      if (done) return;
      done = true;
      clearTimeout(attemptTimer);
      const idx = state.slotCheckFailQueue.indexOf(failAttempt);
      if (idx >= 0) state.slotCheckFailQueue.splice(idx, 1);
      if (state.slotCheckFail === failAttempt) {
        state.slotCheckFail = state.slotCheckFailQueue[0] || null;
      }
      resolveAttempt(Object.assign({ slot }, result));
    };
    const failAttempt = (type, err) => {
      if (done) return true;
      const message = String((err && err.message) || '');
      const named = (message.match(/peer (\S+)/) || [])[1];
      if (named && named !== slotId) return false;
      if (!message && conn && conn.open) return false;
      finishAttempt({ kind: type || 'erro' });
      return true;
    };
    // 1.4.3: 600ms era curto demais para abrir conexão de dados
    // entre redes diferentes — a varredura desistia do slot ocupado
    // antes de a oferta chegar, e quem esperava nunca era visto.
    // Slot vazio continua rápido (peer-unavailable); slot ocupado
    // agora tem tempo real de ICE para responder.
    const attemptTimer = setTimeout(
      () => finishAttempt({ kind: 'timeout' }), 4500);
    state.slotCheckFailQueue.push(failAttempt);
    state.slotCheckFail = state.slotCheckFailQueue[0] || null;
    let conn = null;
    try {
      conn = state.peer.connect(slotId, {
        reliable: true,
        metadata: {
          calltela: 'join-slot-check',
          fromId: state.myId,
          appVersion: ownAppVersion()
        }
      });
    } catch (e) {
      finishAttempt({ kind: 'connect-failed' });
      return;
    }
    conn.on('open', () => {
      try {
        conn.send({
          type: 'join-slot-offer',
          fromId: state.myId,
          name: state.myName,
          appVersion: ownAppVersion(),
          fingerprint: groupCodeFingerprint(code)
        });
      } catch (e) { finishAttempt({ kind: 'send-failed', conn }); }
    });
    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'join-slot-accept') {
        finishAttempt({ kind: 'accept', msg, conn });
      } else if (msg.type === 'join-slot-busy') {
        finishAttempt({ kind: 'busy', conn });
      }
    });
    conn.on('error', () => { /* peer-unavailable/timeout decidem */ });
    conn.on('close', () => finishAttempt({ kind: 'closed', conn }));
  });
  try {
    // Todos os slots ao mesmo tempo: slot vazio responde
    // peer-unavailable rápido e quem espera é achado sem a fila
    // sequencial de antes (até ~10s só varrendo).
    const outcomes = await Promise.all(
      Array.from({ length: GROUP_JOIN_SLOTS }, (_, i) => attemptSlot(i + 1)));
    const results = [];
    for (const outcome of outcomes) {
      const slot = outcome.slot;
      if (outcome.kind === 'accept' && outcome.msg
          && outcome.msg.fingerprint === groupCodeFingerprint(code)) {
        foundWaiter = true;
        const msg = outcome.msg;
        checkRemoteVersion(msg.joinerId, msg.appVersion, msg.name);
        if (msg.intent === 'probe') {
          // Sonda reversa: mando a lista por esta conexão que EU
          // iniciei; quem sondou não entra na call.
          const roster = buildRosterPayload();
          if (roster && outcome.conn && outcome.conn.open) {
            try { outcome.conn.send(roster); } catch (e) {}
            state.presenceServedCount += 1;
            state.presenceServedAt = Date.now();
            results.push('j' + slot + ': sonda respondida (reversa)');
          } else {
            results.push('j' + slot + ': sonda sem lista');
          }
          setTimeout(() => {
            try { if (outcome.conn) outcome.conn.close(); } catch (e) {}
          }, 400);
        } else if (msg.joinerId && msg.joinerId !== state.myId) {
          // Entrada reversa: EU inicio a conexão de dados com quem
          // espera; o hello dele volta por ela e eu respondo welcome.
          results.push('j' + slot + ': conectando com '
            + (msg.name || 'quem espera') + ' (entrada reversa)');
          state.joinSlotServedCount += 1;
          try { if (outcome.conn) outcome.conn.close(); } catch (e) {}
          connectDataTo(msg.joinerId, {
            reverseJoin: true, nonce: msg.nonce || ''
          });
        } else {
          results.push('j' + slot + ': aceite inválido');
          try { if (outcome.conn) outcome.conn.close(); } catch (e) {}
        }
      } else {
        if (outcome.kind === 'busy') foundWaiter = true;
        results.push('j' + slot + ': ' + outcome.kind);
        try { if (outcome.conn) outcome.conn.close(); } catch (e) {}
      }
    }
    state.joinSlotScanCount += 1;
    state.joinSlotLastScanMs = Date.now() - scanStartedAt;
    state.joinSlotScanLog = results.concat(
      ['varredura em ' + state.joinSlotLastScanMs + 'ms']);
    if (foundWaiter || results.some((r) => r.includes('timeout'))) {
      entryTimelineLog('varredura de slots: ' + results.join(', ')
        + ' (' + state.joinSlotLastScanMs + 'ms)');
    }
  } finally {
    state.joinSlotScanning = false;
    state.slotCheckFail = null;
    state.slotCheckFailQueue = [];
    if (foundWaiter) state.joinSlotIdleScans = 0;
    else state.joinSlotIdleScans += 1;
    if (state.joined && !state.leaving && state.entryMode === 'group') {
      if (state.joinSlotScanPending) {
        state.joinSlotScanPending = false;
        scheduleJoinSlotScan(300);
      } else {
        scheduleJoinSlotScan();
      }
    }
  }
}

// Cancela uma entrada em andamento (excluir grupo, trocar de grupo,
// voltar ao início): para retries/slot reverso/sonda daquele grupo e
// limpa o status "conectando..." na hora, sem erro nem pendente.
/* ---------------- manter grupo online (anfitrião) ----------------
   Sem servidor: este PC segura a porta do grupo. Fica no canal de
   voz padrão (Geral) mutado e sem ouvir, segurando entrada
   principal/alternativas e varrendo slots reversos como qualquer
   pessoa dentro da call. O grupo fica online enquanto este PC
   estiver ligado com o Call do Rato aberto (pode minimizar para a
   bandeja). Se a internet/sinalização cair, tenta voltar sozinho
   com espera crescente, só registrando nos Logs. */

function notifyHostModeToMain(active) {
  try {
    if (window.calltela && window.calltela.setHostMode) {
      const result = window.calltela.setHostMode(!!active);
      if (result && result.catch) result.catch(() => {});
    }
  } catch (e) { /* bandeja é opcional fora do Electron */ }
}
function hostModeGroup() {
  if (!state.hostKeepOnlineCode) return null;
  const sala = ensureSalaGeral();
  return sala && sala.code === state.hostKeepOnlineCode ? sala : null;
}
function scheduleHostModeRetry(reason) {
  if (!state.hostKeepOnlineCode) return;
  state.hostOnlineAttempts += 1;
  const backoff = Math.min(120000,
    5000 * Math.pow(2, Math.min(5, state.hostOnlineAttempts - 1)));
  state.hostOnlineNextTryAt = Date.now() + backoff;
  addLogMessage('Manter sala online: nova tentativa em '
    + Math.round(backoff / 1000) + 's'
    + (reason ? ' (' + reason + ')' : '') + '.', false);
  ensureHostModeTimer();
}
function ensureHostModeTimer() {
  if (state.hostOnlineTimer) return;
  state.hostOnlineTimer = setInterval(() => {
    if (!state.hostKeepOnlineCode) {
      clearInterval(state.hostOnlineTimer);
      state.hostOnlineTimer = null;
      return;
    }
    ensureHostMode();
  }, 5000);
}
function ensureHostMode() {
  const group = hostModeGroup();
  if (!group) {
    state.hostKeepOnlineCode = '';
    state.hostOnlineActive = false;
    notifyHostModeToMain(false);
    return;
  }
  if (state.joined && state.entryMode === 'group'
      && state.roomCode === group.code
      && state.voiceChannelId === 'geral') {
    if (!state.hostOnlineActive) {
      state.hostOnlineActive = true;
      setDeafened(true);
      notifyHostModeToMain(true);
      sendState();
      renderParticipants();
    }
    // Sinalização caiu comigo dentro: reparo de entradas já roda;
    // se o peer principal morreu, sai limpo e volta pelo retry.
    if (state.peer && state.peer.destroyed) {
      addLogMessage('Manter sala online: conexão principal caiu, '
        + 'saindo para voltar sozinho.', true);
      leaveCall();
    }
    return;
  }
  if (state.joined || state.leaving || state.enteringGroupCode) return;
  if (Date.now() < state.hostOnlineNextTryAt) return;
  const profile = loadProfile();
  if (!profile.displayName && !state.myName) {
    addLogMessage('Manter sala online aguardando seu nome no perfil para entrar na Sala Geral.', true);
    state.hostOnlineNextTryAt = Date.now() + 60000;
    return;
  }
  addLogMessage('Manter sala online: entrando no canal Geral da Sala Geral (mutado) para segurar a entrada.', false);
  enterGroup(group, 'geral');
}
function activateHostMode(group) {
  if (!group || !group.code) return false;
  group = replaceSalaGeral(group);
  // Sala única online por PC: ligar desliga qualquer outra aqui.
  const groups = loadGroups();
  for (const g of groups) g.keepOnline = g.code === group.code;
  saveGroups(groups);
  state.hostKeepOnlineCode = group.code;
  state.hostOnlineAttempts = 0;
  state.hostOnlineNextTryAt = 0;
  notifyHostModeToMain(true);
  ensureHostModeTimer();
  if (state.joined && state.entryMode === 'group'
      && state.roomCode === group.code
      && state.voiceChannelId !== 'geral') {
    joinVoiceChannel(group, { id: 'geral', name: 'Geral' });
    return true;
  }
  ensureHostMode();
  renderGroups();
  return true;
}
function deactivateHostMode(reason, leave) {
  const wasActive = state.hostOnlineActive || !!state.hostKeepOnlineCode;
  state.hostKeepOnlineCode = '';
  state.hostOnlineActive = false;
  state.hostOnlineAttempts = 0;
  state.hostOnlineNextTryAt = 0;
  if (state.hostOnlineTimer) {
    clearInterval(state.hostOnlineTimer);
    state.hostOnlineTimer = null;
  }
  notifyHostModeToMain(false);
  if (wasActive) {
    addLogMessage('Manter sala online desligado'
      + (reason ? ' (' + reason + ')' : '') + '.', false);
    if (state.joined) sendState();
    renderParticipants();
  }
  if (leave && state.joined) leaveCall();
}
async function setAutoStart(enabled) {
  loadSettings().autoStart = !!enabled;
  saveSettings();
  state.autoStartKnown = !!enabled;
  try {
    if (window.calltela && window.calltela.setAutoStart) {
      const result = await window.calltela.setAutoStart(!!enabled);
      if (typeof result === 'boolean') state.autoStartKnown = result;
    }
  } catch (e) {
    addLogMessage('Não consegui mudar o iniciar com o Windows: '
      + ((e && e.message) || e), true);
  }
  addLogMessage('Iniciar o Call do Rato com o Windows: '
    + (enabled ? 'ligado.' : 'desligado.'), false);
  return state.autoStartKnown;
}
function initHostModeFromSavedGroups() {
  const sala = ensureSalaGeral();
  const group = sala && sala.keepOnline === true ? sala : null;
  if (!group) return;
  state.hostKeepOnlineCode = group.code;
  notifyHostModeToMain(true);
  ensureHostModeTimer();
  // Pequena espera para perfil/janela assentarem; se foi aberto pelo
  // autostart do Windows, entra mutado no Geral sozinho.
  setTimeout(() => ensureHostMode(), 1200);
}

function cancelGroupEntry(code, reason) {
  if (!state.enteringGroupCode) return false;
  if (code && state.enteringGroupCode !== code) return false;
  state.entryAttemptSeq += 1;
  state.lkEntrySeq += 1; // aborta conexão LiveKit em andamento
  const cancelledCode = state.enteringGroupCode;
  state.enteringGroupCode = '';
  state.lkFallbackArmed = false;
  destroyReverseJoin();
  destroyEntryReusePeer();
  destroyEntryPrewarm('entrada cancelada');
  if (state.lkRoom) {
    try { state.lkRoom.disconnect(); } catch (e) {}
  }
  lkResetState();
  scrubSelfFromPresence();
  if (state.joinReject && !state.joined) {
    const typed = new Error('Entrada cancelada.');
    typed.type = 'entry-cancelled';
    const reject = state.joinReject;
    state.joinResolve = null;
    state.joinReject = null;
    try { reject(typed); } catch (e) {}
  }
  cleanupJoinAttempt();
  closeAllCallConns();
  showStartStatus('');
  showStartError('');
  setStartBusy(false);
  renderGroups();
  renderParticipants();
  addLogMessage('Entrada na sala cancelada'
    + (reason ? ' (' + reason + ')' : '') + '.', false);
  return cancelledCode;
}
// Corrida de entrada (1.4.1): entrada principal, alternativas e
// reversa começam AO MESMO TEMPO; o primeiro welcome vence e os
// outros caminhos são cancelados sem duplicar participante, som ou
// anúncio. Antes era uma entrada por vez (5s + 3s + 3s + 3s) e só
// depois a reversa esperava a varredura de quem está dentro — era
// essa fila que deixava a tela "aguardando conectar" por tanto tempo.
// Falha rápida: peer-unavailable, conexão que cai e ICE
// failed/disconnected encerram a tentativa na hora, sem esperar o
// timeout cheio. Só abre call nova se TODAS as entradas responderem
// peer-unavailable (grupo vazio de verdade); se alguma entrada
// existe mas não fecha, nunca cria call separada.
async function raceGroupEntry(group, channel, callCode, opts) {
  const options = opts || {};
  const deadline = options.deadline || (Date.now() + 60000);
  const cycle = options.cycle || 1;
  const logEntry = options.logEntry || (() => {});
  const entryCancelled = options.entryCancelled || (() => false);
  const pref = entryPathPref(group.code, channel.id);
  const startedAt = Date.now();
  if (cycle === 1) {
    state.entryStartedAt = startedAt;
    state.entryTimings = [];
    state.entryWinningPath = '';
  }
  state.isHost = false;
  state.roomCode = group.code;
  state.callCode = callCode;
  state.hostId = hostPeerId(callCode);
  const race = {
    settled: false, cancelled: false, startedAt, cycle,
    winPath: '', winRemoteId: '', attempts: new Map(), timers: []
  };
  state.entryRace = race;
  const channelLabel = channel.id !== 'geral'
    ? ' (canal ' + channel.name + ')' : '';
  state.entryCycle = cycle;
  const updateStatus = () => {
    if (race.settled || state.joined) return;
    const elapsed = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
    const remaining = Math.max(0,
      Math.round((deadline - Date.now()) / 1000));
    const active = Array.from(race.attempts.values())
      .filter((a) => !a.done).map((a) => entryPathLabel(a.path));
    const waiter = state.reverseJoin;
    showStartStatus('Conectando à Sala Geral' + channelLabel
      + '… tentativa ' + cycle + ' · ' + elapsed + 's'
      + ' · restam até ' + remaining + 's de tentativas automáticas'
      + (active.length
        ? ' · tentando ' + active.join(', ') + ' ao mesmo tempo'
        : '')
      + (waiter && waiter.acceptedFrom
        ? ' · quem está dentro já aceitou conectar de volta, aguardando welcome'
        : waiter
          ? ' · aguardando no slot reverso j' + waiter.slot
            + ' (renovações: ' + (waiter.renewals || 0) + ')'
          : '')
      + (pref && cycle === 1
        ? ' · caminho lembrado: ' + entryPathLabel(pref.path) : '')
      + '. Nenhuma call separada será criada. Não feche o programa.');
  };
  updateStatus();
  if (state.entryStatusTimer) clearInterval(state.entryStatusTimer);
  state.entryStatusTimer = setInterval(updateStatus, 500);

  // Peer principal: reutiliza o pré-aquecido, o peer guardado do
  // ciclo anterior (retry NÃO cria Peer novo a cada tentativa) ou
  // cria agora, em paralelo com o microfone.
  const prewarm = cycle === 1 ? takeEntryPrewarm(group, channel.id) : null;
  let peer = null;
  let reusedPeer = false;
  if (prewarm) {
    peer = prewarm.peer;
    state.myId = prewarm.myId;
    reusedPeer = true;
    logEntry('pré-aquecimento: sinalização já aberta, reutilizada');
  } else if (state.entryReusePeer && state.entryReusePeer.peer
      && !state.entryReusePeer.peer.destroyed
      && !state.entryReusePeer.peer.disconnected
      && state.entryReusePeer.groupCode === group.code
      && state.entryReusePeer.channelId === channel.id) {
    const reuse = state.entryReusePeer;
    state.entryReusePeer = null;
    if (reuse.timer) clearTimeout(reuse.timer);
    peer = reuse.peer;
    state.myId = reuse.myId;
    reusedPeer = true;
    logEntry('sinalização reutilizada do ciclo anterior (sem Peer novo)');
  } else {
    destroyEntryReusePeer();
    state.myId = 'calltela-u-' + randomSuffix(12);
    try {
      peer = await createPeer(state.myId, 'entrada-principal');
    } catch (err) {
      const typed = new Error('Não foi possível conectar ao servidor de sinalização. Verifique sua internet e tente de novo.');
      typed.type = (err && err.type) || 'signaling';
      return { kind: 'signaling', err: typed };
    }
  }
  state.peer = peer;
  setupPeerEvents(peer);
  try {
    const waits = [];
    if (!reusedPeer || peer.open === false) {
      waits.push(waitPeerOpen(peer, 8000));
    }
    if (options.micPromise) waits.push(options.micPromise);
    await Promise.all(waits);
  } catch (err) {
    destroyPeer(peer);
    if (state.peer === peer) state.peer = null;
    if (options.micPromise && err && err.type !== 'signaling'
        && !/timeout|unavailable|network|server|socket/.test(
          String((err && err.type) || ''))) {
      return { kind: 'mic-error', err };
    }
    const typed = new Error('Não foi possível conectar ao servidor de sinalização. Verifique sua internet e tente de novo.');
    typed.type = 'signaling';
    return { kind: 'signaling', err: typed };
  }
  if (entryCancelled() || race.cancelled) {
    destroyPeer(peer);
    if (state.peer === peer) state.peer = null;
    destroyReverseJoin();
    return { kind: 'cancelled' };
  }

  state.joinSettled = false;
  state.joinAttempt = cycle;
  const joinedPromise = new Promise((resolve, reject) => {
    state.joinResolve = resolve;
    state.joinReject = reject;
  });
  joinedPromise.catch(() => {});

  return await new Promise((resolveRace) => {
    let emptyGraceTimer = null;
    const settle = (outcome) => {
      if (race.settled) return;
      race.settled = true;
      for (const timer of race.timers) {
        clearTimeout(timer);
        clearInterval(timer);
      }
      if (emptyGraceTimer) clearTimeout(emptyGraceTimer);
      if (state.entryStatusTimer) {
        clearInterval(state.entryStatusTimer);
        state.entryStatusTimer = null;
      }
      state.entryGuestFailQueue = [];
      if (outcome.kind === 'joined') {
        // Cancela os caminhos perdedores: fecha conexões com entradas
        // que não venceram e destrói o slot reverso. A conexão com a
        // pessoa vencedora fica (é o canal de dados com ela).
        for (const attempt of race.attempts.values()) {
          if (!attempt.done) {
            attempt.done = true;
            recordEntryTiming(attempt.path, attempt.startedAt, 'cancelado');
          }
          if (attempt.targetId && attempt.targetId !== race.winRemoteId) {
            const conn = state.dataConns.get(attempt.targetId);
            if (conn) {
              state.dataConns.delete(attempt.targetId);
              try { conn.close(); } catch (e) {}
            }
          }
        }
        destroyReverseJoin();
        if (state.entryReusePeer) {
          if (state.entryReusePeer.timer) {
            clearTimeout(state.entryReusePeer.timer);
          }
          state.entryReusePeer = null;
        }
        logEntry(entryPathLabel(race.winPath || state.entryWinningPath)
          + ': entrou em ' + (Date.now() - startedAt) + 'ms');
      } else {
        for (const attempt of race.attempts.values()) {
          if (attempt.targetId) {
            const conn = state.dataConns.get(attempt.targetId);
            if (conn) {
              state.dataConns.delete(attempt.targetId);
              closeConn(conn);
            }
          }
          if (attempt.conn) closeConn(attempt.conn);
        }
        if (outcome.kind === 'blocked' && peer && !peer.destroyed
            && !peer.disconnected && !entryCancelled()) {
          // Ciclo bloqueado: guarda peer principal E slot reverso
          // para o próximo ciclo reutilizar (nada de Peer novo por
          // tentativa, que era o vazamento do teto de conexões).
          if (state.entryReusePeer && state.entryReusePeer.peer !== peer) {
            destroyEntryReusePeer();
          }
          const reuse = {
            peer, myId: state.myId, groupCode: group.code,
            channelId: channel.id, timer: null
          };
          reuse.timer = setTimeout(() => {
            if (state.entryReusePeer === reuse) destroyEntryReusePeer();
          }, 120000);
          state.entryReusePeer = reuse;
          if (state.reverseJoin) {
            state.reverseJoin.acceptedFrom = null;
            state.reverseJoin.acceptAt = 0;
          }
        } else {
          destroyReverseJoin();
          destroyEntryReusePeer();
          if (state.peer === peer) {
            destroyPeer(peer);
            state.peer = null;
          } else {
            destroyPeer(peer);
          }
        }
      }
      if (state.entryRace === race) state.entryRace = null;
      resolveRace(outcome);
    };
    race.settle = settle;
    joinedPromise.then(
      () => settle({ kind: 'joined' }),
      (err) => {
        if (err && err.type === 'entry-cancelled') {
          settle({ kind: 'cancelled' });
        }
      });

    const guestAttempts = [];
    let reverseAttempt = null;
    const checkAllDone = () => {
      if (race.settled || state.joined) return;
      const guestsDone = guestAttempts.every((a) => a.done);
      if (!guestsDone) return;
      const allUnavailable = guestAttempts.every(
        (a) => a.result === 'peer-unavailable' && !a.opened);
      if (allUnavailable) {
        // 1.4.3: entradas guest indisponíveis NÃO provam grupo vazio
        // se a reversa ainda está anunciando/esperando — registro de
        // entrada morto com call viva dentro era o caminho para abrir
        // call separada. Só abre depois da graça reversa completa:
        // tempo para quem está dentro varrer o slot e ofertar.
        if (reverseAttempt && !reverseAttempt.done
            && !state.reverseJoin) {
          if (!emptyGraceTimer) {
            emptyGraceTimer = setTimeout(() => {
              emptyGraceTimer = null;
              checkAllDone();
            }, 600);
          }
          return;
        }
        if (reverseAttempt && reverseAttempt.done
            && reverseAttempt.result !== 'reverse-timeout') {
          // Slots ocupados/erro de sinalização: há sinal de gente,
          // não abre call separada; ciclo seguinte tenta de novo.
          settle({ kind: 'blocked', err: blockedError() });
          return;
        }
        if (emptyGraceTimer) return;
        const graceMs = options.knownOccupied ? 12000 : 2500;
        entryTimelineLog('entradas guest indisponíveis; graça reversa de '
          + Math.round(graceMs / 1000) + 's antes de considerar vazio'
          + (options.knownOccupied ? ' (sonda viu gente na call)' : ''));
        emptyGraceTimer = setTimeout(() => {
          emptyGraceTimer = null;
          if (race.settled || state.joined) return;
          const waiter = state.reverseJoin;
          if (waiter && waiter.acceptedFrom) {
            // Alguém dentro aceitou a oferta: espera o welcome com
            // janela renovável, nunca abre separada por cima.
            entryTimelineLog('oferta reversa aceita durante a graça; '
              + 'esperando welcome');
            race.timers.push(setTimeout(() => {
              if (!race.settled && !state.joined) {
                settle({ kind: 'blocked', err: reverseTimeoutError() });
              }
            }, 15000));
            return;
          }
          if (reverseAttempt && !reverseAttempt.done
              && options.knownOccupied) {
            // Sonda viu gente e a reversa ainda está viva sem
            // oferta: espera ela decidir, nunca abre separada.
            emptyGraceTimer = setTimeout(() => {
              emptyGraceTimer = null;
              checkAllDone();
            }, 1000);
            return;
          }
          settle({ kind: 'empty' });
        }, graceMs);
        return;
      }
      if (reverseAttempt && reverseAttempt.done) {
        settle({ kind: 'blocked', err: blockedError() });
      }
    };
    const blockedError = () => {
      const typed = new Error('A call da Sala Geral foi encontrada, mas a conexão não fechou neste ciclo.');
      typed.type = reverseAttempt && reverseAttempt.result === 'join-slots-busy'
        ? 'join-slots-busy' : 'join-timeout';
      return typed;
    };
    const reverseTimeoutError = () => {
      const typed = new Error('Ninguém da call conseguiu iniciar a conexão de volta a tempo.');
      typed.type = 'reverse-timeout';
      return typed;
    };
    const failAttempt = (attempt, result) => {
      if (attempt.done || race.settled || state.joined) return;
      attempt.done = true;
      attempt.result = result;
      const ms = recordEntryTiming(attempt.path, attempt.startedAt, result);
      logEntry(entryPathLabel(attempt.path) + ': ' + result
        + ' (' + ms + 'ms)');
      const qi = state.entryGuestFailQueue.indexOf(attempt.queueFail);
      if (qi >= 0) state.entryGuestFailQueue.splice(qi, 1);
      updateStatus();
      checkAllDone();
    };

    // Tentativas guest: todas as entradas ao mesmo tempo, caminho
    // lembrado primeiro na ordem de disparo.
    const targets = groupEntryTargetIds(callCode).map((targetId, idx) => ({
      targetId,
      path: idx === 0 ? 'guest-main' : 'guest-alt' + idx
    }));
    targets.sort((a, b) => {
      const aPref = pref && pref.path === a.path ? 0 : 1;
      const bPref = pref && pref.path === b.path ? 0 : 1;
      return aPref - bPref;
    });
    for (const target of targets) {
      const attempt = {
        path: target.path, targetId: target.targetId,
        startedAt: Date.now(), done: false, opened: false,
        result: '', conn: null, queueFail: null
      };
      race.attempts.set(attempt.path, attempt);
      guestAttempts.push(attempt);
      attempt.queueFail = (type, err) => {
        if (attempt.done) return true;
        const message = String((err && err.message) || '');
        const named = (message.match(/peer (\S+)/) || [])[1];
        if (named && named !== attempt.targetId) return false;
        if (!message && attempt.opened) return false;
        failAttempt(attempt, type);
        return true;
      };
      state.entryGuestFailQueue.push(attempt.queueFail);
      const conn = connectDataTo(target.targetId);
      attempt.conn = conn;
      if (!conn) {
        failAttempt(attempt, 'connect-failed');
        continue;
      }
      conn.on('open', () => {
        attempt.opened = true;
        const qi = state.entryGuestFailQueue.indexOf(attempt.queueFail);
        if (qi >= 0) state.entryGuestFailQueue.splice(qi, 1);
        updateStatus();
      });
      conn.on('close', () => {
        if (!state.joined) failAttempt(attempt, 'conexão caiu');
      });
      conn.on('error', () => {
        if (!state.joined && !conn.open) {
          failAttempt(attempt, 'erro de conexão');
        }
      });
      // Falha de ICE: failed/closed encerra na hora. disconnected
      // pode ser transitório (troca de caminho/relay) — 1.4.3 dá
      // carência de 3s contínuos antes de desistir do caminho.
      let disconnectedSince = 0;
      const icePoll = setInterval(() => {
        if (attempt.done || race.settled || state.joined) {
          clearInterval(icePoll);
          return;
        }
        const pc = conn.peerConnection;
        if (!pc) return;
        const ice = pc.iceConnectionState;
        const connection = pc.connectionState;
        if (ice === 'failed' || ice === 'closed'
            || connection === 'failed' || connection === 'closed') {
          clearInterval(icePoll);
          failAttempt(attempt, 'ICE ' + (ice || connection));
          return;
        }
        if (ice === 'disconnected' || connection === 'disconnected') {
          if (!disconnectedSince) disconnectedSince = Date.now();
          else if (Date.now() - disconnectedSince > 3000) {
            clearInterval(icePoll);
            failAttempt(attempt, 'ICE disconnected (3s)');
          }
        } else {
          disconnectedSince = 0;
        }
      }, 250);
      race.timers.push(icePoll);
      // 1.4.3: 4s era pouco para ICE+relay entre redes fechadas.
      const guestTimeoutMs = pref && pref.path === attempt.path
        ? 9000 : 7500;
      const guestDeadline = () => {
        if (state.joined || attempt.done || race.settled) return;
        if (attempt.opened && !attempt.extendedOnce
            && Date.now() < deadline - 2000) {
          // Conexão abriu mas welcome ainda não veio: renova uma
          // vez em vez de matar o caminho viável.
          attempt.extendedOnce = true;
          entryTimelineLog(entryPathLabel(attempt.path)
            + ' abriu sem welcome; janela renovada por 6s');
          race.timers.push(setTimeout(guestDeadline, 6000));
          updateStatus();
          return;
        }
        failAttempt(attempt, 'join-timeout');
      };
      race.timers.push(setTimeout(guestDeadline,
        Math.min(guestTimeoutMs,
          Math.max(800, deadline - Date.now()))));
    }

    // Entrada reversa desde o início, em paralelo com as guest:
    // quem está dentro varre os slots e inicia a conexão comigo.
    reverseAttempt = {
      path: 'reverse', startedAt: Date.now(), done: false,
      result: '', opened: false, targetId: null, queueFail: null
    };
    race.attempts.set('reverse', reverseAttempt);
    const existingWaiter = state.reverseJoin;
    const waiterPromise = existingWaiter && existingWaiter.peer
      && !existingWaiter.peer.destroyed && !existingWaiter.peer.disconnected
      && existingWaiter.code === callCode && existingWaiter.intent === 'join'
      ? Promise.resolve(Object.assign(existingWaiter, {
          mainId: state.myId, acceptedFrom: null, acceptAt: 0
        }))
      : claimJoinSlotWaiter(
          { code: callCode, name: group.name }, 'join', state.myId, null);
    waiterPromise
      .then((waiter) => {
        if (race.settled || state.joined || entryCancelled()) {
          if (waiter && waiter.peer) {
            try { destroyPeer(waiter.peer); } catch (e) {}
          }
          return;
        }
        if (!waiter) {
          failAttempt(reverseAttempt, 'join-slots-busy');
          return;
        }
        state.reverseJoin = waiter;
        reverseAttempt.waiter = waiter;
        logEntry('entrada reversa: aguardando no slot j' + waiter.slot
          + ' (em paralelo com as outras entradas)');
        updateStatus();
      })
      .catch((err) => {
        failAttempt(reverseAttempt,
          (err && err.type) || 'signaling');
      });
    // 1.4.3: janela reversa longa e renovável. Se quem está dentro
    // aceitou a oferta (welcome a caminho) ou o slot segue anunciado
    // e saudável, renova em vez de desistir no meio.
    const reverseWindowMs = cycle === 1 ? 30000 : 22000;
    let reverseRenewals = 0;
    const reverseDeadline = () => {
      if (state.joined || reverseAttempt.done || race.settled) return;
      const waiter = state.reverseJoin;
      const acceptedRecently = waiter && waiter.acceptedFrom
        && Date.now() - waiter.acceptAt < 20000;
      if (acceptedRecently && reverseRenewals < 3
          && Date.now() < deadline - 3000) {
        reverseRenewals += 1;
        entryTimelineLog('janela reversa renovada (' + reverseRenewals
          + '): oferta aceita, aguardando welcome');
        race.timers.push(setTimeout(reverseDeadline, 12000));
        updateStatus();
        return;
      }
      failAttempt(reverseAttempt, 'reverse-timeout');
    };
    race.timers.push(setTimeout(reverseDeadline,
      Math.min(reverseWindowMs,
        Math.max(3000, deadline - Date.now()))));
    // Teto do ciclo: nunca fica "conectando..." para sempre.
    race.timers.push(setTimeout(() => {
      if (!race.settled && !state.joined) {
        const waiter = state.reverseJoin;
        if (waiter && waiter.acceptedFrom
            && Date.now() - waiter.acceptAt < 20000
            && Date.now() < deadline - 3000) {
          entryTimelineLog('teto do ciclo adiado: oferta reversa '
            + 'aceita, welcome a caminho');
          race.timers.push(setTimeout(() => {
            if (!race.settled && !state.joined) {
              settle({ kind: entryCancelled() ? 'cancelled' : 'blocked',
                err: blockedError() });
            }
          }, 12000));
          return;
        }
        settle({ kind: entryCancelled() ? 'cancelled' : 'blocked',
          err: blockedError() });
      }
    }, Math.max(3000, Math.min(deadline - Date.now(),
      cycle === 1 ? 34000 : 26000))));
    updateStatus();
  });
}

async function enterGroup(group, channelId) {
  if (updateGateBlocksEntry()) { showUpdateOverlay(state.updateRequired); return false; }
  markSalaGeralUsed();
  if (!group || !group.code) group = ensureSalaGeral();
  // Saindo ainda (limpeza de 600ms): agenda a reentrada para logo
  // depois, em vez de entrar por cima e a limpeza velha derrubar a
  // entrada nova (fantasma/peer destruído ao reconectar rápido).
  if (state.leaving) {
    state.pendingEnterAfterLeave = group;
    showStartStatus('Saindo da call… entrando de novo já já.');
    return false;
  }
  // Já dentro ou já entrando: clique repetido NÃO abre segunda
  // entrada (era um caminho para o LiveKit "já conectando" cair no
  // P2P enquanto a primeira entrada pelo servidor ainda ia).
  if (state.joined && state.entryMode === 'group'
      && state.roomCode === group.code) {
    addLogMessage('Você já está na call da Sala Geral ('
      + (state.transportMode === 'livekit'
        ? 'modo servidor LiveKit' : 'modo direto P2P') + ').', false);
    return true;
  }
  if (state.enteringGroupCode) {
    showStartStatus('Já estou entrando na Sala Geral'
      + (liveKitConfig().configured && !state.lkFallbackArmed
        ? ' pelo modo servidor (LiveKit)…' : '…'));
    return false;
  }
  const name = readName();
  if (!name) return;
  // Entrar numa sala faz dela a Sala Geral deste PC e marca o uso
  // (migração futura escolhe a mais recente). Canal é sempre o Geral.
  group = replaceSalaGeral(group);
  try {
    const groups = loadGroups();
    const saved = groups.find((g) => g.code === group.code);
    if (saved) { saved.lastUsedAt = Date.now(); saveGroups(groups); group = saved; }
  } catch (e) {}
  // Web 2.0 desempenho: lobby conectado na MESMA sala nao e
  // derrubado; enterLiveKit promove a conexao existente para a
  // call (sem token novo, sem ICE novo, entrada quase instantanea).
  if (!(state.lkLobby && state.lkRoom && state.lkLobbyCode === group.code)) {
    stopLiveKitLobby();
  }
  const channel = voiceChannelById(group, 'geral');
  const callCode = effectiveCallCode(group.code, channel.id);
  showStartError('');
  setStartBusy(true);
  state.myName = name;
  state.entryMode = 'group';
  state.groupName = SALA_GERAL_NAME;
  state.leaving = false;
  state.roomCode = group.code;
  state.callCode = callCode;
  state.voiceChannelId = channel.id;
  state.voiceChannelName = channel.name;
  state.hostId = hostPeerId(callCode);
  state.groupJoinCycles = 0;
  state.groupJoinLastError = '';
  state.groupEntryLog = [];
  state.enteringGroupCode = group.code;
  state.lkFallbackArmed = false;
  state.lkFallbackCount = 0;
  scrubSelfFromPresence();
  renderParticipants();
  const entrySeq = ++state.entryAttemptSeq;
  const entryCancelled = () => entrySeq !== state.entryAttemptSeq;
  presenceProbeState(presenceProbeKey(group.code, channel.id)).nextDueAt = Date.now() + 30000;
  // Watchdog da entrada INTEIRA (servidor + fallback): pendente nunca
  // fica preso sem erro — estoura, limpa tudo e mostra o motivo.
  let watchdog = setTimeout(() => {
    if (entryCancelled() || state.joined) return;
    addLogMessage('Entrada na Sala Geral estourou o tempo limite '
      + 'e foi encerrada (nada ficou pendente).', true);
    cancelGroupEntry(group.code, 'tempo limite');
    showStartError('A entrada na Sala Geral demorou demais e foi '
      + 'encerrada. Confira sua internet e clique em "Entrar na call" '
      + 'de novo.');
  }, state.groupJoinTotalMs + 60000);
  const clearWatchdog = () => { clearTimeout(watchdog); watchdog = null; };
  try {
    stopMicTest();
    // URLs digitadas e não salvas valem agora (sem precisar Salvar).
    syncLiveKitSettingsFromInputs();
    const lkCfg = liveKitConfig();
    // Modo servidor (LiveKit): configurado+ligado entra DIRETO pelo
    // servidor — sem sonda, sem pré-aquecimento, sem entrada P2P e
    // sem texto de tentativa P2P na tela. Só se o servidor falhar é
    // que o P2P é liberado, uma única vez nesta entrada.
    if (lkCfg.configured) {
      destroyEntryPrewarm('modo servidor');
      destroyReverseJoin();
      destroyEntryReusePeer();
      showStartStatus('Conectando à Sala Geral pelo modo servidor (LiveKit)…');
      addLogMessage('Modo servidor (LiveKit) configurado e ligado: '
        + 'entrando direto pelo servidor (sem entrada P2P).', false);
      try {
        const lkOk = await enterLiveKit(group, channel, callCode);
        if (entryCancelled()) { clearWatchdog(); cleanupFailedStart(); return; }
        if (lkOk) { clearWatchdog(); return; }
        throw new Error('o servidor não confirmou a entrada');
      } catch (lkErr) {
        if (entryCancelled()
            || (lkErr && lkErr.type === 'entry-cancelled')) {
          clearWatchdog(); cleanupFailedStart(); return;
        }
        // Fallback ÚNICO: libera o P2P só para esta entrada e nunca
        // alterna de volta ao servidor no meio dela.
        state.lkFallbackArmed = true;
        state.lkFallbackCount += 1;
        lkResetState();
        state.participants.clear();
        state.shares.clear();
        state.watchingShareIds.clear();
        state.joined = false;
        state.isHost = false;
        state.myId = null;
        state.entryMode = 'group';
        state.groupName = SALA_GERAL_NAME;
        state.roomCode = group.code;
        state.callCode = callCode;
        state.voiceChannelId = channel.id;
        state.voiceChannelName = channel.name;
        state.hostId = hostPeerId(callCode);
        state.enteringGroupCode = group.code;
        addLogMessage('Modo servidor (LiveKit) não conectou ('
          + ((lkErr && lkErr.message) || lkErr)
          + '). Voltando para o modo direto (P2P) automaticamente, '
          + 'uma única vez nesta entrada (sem alternar de volta). '
          + 'Quem já está no modo servidor não aparece aqui até todos '
          + 'estarem no mesmo modo.', true);
        showStartStatus('Servidor (LiveKit) indisponível; entrando '
          + 'pelo modo direto (P2P)…');
      }
    } else {
      addLogMessage('Modo direto (P2P): ' + liveKitConfigReasonText(lkCfg)
        + ' (Configurações > Servidor).', lkCfg.enabled);
    }
    showStartStatus('Conectando à Sala Geral…');
    // Microfone e sinalização em paralelo (1.4.1): a corrida de
    // entrada só dispara os hellos quando os dois estão prontos.
    const micPromise = (state.micStream
      ? Promise.resolve(state.micStream)
      : getMic()).then((stream) => {
      state.micStream = stream;
      return stream;
    });
    micPromise.catch(() => {});
    // CONVIDADO PRIMEIRO, por TODAS as entradas ao mesmo tempo mais a
    // reversa (corrida), abrir só se estiver vazio de verdade. Não há
    // limite de pessoas no grupo. Só reivindica/abre call nova quando
    // o broker confirma que NENHUMA entrada existe (peer-unavailable
    // em todas): se alguma entrada existe mas a conexão não fechou,
    // nunca abre call separada — tenta de novo e, no fim, erro claro
    // com convite pendente e "Tentar entrar de novo".
    const deadline = Date.now() + state.groupJoinTotalMs;
    let lastErr = null;
    let cycle = 0;
    const restoreGroupState = () => {
      state.entryMode = 'group';
      state.groupName = SALA_GERAL_NAME;
      state.roomCode = group.code;
      state.callCode = callCode;
      state.voiceChannelId = channel.id;
      state.voiceChannelName = channel.name;
      state.hostId = hostPeerId(callCode);
      state.enteringGroupCode = group.code;
    };
    const logEntry = (text) => {
      state.groupEntryLog.push(text);
      if (state.groupEntryLog.length > 24) state.groupEntryLog.shift();
      entryTimelineLog(text);
    };
    const probeKnown = presenceProbeState(
      presenceProbeKey(group.code, channel.id));
    const knownOccupied = !!(probeKnown.roster
      && probeKnown.roster.length
      && Date.now() - (probeKnown.lastSuccessAt || 0) < 180000);
    entryTimelineLog('entrada iniciada na Sala Geral (canal Geral), sonda viu gente='
      + (knownOccupied ? 'sim' : 'não/desconhecido')
      + ', versão ' + ownAppVersion());
    while (Date.now() < deadline) {
      if (entryCancelled()) { clearWatchdog(); return; }
      cycle += 1;
      state.groupJoinCycles = cycle;
      const outcome = await raceGroupEntry(group, channel, callCode, {
        deadline, cycle, logEntry, entryCancelled, knownOccupied,
        micPromise: cycle === 1 ? micPromise : null
      });
      if (entryCancelled() || outcome.kind === 'cancelled') {
        clearWatchdog();
        return;
      }
      if (outcome.kind === 'mic-error') {
        clearWatchdog();
        throw outcome.err;
      }
      if (outcome.kind === 'joined') {
        state.groupJoinLastError = '';
        clearWatchdog();
        return;
      }
      if (outcome.kind === 'empty') {
        // Nenhuma entrada existe: grupo vazio, eu abro a call. Os
        // próximos entram pela principal/alternativas/reversa.
        showStartStatus('A call da Sala Geral ainda não estava aberta. Abrindo… quem tem o convite entra aqui.');
        state.myId = hostPeerId(callCode);
        state.isHost = false;
        state.entryWinningPath = 'open';
        const peer = await createPeer(state.myId);
        state.peer = peer;
        setupPeerEvents(peer);
        try {
          await waitPeerOpen(peer,
            Math.min(8000, Math.max(1000, deadline - Date.now())));
          state.isHost = true;
          state.groupHostId = state.myId;
          state.groupDiscoveryState = 'opener';
          state.groupJoinLastError = '';
          logEntry('entrada principal: abriu a call (sala estava vazia)');
          finishJoin();
          clearWatchdog();
          toast('Você abriu a call da Sala Geral. Quem tem o convite pode entrar.');
          return;
        } catch (err) {
          lastErr = err;
          state.groupJoinLastError = (err && err.type) || 'erro';
          logEntry('abrir a call: ' + state.groupJoinLastError);
          try { destroyPeer(peer); } catch (e) {}
          if (state.peer === peer) state.peer = null;
          restoreGroupState();
          // unavailable-id = outra pessoa abriu neste instante: o
          // próximo ciclo entra como guest na call dela.
          await new Promise((resolve) => setTimeout(
            resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
          continue;
        }
      }
      // blocked/signaling: call existe mas não fechou, ou sinalização
      // falhou. Limpa a tentativa e repete a corrida até o prazo,
      // sem nunca abrir call separada.
      lastErr = outcome.err || lastErr;
      state.groupJoinLastError = (lastErr && lastErr.type) || 'erro';
      cleanupJoinAttempt({ keepForRetry: true });
      restoreGroupState();
      if (Date.now() >= deadline) break;
      // Backoff entre ciclos com status claro (1.4.3): a pessoa vê
      // que vai tentar de novo sozinho e quanto falta, sem spinner
      // infinito e sem precisar colar o convite de novo.
      const backoffMs = Math.min(1000 * cycle, 5000,
        Math.max(0, deadline - Date.now()));
      state.entryNextRetryAt = Date.now() + backoffMs;
      entryTimelineLog('ciclo ' + cycle + ' não fechou ('
        + state.groupJoinLastError + '); nova tentativa em '
        + Math.round(backoffMs / 1000) + 's');
      showStartStatus('A tentativa ' + cycle + ' de entrar na Sala Geral não fechou entre as redes. Tentando de novo '
        + 'automaticamente em ' + Math.round(backoffMs / 1000)
        + 's (restam até '
        + Math.max(0, Math.round((deadline - Date.now()) / 1000))
        + 's). O convite continua salvo e nenhuma call separada '
        + 'será criada.');
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      state.entryNextRetryAt = 0;
    }
    const blocked = lastErr && (lastErr.type === 'join-timeout'
      || lastErr.type === 'reverse-timeout'
      || lastErr.type === 'join-slots-busy');
    const finalErr = new Error(lastErr && lastErr.type === 'signaling'
      ? 'Não foi possível conectar ao servidor de sinalização. Verifique sua internet e tente de novo.'
      : blocked
        ? 'A call da Sala Geral foi encontrada, mas a conexão '
          + 'entre as redes de vocês foi bloqueada: não fechou iniciando '
          + 'por você em nenhuma entrada, e quem já está dentro também '
          + 'não conseguiu conectar de volta a tempo (entrada reversa). '
          + 'Nenhuma call separada foi criada. Confira se TODOS estão na '
          + 'versão mais recente do Call do Rato no aparelho de cada um '
          + '(PC e celular têm numeração própria — quem está '
          + 'dentro precisa estar atualizado para iniciar a conexão de '
          + 'volta), permita o Call do Rato no firewall/antivírus dos PCs, '
          + 'peça para quem já está na call ficar dentro dela e clique em '
          + '"Tentar entrar de novo" — não precisa excluir nem adicionar '
          + 'o convite outra vez. Se continuar, todos copiam o diagnóstico '
          + 'e comparam a "Impressão digital da sala": ela tem que ser '
          + 'igual para todo mundo.'
        : 'Não consegui entrar na Sala Geral agora: a entrada '
          + 'não reabriu a tempo. Se tem alguém na call, peça para essa pessoa '
          + 'clicar em "Reabrir entrada da sala" e tente entrar de novo em '
          + 'alguns segundos — ninguém precisa sair da call.');
    finalErr.type = (lastErr && lastErr.type) || 'group-entry-failed';
    throw finalErr;
  } catch (err) {
    clearWatchdog();
    state.enteringGroupCode = '';
    if (entryCancelled() || (err && err.type === 'entry-cancelled')) {
      cleanupFailedStart();
      showStartStatus('');
      showStartError('');
      setStartBusy(false);
      renderGroups();
      renderParticipants();
      return;
    }
    markPendingInvite(group, err);
    addLogMessage(err && err.message ? err.message : String(err), true);
    cleanupFailedStart();
    renderGroups();
    renderParticipants();
    showStartError(err && err.message ? err.message : String(err));
  }
}

// Entradas alternativas: quem está na call do grupo e não segura a
// entrada principal reivindica uma alternativa livre (e1/e2/e3) e passa
// a responder hello/sonda de quem chega pelo convite. Assim a entrada
// do grupo não depende de uma pessoa só: o terceiro, quarto, quinto...
// entrante cai na mesma call por qualquer entrada que fechar entre as
// redes dele e de quem já está dentro. Sem limite de pessoas.
function destroyEntrySlots() {
  for (const peer of state.entryPeers.values()) {
    try { destroyPeer(peer); } catch (e) {}
  }
  state.entryPeers.clear();
  state.entrySlotClaiming.clear();
  state.entrySlotNextTryAt.clear();
}

async function maintainEntrySlots() {
  if (serverModeBlocksP2p()) return;
  if (state.entrySlotsMaintaining) return;
  state.entrySlotsMaintaining = true;
  try { await maintainEntrySlotsInner(); } finally {
    state.entrySlotsMaintaining = false;
  }
}
async function maintainEntrySlotsInner() {
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (!state.roomCode || !state.myId) return;
  // Quem segura a entrada principal (abriu ou reabriu) já é a entrada.
  if (state.discoveryPeer) return;
  if (state.isHost && state.myId === hostPeerId(currentCallCode())) return;
  if (state.entryPeers.size > 0) return; // já seguro uma alternativa
  const code = currentCallCode();
  for (let slot = 1; slot <= GROUP_ENTRY_SLOTS; slot++) {
    if (!state.joined || state.leaving || currentCallCode() !== code) return;
    if (state.entryPeers.size > 0 || state.discoveryPeer) return;
    if (state.entrySlotClaiming.has(slot)) continue;
    if (Date.now() < (state.entrySlotNextTryAt.get(slot) || 0)) continue;
    state.entrySlotClaiming.add(slot);
    const slotId = entrySlotPeerId(code, slot);
    let peer = null;
    try {
      peer = await createPeer(slotId);
      peer.on('connection', (conn) => setupDiscoveryConn(conn, slotId));
      await waitPeerOpen(peer, 8000);
    } catch (err) {
      try { if (peer) destroyPeer(peer); } catch (e) {}
      state.entrySlotClaiming.delete(slot);
      // unavailable-id = outra pessoa já segura esta alternativa:
      // tenta a próxima; se todas estiverem ocupadas, tento de novo
      // mais tarde (quem segura pode sair e liberar).
      state.entrySlotNextTryAt.set(slot, Date.now()
        + ((err && err.type === 'unavailable-id') ? 60000 : 15000));
      continue;
    }
    state.entrySlotClaiming.delete(slot);
    if (!state.joined || state.leaving || currentCallCode() !== code
        || state.discoveryPeer) {
      try { destroyPeer(peer); } catch (e) {}
      return;
    }
    state.entryPeers.set(slot, peer);
    peer.on('disconnected', () => {
      if (!state.leaving && state.joined) {
        try { peer.reconnect(); } catch (e) { /* outras entradas cobrem */ }
      }
    });
    peer.on('error', () => { /* entrada alternativa é redundância */ });
    return;
  }
}

function scheduleGroupDiscoveryClaim() {
  if (serverModeBlocksP2p()) return;
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (state.discoveryPeer || state.groupClaimTimer || state.groupClaiming) return;
  if (state.isHost && state.myId === hostPeerId(currentCallCode())) return;
  if (state.groupHostId && state.groupHostId !== state.myId) return;
  // Outra pessoa já anunciou que está reabrindo: espero ela terminar
  // (group-host confirma; se ela sumir, o prazo libera a eleição).
  if (state.groupClaimPeerId && state.participants.has(state.groupClaimPeerId)
      && Date.now() - state.groupClaimPeerAt < 90000) return;
  // Eleição determinística e estável: só quem tem o menor id entre quem
  // ficou reivindica de imediato. Os outros só tentam bem depois, se
  // ninguém reabrir — nada de todo mundo brigando pelo mesmo id e
  // repetindo avisos no chat.
  const ids = [state.myId].concat(Array.from(state.participants.keys())).sort();
  const index = Math.max(0, ids.indexOf(state.myId));
  const electionDelay = index === 0 ? 800 : 75000 + index * 30000;
  const backoffDelay = Math.max(0, (state.groupClaimNextTryAt || 0) - Date.now());
  state.groupClaimTimer = setTimeout(() => {
    state.groupClaimTimer = null;
    const someoneIsHost = Array.from(state.participants.values()).some((p) => p.isHost);
    const peerClaiming = state.groupClaimPeerId
      && state.participants.has(state.groupClaimPeerId)
      && Date.now() - state.groupClaimPeerAt < 90000;
    if (!someoneIsHost && !state.groupHostId && !peerClaiming) {
      claimGroupDiscovery(false);
    }
    updateGroupEntryButton();
  }, Math.max(electionDelay, backoffDelay));
}

async function claimGroupDiscovery(manual) {
  if (serverModeBlocksP2p()) {
    if (manual) toast('Modo servidor (LiveKit): a entrada é pelo servidor, sem reabrir entrada P2P.');
    return;
  }
  if (state.entryMode !== 'group' || !state.joined || state.leaving) return;
  if (state.discoveryPeer) {
    if (manual) toast('A entrada da sala já está aberta por você.');
    return;
  }
  if (state.isHost && state.myId === hostPeerId(currentCallCode())) {
    if (manual) toast('A entrada da sala já está aberta.');
    return;
  }
  if (state.groupHostId && state.groupHostId !== state.myId) {
    if (manual) toast('Outra pessoa já reabriu a entrada da sala.');
    updateGroupEntryButton();
    return;
  }
  if (state.groupClaiming) {
    if (manual) toast('Já estou tentando reabrir a entrada da sala…');
    return;
  }
  if (manual) {
    // Botão manual sempre tenta agora, ignorando o backoff silencioso.
    state.groupClaimNextTryAt = 0;
    state.groupClaimBackoffMs = 20000;
  }
  state.groupClaiming = true;
  state.groupClaimAbort = false;
  state.groupDiscoveryState = 'claiming';
  state.groupClaimAttempts = 0;
  state.groupClaimLastError = '';
  state.groupClaimDeadline = Date.now() + 90000;
  announceDiscovery('reopening');
  broadcast({ type: 'group-claiming', claimerId: state.myId });
  updateGroupEntryButton();
  const discoveryId = hostPeerId(currentCallCode());
  try {
    while (state.joined && !state.leaving && state.entryMode === 'group'
        && !state.discoveryPeer && !state.groupClaimAbort) {
      if (state.groupHostId && state.groupHostId !== state.myId) {
        state.groupDiscoveryState = 'other';
        break;
      }
      state.groupClaimAttempts += 1;
      const peer = await createPeer(discoveryId);
      peer.on('connection', (conn) => setupDiscoveryConn(conn, discoveryId));
      try {
        await waitPeerOpen(peer, 8000);
      } catch (err) {
        try { destroyPeer(peer); } catch (e) {}
        state.groupClaimLastError = (err && err.type) || 'erro';
        // unavailable-id aqui costuma ser o registro velho de quem saiu
        // ainda preso no broker: tenta de novo até liberar (ou até outra
        // pessoa anunciar que reabriu, via group-host).
        if (Date.now() >= state.groupClaimDeadline) break;
        // Backoff crescente e silencioso entre tentativas: registro
        // velho no broker libera sozinho, sem spam no chat.
        const retryMs = Math.min(15000,
          state.groupClaimRetryMs * state.groupClaimAttempts);
        const waitUntil = Date.now() + retryMs;
        while (Date.now() < waitUntil && state.joined && !state.leaving
            && !state.groupClaimAbort
            && !(state.groupHostId && state.groupHostId !== state.myId)) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        continue;
      }
      state.discoveryPeer = peer;
      destroyEntrySlots(); // agora seguro a principal; libero a alternativa
      state.isHost = true;
      state.groupHostId = state.myId;
      state.groupDiscoveryState = 'discovery';
      state.groupClaimLastError = '';
      peer.on('disconnected', () => {
        if (!state.leaving && state.joined) {
          try { peer.reconnect(); } catch (e) { /* vigia dos outros cobre */ }
        }
      });
      peer.on('error', (err) => {
        state.groupClaimLastError = (err && err.type) || 'erro';
      });
      state.groupClaimPeerId = null;
      state.groupClaimBackoffMs = 20000;
      state.groupClaimNextTryAt = 0;
      broadcast({ type: 'group-host', hostMainId: state.myId });
      announceDiscovery('open');
      if (manual) toast('Entrada da sala reaberta!');
      break;
    }
  } finally {
    state.groupClaiming = false;
    state.groupClaimAbort = false;
    if (!state.discoveryPeer && state.groupDiscoveryState === 'claiming') {
      state.groupDiscoveryState = state.groupHostId ? 'other' : 'unknown';
      if (state.joined && !state.leaving && state.entryMode === 'group'
          && !state.groupHostId) {
        // Falhou desta vez: um aviso só (transição) e próxima tentativa
        // automática só depois do backoff, em silêncio. Enquanto isso,
        // quem chega ainda pode entrar pelas entradas alternativas de
        // quem está na call, e a sonda de presença também usa elas.
        announceDiscovery('failed');
        state.groupClaimNextTryAt = Date.now() + state.groupClaimBackoffMs;
        state.groupClaimBackoffMs = Math.min(120000,
          state.groupClaimBackoffMs * 2);
        if (manual) toast('Não foi possível reabrir a entrada da sala agora. Tente de novo.');
        scheduleGroupDiscoveryClaim();
      }
    }
    updateGroupEntryButton();
  }
}

function setupDiscoveryConn(conn, entryId) {
  if (isRosterProbeConn(conn)) { setupRosterProbeConn(conn); return; }
  const remoteId = conn.peer;
  let pendingWelcome = null;
  const sendWelcome = (welcome) => {
    if (conn.open) {
      try { conn.send(welcome); return true; } catch (e) { return false; }
    }
    pendingWelcome = welcome;
    return false;
  };
  conn.on('open', () => {
    if (pendingWelcome) {
      const welcome = pendingWelcome;
      pendingWelcome = null;
      try { conn.send(welcome); } catch (e) { /* convidado tenta de novo */ }
    }
  });
  conn.on('error', () => { pendingWelcome = null; });
  conn.on('data', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'roster-probe') { handleRosterProbe(conn, msg); return; }
    if (msg.type !== 'hello') return;
    if (!state.joined || state.leaving) return;
    triggerJoinSlotScan('hello na entrada da sala');
    cleanupSameNameGhosts(msg.name, remoteId, msg);
    checkRemoteVersion(remoteId, msg.appVersion, msg.name,
        { protocol: msg.protocol, platform: msg.platform });
    const wasKnown = state.participants.has(remoteId);
    // Anúncio de entrada só após confirmação: hello que alcança a
    // entrada mas cuja conexão cai em seguida (welcome perdido) não
    // vira "entrou e depois saiu" na tela de quem está dentro.
    if (!wasKnown) deferJoinAnnounce(remoteId, msg.name, { broadcast: true });
    upsertParticipant(remoteId, {
      name: msg.name, muted: msg.muted, sharing: msg.sharing,
      shareSessionId: msg.shareSessionId || null, stateSeq: msg.stateSeq,
      profileHash: msg.profileHash, handle: msg.handle,
      status: msg.status, accent: msg.accent, appVersion: msg.appVersion,
      hostOnline: msg.hostOnline, personId: msg.personId, sessionId: msg.sessionId
    });
    touchParticipant(remoteId);
    sendWelcome(welcomePayload(
      remoteId, entryId || hostPeerId(currentCallCode()), true));
    if (msg.sharing) {
      ensurePendingRemoteShare(remoteId, msg.name, msg.shareSessionId || null);
      maybePullScreen(remoteId);
    }
    maybeCallVoice(remoteId);
    // Garante canal de dados direto com quem reentrou (chat/presença/leave),
    // sem depender só da conexão que ele abre comigo pelo welcome.
    // Eu inicio: se o sentido dele para mim é o que falha, o meu para
    // ele pode fechar (mesma ideia da entrada reversa).
    setTimeout(() => {
      if (state.joined && !state.leaving && state.participants.has(remoteId)) {
        connectDataTo(remoteId, { reverseJoin: true });
      }
    }, 300);
    if (state.sharing && state.screenStream) {
      setTimeout(() => {
        if (state.sharing && state.screenStream && state.participants.has(remoteId)) {
          announceShareStart(remoteId);
          maybeProactivePush(remoteId);
        }
      }, 1200);
    }
  });
}

function scheduleAutoRejoin(reason) {
  if (!state.joined || state.leaving || state.autoRejoining) return;
  if (state.autoRejoinTimer) return;
  const code = state.roomCode || state.wasInCallCode;
  if (!code) return;
  addLogMessage('Conexao voltou apos queda; conferindo a call e '
    + 'reentrando sozinho se precisar (' + reason + ').', false);
  state.autoRejoinTimer = setTimeout(() => {
    state.autoRejoinTimer = null;
    if (!state.joined || state.leaving || state.autoRejoining) return;
    const peerDead = !state.peer || state.peer.destroyed
      || state.peer.disconnected;
    const dropAt = state.netDroppedAt || 0;
    const anyoneAlive = Array.from(state.participants.values())
      .some((p) => (p.lastSeenAt || 0) > dropAt
        && Date.now() - (p.lastSeenAt || 0) < PARTICIPANT_STALE_MS);
    if (!peerDead && anyoneAlive) {
      state.netDroppedAt = 0;
      showBanner('');
      return;
    }
    // Estava na call, internet caiu e voltou: sai da sessao morta e
    // entra de novo na mesma sala sem a pessoa precisar clicar.
    state.autoRejoining = true;
    const group = currentCallGroup()
      || loadGroups().find((g) => g.code === code)
      || { name: SALA_GERAL_NAME, code };
    addLogMessage('Reentrando automaticamente na Sala Geral apos '
      + 'a queda de conexao…', false);
    leaveCall();
    setTimeout(() => {
      state.autoRejoining = false;
      state.netDroppedAt = 0;
      enterGroup(group);
    }, 900);
  }, 3000);
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('offline', () => {
    if (state.joined) {
      state.netDroppedAt = Date.now();
      showBanner('Sua internet caiu. Quando voltar, o Call do Rato '
        + 'reentra na call sozinho.');
    }
  });
  window.addEventListener('online', () => {
    if (state.joined && state.netDroppedAt) scheduleAutoRejoin('internet voltou');
  });
}

function leaveCall(opts) {
  if (state.leaving) return;
  teardownShareAudioDuck();
  if (!(opts && opts.takeover)) state.callTransferredNotice = '';
  state.ownCallClaim = null;
  state.lkPendingVoice.clear();
  if (!state.autoRejoining) state.wasInCallCode = '';
  if (state.cssFullscreenOwnerId) exitCssFullscreen();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  // Som da minha saída, antes de desmontar tudo (sem atrasar a saída:
  // a espera de 600ms abaixo já existia para a mensagem de leave).
  if (state.joined) playCallSound('leave');
  state.leaving = true;
  state.leaveGeneration += 1;
  state.lkEntrySeq += 1;
  try {
    if (state.sharing) announceShareStop(state.shareSessionId);
    broadcast({ type: 'leave' });
  } catch (e) {}
  // Presença própria some NA HORA (não depois dos 600ms de limpeza):
  // foto/nome fora do canal de voz ao sair e durante a reconexão;
  // só volta quando a nova entrada é confirmada (finishJoin).
  state.joined = false;
  state.enteringGroupCode = '';
  state.lkFallbackArmed = false;
  scrubSelfFromPresence();
  destroyEntryPrewarm('saiu da call');
  destroyEntryReusePeer();
  renderParticipants();
  updateControls();
  if (state.transportMode === 'livekit' && state.lkRoom) {
    try { state.lkRoom.disconnect(); } catch (e) {}
  }
  // Pequena espera para a mensagem de saída chegar antes de fechar tudo.
  setTimeout(() => {
    if (state.screenStream) {
      for (const track of state.screenStream.getTracks()) { try { track.stop(); } catch (e) {} }
    }
    stopStreamTracks(state.micStream);
    if (state.micRawStream && state.micRawStream !== state.micStream) {
      stopStreamTracks(state.micRawStream);
    }
    closeAllCallConns();
    if (state.peer) { destroyPeer(state.peer); }
    if (state.discoveryPeer) { destroyPeer(state.discoveryPeer); }
    destroyEntrySlots();
    destroyReverseJoin();
    destroyEntryReusePeer();
    if (state.joinSlotScanTimer) {
      clearTimeout(state.joinSlotScanTimer);
      state.joinSlotScanTimer = null;
    }
    state.joinSlotScanning = false;
    if (state.entryStatusTimer) {
      clearInterval(state.entryStatusTimer);
      state.entryStatusTimer = null;
    }
    if (state.entryRace) state.entryRace.cancelled = true;
    state.entryRace = null;
    if (state.groupClaimTimer) {
      clearTimeout(state.groupClaimTimer);
      state.groupClaimTimer = null;
    }
    // Reinicia o estado para poder criar/entrar em outra sala sem fechar o programa.
    state.peer = null;
    state.discoveryPeer = null;
    state.discoveryConnId = null;
    state.groupHostId = null;
    state.groupClaiming = false;
    state.groupDiscoveryState = 'none';
    state.groupClaimAttempts = 0;
    state.groupClaimLastError = '';
    state.myId = null;
    state.isHost = false;
    state.entryMode = 'room';
    state.groupName = '';
    state.roomCode = '';
    state.callCode = '';
    state.voiceChannelId = 'geral';
    state.voiceChannelName = 'Geral';
    state.hostId = null;
    state.joined = false;
    state.leaving = false;
    state.hostOnlineActive = false;
    notifyHostModeToMain(false);
    state.micStream = null;
    state.micRawStream = null;
    clearMicProcessingState();
    state.micForceRaw = false;
    state.micLevel = 0;
    state.micRawLevel = 0;
    state.micRawAnalyser = null;
    state.screenStream = null;
    state.muted = false;
    state.manualMuted = false;
    state.pttHeld = false;
    state.deafened = false;
    state.sharing = false;
    state.shareSessionId = null;
    state.shareSourceKind = '';
    if (state.localShareMutedTimer) {
      clearTimeout(state.localShareMutedTimer);
      state.localShareMutedTimer = null;
    }
    state.participants.clear();
    state.groupIdentityRequests.clear();
    state.versionWarned.clear();
    state.soundPresence.clear();
    state.ownJoinSoundPlayed = false;
    state.dataConns.clear();
    state.voiceCalls.clear();
    state.screenOutCalls.clear();
    state.screenInCalls.clear();
    state.screenOutAttempts.clear();
    for (const info of state.screenInInfo.values()) clearScreenInTimers(info);
    state.screenInInfo.clear();
    state.suppressedShares.clear();
    state.shares.clear();
  state.watchingShareIds.clear();
    state.focusedShareId = null;
    state.analysers.clear();
    for (const remoteId of Array.from(state.voiceTimers.keys())) clearVoiceTimers(remoteId);
    state.voiceTimers.clear();
    state.voiceInfo.clear();
    state.voiceRetries.clear();
    state.voiceStatusAnnounced.clear();
    state.remoteAudioLevel.clear();
    state.joinAttempt = 0;
    state.joinSettled = false;
    lkResetState();
    $('audio-sink').textContent = '';
    $('chat-messages').textContent = '';
    renderTextChannel();
    renderGroups();
    renderParticipants();
    renderStage();
    updateControls();
    showBanner('');
    showStartStatus(state.callTransferredNotice || '');
    showStartError('');
    setStartBusy(false);
    // Fora da call, continua mostrando quem ficou lá dentro: sonda o
    // grupo selecionado (dá um instante para quem ficou reabrir a
    // entrada, se quem saiu era quem segurava ela).
    const groupAfterLeave = selectedGroup();
    if (groupAfterLeave) {
      schedulePresenceProbe(groupAfterLeave, 900, { resetStreak: true });
    }
    scheduleLiveKitLobby(900);
    addLogMessage('Você saiu da call.', false);
    if (state.pendingChannelSwitch) {
      const pending = state.pendingChannelSwitch;
      state.pendingChannelSwitch = null;
      const fresh = loadGroups().find((g) => g.code === pending.groupCode);
      if (fresh) setTimeout(() => enterGroup(fresh, pending.channelId), 350);
    } else if (state.pendingEnterAfterLeave) {
      const pendingGroup = state.pendingEnterAfterLeave;
      state.pendingEnterAfterLeave = null;
      setTimeout(() => enterGroup(pendingGroup), 150);
    } else if (state.hostKeepOnlineCode) {
      scheduleHostModeRetry('saiu da call com manter online ligado');
    }
  }, 600);
}


/* ---------------- diagnóstico copiável (sem IPs nem credenciais) ---------------- */

async function voiceStatsSummary(call) {
  const out = {
    candidateLocal: '?', candidateRemote: '?',
    bytesReceived: null, bytesSent: null,
    packetsReceived: null, audioLevel: null,
    packetsSent: null, outboundLevel: null
  };
  const pc = call && call.peerConnection;
  if (!pc || typeof pc.getStats !== 'function') return out;
  try {
    const stats = await pc.getStats();
    const byId = new Map();
    stats.forEach((r) => byId.set(r.id, r));
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
        const local = byId.get(r.localCandidateId);
        const remote = byId.get(r.remoteCandidateId);
        if (local && local.candidateType) out.candidateLocal = local.candidateType;
        if (remote && remote.candidateType) out.candidateRemote = remote.candidateType;
      }
      if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
        if (typeof r.bytesReceived === 'number') out.bytesReceived = r.bytesReceived;
        if (typeof r.packetsReceived === 'number') out.packetsReceived = r.packetsReceived;
        if (typeof r.audioLevel === 'number') out.audioLevel = r.audioLevel;
      }
      if (r.type === 'outbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
        if (typeof r.bytesSent === 'number') out.bytesSent = r.bytesSent;
        if (typeof r.packetsSent === 'number') out.packetsSent = r.packetsSent;
        if (typeof r.audioLevel === 'number') out.outboundLevel = r.audioLevel;
      }
    });
  } catch (e) { /* diagnóstico parcial ainda ajuda */ }
  return out;
}

async function screenStatsSummary(call) {
  const out = {
    candidateLocal: '?', candidateRemote: '?',
    bytesReceived: null, bytesSent: null,
    framesDecoded: null, framesEncoded: null,
    frameWidth: null, frameHeight: null, packetsReceived: null
  };
  const pc = call && call.peerConnection;
  if (!pc || typeof pc.getStats !== 'function') return out;
  try {
    const stats = await pc.getStats();
    const byId = new Map();
    stats.forEach((r) => byId.set(r.id, r));
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
        const local = byId.get(r.localCandidateId);
        const remote = byId.get(r.remoteCandidateId);
        if (local && local.candidateType) out.candidateLocal = local.candidateType;
        if (remote && remote.candidateType) out.candidateRemote = remote.candidateType;
      }
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
        if (typeof r.bytesReceived === 'number') out.bytesReceived = r.bytesReceived;
        if (typeof r.framesDecoded === 'number') out.framesDecoded = r.framesDecoded;
        if (typeof r.frameWidth === 'number') out.frameWidth = r.frameWidth;
        if (typeof r.frameHeight === 'number') out.frameHeight = r.frameHeight;
        if (typeof r.packetsReceived === 'number') out.packetsReceived = r.packetsReceived;
      }
      if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
        if (typeof r.bytesSent === 'number') out.bytesSent = r.bytesSent;
        if (typeof r.framesEncoded === 'number') out.framesEncoded = r.framesEncoded;
        if (typeof r.frameWidth === 'number') out.frameWidth = r.frameWidth;
        if (typeof r.frameHeight === 'number') out.frameHeight = r.frameHeight;
      }
    });
  } catch (e) { /* diagnóstico parcial ainda ajuda */ }
  return out;
}

async function buildDiagnosticsText() {
  const lines = [];
  lines.push('Diagnóstico do Call do Rato');
  lines.push('Versão do programa: ' + (state.appVersion || '1.7.42'));
  lines.push('Modo de conexão: ' + (state.transportMode === 'livekit'
    ? 'servidor (LiveKit)'
    : 'direto ponto a ponto (P2P/PeerJS)')
    + '; servidor neste PC: ' + liveKitConfigReasonText()
    + '; fallback P2P nesta entrada: ' + state.lkFallbackCount);
  lines.push('Transferencia de call: conta logada='
    + (ownAccountKey() ? 'sim' : 'nao')
    + ', claim ativo=' + (ownCallClaimPayload() ? 'sim' : 'nao')
    + ', transferencias recebidas=' + state.callTakeoverCount
    + (state.lastCallTakeoverAt
      ? ' (ultima ' + new Date(state.lastCallTakeoverAt).toISOString() + ')'
      : ''));
  lines.push('Peers P2P: vivos agora ' + livePeerCount()
    + ' (teto ' + MAX_LIVE_PEERS + '), conexões ' + liveConnCount()
    + ', criados ' + state.peerStats.created
    + ', destruídos ' + state.peerStats.destroyed
    + ', pico ' + state.peerStats.peak
    + ', recusados ' + state.peerStats.refused);
  if (state.entryMode === 'group') {
    const code = state.roomCode || '';
    const masked = code.length >= 4
      ? code.slice(0, 2) + '******' + code.slice(-2) : '(sem código)';
    lines.push('Entrada: Sala Geral única "' + (state.groupName || '') + '" (código ' + masked + ')');
    const diagGroup = currentCallGroup();
    if (diagGroup) {
      const identity = groupIdentityPayload(diagGroup);
      lines.push('Identidade da sala: nome="' + identity.name + '", fonte='
        + groupIdentitySourceLabel(diagGroup)
        + ', hash=' + identity.hash
        + ', atualizada=' + (identity.updatedAt
          ? new Date(identity.updatedAt).toISOString() : 'nunca (placeholder)')
        + ', foto=' + (identity.icon ? 'sim' : 'não')
        + ', banner=' + (identity.banner ? 'sim' : 'não'));
      lines.push('Impressão digital da sala: ' + groupCodeFingerprint(state.roomCode)
        + ' (compare com a da outra pessoa: igual = mesmo código e mesma '
        + 'entrada; diferente = códigos diferentes)');
      lines.push('Canal de voz atual: ' + state.voiceChannelName
        + ' (' + state.voiceChannelId + '), canais da sala=['
        + groupVoiceChannels(diagGroup)
          .map((c) => c.name + ':' + c.id).join(', ') + ']'
        + ', impressão do canal='
        + groupCodeFingerprint(currentCallCode()));
      lines.push('Entrada na sala: ciclos=' + (state.groupJoinCycles || 0)
        + ', último erro=' + (state.groupJoinLastError || 'nenhum')
        + ', tentativas=[' + (state.groupEntryLog || []).join('; ') + ']');
      const entryPref = entryPathPref(state.roomCode, state.voiceChannelId);
      lines.push('Entrada rápida: caminho vencedor='
        + (state.entryWinningPath
          ? entryPathLabel(state.entryWinningPath) : 'nenhum nesta sessão')
        + ', caminho lembrado=' + (entryPref
          ? entryPathLabel(entryPref.path) + ' (' + entryPref.ms + 'ms)'
          : 'nenhum')
        + ', tempos por caminho=[' + (state.entryTimings || [])
          .map((t) => entryPathLabel(t.path) + ' ' + t.result
            + ' ' + t.ms + 'ms').join('; ') + ']'
        + ', pré-aquecimento=' + (state.entryPrewarm
          ? 'ativo' : 'inativo')
        + ', próxima varredura de slots=' + (state.joinSlotNextScanAt
          && state.joinSlotNextScanAt > Date.now()
          ? 'em ' + Math.round((state.joinSlotNextScanAt - Date.now()) / 1000) + 's'
          : 'imediata/nenhuma')
        + ', varreduras ociosas seguidas=' + state.joinSlotIdleScans
        + ', ciclo atual=' + (state.entryCycle || 0)
        + ', próxima tentativa automática=' + (state.entryNextRetryAt
          && state.entryNextRetryAt > Date.now()
          ? 'em ' + Math.round((state.entryNextRetryAt - Date.now()) / 1000) + 's'
          : 'nenhuma aguardando'));
      lines.push('Saúde dos registros de entrada: principal='
        + peerHealthLabel(state.discoveryPeer
          || (state.isHost && state.myId === hostPeerId(currentCallCode())
            ? state.peer : null))
        + ', meu peer=' + peerHealthLabel(state.peer)
        + ', alternativas=[' + (state.entryPeers.size
          ? Array.from(state.entryPeers.entries())
            .map(([slot, peer]) => 'e' + slot + '=' + peerHealthLabel(peer))
            .join(', ')
          : 'nenhuma') + ']'
        + ', varreduras de slots feitas=' + state.joinSlotScanCount
        + ', última varredura levou=' + state.joinSlotLastScanMs + 'ms'
        + ', versões diferentes detectadas=['
        + Array.from(state.versionWarned).join(', ') + ']');
      lines.push('Linha do tempo da entrada (compare os horários com '
        + 'o diagnóstico da outra pessoa): ['
        + (state.entryTimeline || []).join(' | ') + ']');
      lines.push('Entradas alternativas da sala que eu seguro: '
        + (state.entryPeers.size
          ? Array.from(state.entryPeers.keys())
            .map((slot) => 'alternativa ' + slot).join(', ')
          : 'nenhuma')
        + ' (sem limite de pessoas na sala; alternativas são só '
        + 'redundância para quem chega pelo convite)');
      lines.push('Entrada reversa: '
        + (state.reverseJoin
          ? 'aguardando no slot j' + state.reverseJoin.slot
            + ' há ' + Math.round((Date.now() - state.reverseJoin.startedAt) / 1000)
            + 's, ofertas recebidas=' + (state.reverseJoin.offers || 0)
            + ', renovações da espera=' + (state.reverseJoin.renewals || 0)
            + ', oferta aceita=' + (state.reverseJoin.acceptedFrom ? 'sim' : 'não')
            + (state.reverseJoin.log.length
              ? ', registro=[' + state.reverseJoin.log.join('; ') + ']' : '')
          : 'não aguardando')
        + ', entradas reversas iniciadas por mim=' + state.joinSlotServedCount
        + ', última varredura de slots=' + (state.joinSlotLastScanAt
          ? new Date(state.joinSlotLastScanAt).toISOString() : 'nunca')
        + (state.joinSlotScanLog.length
          ? ' [' + state.joinSlotScanLog.join('; ') + ']' : '')
        + ', anúncios de entrada aguardando confirmação='
        + state.pendingJoinAnnounce.size);
      if (diagGroup.pendingInvite) {
        lines.push('Convite pendente: entrada ainda não confirmou, motivo='
          + (diagGroup.pendingError || 'nenhum')
          + ' (' + pendingInviteReason(diagGroup) + ')');
      }
    }
  } else {
    lines.push('Entrada: código avulso de sala');
    lines.push('Sala: (código oculto no diagnóstico)');
  }
  lines.push('Papel: ' + (state.discoveryPeer
    ? 'reabriu a entrada da sala (descoberta)'
    : state.isHost ? 'abriu a call' : 'entrou na call'));
  lines.push('Participantes na sala: ' + (state.participants.size + 1));
  if (state.entryMode === 'group') {
    lines.push('Entrada da sala: estado=' + (state.groupDiscoveryState || 'unknown')
      + ', quem segura a entrada=' + (state.discoveryPeer
        ? 'eu (descoberta)'
        : (state.isHost && state.myId === hostPeerId(currentCallCode()))
          ? 'eu (abri a call)'
          : state.groupHostId ? 'outra pessoa' : 'ninguém confirmado')
      + ', tentativas de reivindicar=' + (state.groupClaimAttempts || 0)
      + ', aviso de entrada=' + (state.discoveryNotice || 'nenhum')
      + ', próxima tentativa automática=' + (state.groupClaimNextTryAt
        && state.groupClaimNextTryAt > Date.now()
        ? 'em ' + Math.round((state.groupClaimNextTryAt - Date.now()) / 1000) + 's'
        : 'sem espera')
      + ', outra pessoa reabrindo=' + (state.groupClaimPeerId ? 'sim' : 'não')
      + (state.groupClaimLastError
        ? ', último erro=' + state.groupClaimLastError : ''));
  }
  const probeGroup = selectedGroup();
  if (probeGroup) {
    for (const channel of groupVoiceChannels(probeGroup)) {
      const probe = presenceProbeState(
        presenceProbeKey(probeGroup.code, channel.id));
      lines.push('Presença fora da call (sonda) canal ' + channel.name
        + ': estado=' + probe.status
        + ', pessoas na última lista=' + probe.roster.length
        + ', última verificação=' + (probe.checkedAt
          ? new Date(probe.checkedAt).toISOString() : 'nunca')
        + ', última lista confirmada=' + (probe.lastSuccessAt
          ? new Date(probe.lastSuccessAt).toISOString() : 'nenhuma')
        + (probe.error ? ', último erro=' + probe.error : '')
        + (probe.reverse ? ', sonda reversa=' + probe.reverse : '')
        + ', impressão digital='
        + groupCodeFingerprint(effectiveCallCode(probeGroup.code, channel.id))
        + ' (código mascarado)');
    }
  }
  lines.push('Sondas de presença respondidas por mim: '
    + state.presenceServedCount
    + (state.presenceServedAt
      ? ', última em ' + new Date(state.presenceServedAt).toISOString()
      : ''));
  const micTrack = state.micStream ? state.micStream.getAudioTracks()[0] : null;
  const micRawTrack = state.micRawStream
    ? state.micRawStream.getAudioTracks()[0] : null;
  const micSettings = micRawTrack && micRawTrack.getSettings
    ? micRawTrack.getSettings() : {};
  lines.push('Microfone: ' + (state.micDeviceLabel
    || (micRawTrack && micRawTrack.label) || '(padrão do Windows)')
    + ', dispositivo selecionado=' + micDeviceHash(state.micDeviceId)
    + ', dispositivo da captura=' + micDeviceHash(micSettings.deviceId));
  lines.push('  envio do microfone: modo='
    + (state.micProcessed ? 'processado (WebAudio)' : 'trilha crua direta')
    + ', supressao=' + state.micNoiseModeActive
    + '/' + loadSettings().noiseMode + '-' + loadSettings().noiseIntensity
    + (state.micNoiseFallbackReason
      ? ' (fallback: ' + state.micNoiseFallbackReason + ')' : '')
    + ', ganho automatico=' + (loadSettings().autoGainControl ? 'sim' : 'não')
    + ', contexto de áudio=' + (state.micAudioCtx
      ? state.micAudioCtx.state + '@' + state.micAudioCtx.sampleRate + 'Hz'
      : '(nenhum)')
    + ', volume=' + Math.round(loadSettings().micVolume * 100) + '%'
    + ', ganho efetivo=' + (state.micProcessed
      ? micEffectiveGain().toFixed(2) + 'x ganho+soft-clip (sem compressor)' : 'cru')
    + ', latencia do contexto=' + (state.micAudioCtx
      ? Math.round(((state.micAudioCtx.baseLatency || 0)
        + (state.micAudioCtx.outputLatency || 0)) * 1000) + 'ms' : '(nenhum)')
    + ', nível cru=' + state.micRawLevel.toFixed(3)
    + ', nível enviado=' + state.micLevel.toFixed(3)
    + ', recuperações na última hora=' + state.micRecoveries.length
    + (state.micLastSwitchAt
      ? ', última troca=' + new Date(state.micLastSwitchAt).toISOString()
        + ' (' + state.micLastSwitchReason + ')' : ''));
  if (micRawTrack) {
    lines.push('  trilha crua do microfone: ativa=' + micRawTrack.enabled
      + ', silenciada pelo sistema=' + micRawTrack.muted
      + ', estado=' + micRawTrack.readyState
      + ', id=' + (micRawTrack.id || '?'));
  } else {
    lines.push('  trilha crua do microfone: (nenhuma)');
  }
  if (micTrack) {
    lines.push('  trilha ENVIADA do microfone: ativa=' + micTrack.enabled
      + ', silenciada pelo sistema=' + micTrack.muted
      + ', estado=' + micTrack.readyState
      + ', id=' + (micTrack.id || '?')
      + ', mesma da crua=' + (micTrack === micRawTrack ? 'sim' : 'não'));
  } else {
    lines.push('  trilha ENVIADA do microfone: (nenhuma)');
  }
  if (state.transportMode === 'livekit' || state.lkMicPublication) {
    const pubTrack = lkPublishedMicTrack(state.lkMicPublication);
    lines.push('  publicacao LiveKit do microfone: mutada='
      + (state.lkMicPublication ? !!state.lkMicPublication.isMuted : '(sem publicacao)')
      + ', trilha publicada=' + (pubTrack ? pubTrack.id : '(nenhuma)')
      + ', mesma da enviada=' + (pubTrack && micTrack && pubTrack === micTrack ? 'sim' : 'não')
      + ', ativa=' + (pubTrack ? pubTrack.enabled : '(nenhuma)')
      + ', estado=' + (pubTrack ? pubTrack.readyState : '(nenhuma)')
      + ', pacotes enviados=' + state.lkMicStats.packetsSent
      + ', bytes enviados=' + state.lkMicStats.bytesSent
      + ', nivel enviado servidor=' + state.lkMicStats.audioLevel
      + (state.lkMicPublishError
        ? ', erro=' + state.lkMicPublishError : ''));
    const tr = state.lkTransport;
    lines.push('  transporte LiveKit: candidato local='
      + (tr ? tr.localType : '?')
      + ', protocolo=' + (tr ? tr.protocol : '?')
      + (tr && tr.relayProtocol ? ', relay=' + tr.relayProtocol : '')
      + ', jitter buffer voz=' + (tr && tr.jitterBufferMs !== null
        && tr.jitterBufferMs !== undefined ? tr.jitterBufferMs + 'ms' : '?')
      + ', tempo de entrada=' + (state.lkEntryMs !== null
        && state.lkEntryMs !== undefined ? state.lkEntryMs + 'ms' : '?'));
  }
  lines.push('Meu microfone silenciado: ' + (state.muted ? 'sim' : 'não'));
  lines.push('Ouvir silenciado (deafen): ' + (state.deafened ? 'sim' : 'não'));
  lines.push('Sons de entrar/sair da call: '
    + (loadSettings().callSounds === false ? 'desligados' : 'ligados')
    + ', volume=' + Math.round(loadSettings().callSoundVolume * 100) + '%');
  if (state.sharing && state.screenStream) {
    const vt = state.screenStream.getVideoTracks()[0];
    const settings = vt && vt.getSettings ? vt.getSettings() : {};
    lines.push('Transmitindo minha tela: sim'
      + (settings.width ? ' (' + settings.width + 'x' + settings.height + ')' : '')
      + ', fonte=' + (state.shareSourceKind === 'window' ? 'janela'
        : state.shareSourceKind === 'screen' ? 'tela inteira' : '?')
      + (vt ? ', trilha: estado=' + vt.readyState
        + ', silenciada pelo sistema=' + vt.muted
        + ', ativa=' + vt.enabled : ''));
  } else {
    lines.push('Transmitindo minha tela: não');
  }
  const receivedShares = Array.from(state.shares.entries())
    .filter((entry) => !entry[1].local)
    .map((entry) => entry[1].name);
  lines.push('Telas recebidas: ' + (receivedShares.length ? receivedShares.join(', ') : 'nenhuma')
    + ', abrir transmissão automaticamente='
    + (loadSettings().autoOpenShare ? 'sim' : 'não (clique para assistir)')
    + ', assistindo agora=' + state.watchingShareIds.size);
  lines.push('Qualidade da transmissão: modo=' + screenQualityMode()
    + ', efetiva=' + effectiveScreenQualityProfile().label
    + ' (teto ' + Math.round(effectiveScreenQualityProfile().maxBitrate / 1000)
    + ' kbps, ' + effectiveScreenQualityProfile().maxFramerate + ' fps)'
    + ', nível automático=' + state.screenQualityLevel);
  const hostGroup = hostModeGroup();
  lines.push('Manter sala online: '
    + (hostGroup
      ? 'ligado para a sala "' + hostGroup.name + '", ativo agora='
        + (state.hostOnlineActive ? 'sim (mutado no canal Geral)' : 'não')
        + ', tentativas de retorno=' + state.hostOnlineAttempts
        + ' (online enquanto este PC estiver ligado com o Call do Rato aberto)'
      : 'desligado')
    + ', iniciar com o Windows='
    + (loadSettings().autoStart ? 'ligado' : 'desligado'));
  lines.push('Sessao atual: ' + (state.mySessionId ? 'nova nesta entrada' : '?')
    + ', substituicoes de fantasma da mesma pessoa=' + state.sessionTakeovers
    + ', fantasmas removidos=' + state.ghostEvictions.length
    + (state.ghostEvictions.length
      ? ' (ultimo: ' + state.ghostEvictions[state.ghostEvictions.length - 1].name
        + ' — ' + state.ghostEvictions[state.ghostEvictions.length - 1].reason + ')'
      : '')
    + ', queda de internet pendente=' + (state.netDroppedAt ? 'sim' : 'não'));
  lines.push('Tela cheia da transmissão: modo=' + (state.fullscreenMode || 'nenhum')
    + ', elemento nativo=' + (document.fullscreenElement ? 'sim' : 'não')
    + (state.fullscreenLastError ? ', último erro=' + state.fullscreenLastError : ''));
  lines.push('');
  if (state.participants.size === 0) {
    lines.push('Nenhuma outra pessoa na sala.');
  }
  for (const [remoteId, p] of state.participants) {
    const info = state.voiceInfo.get(remoteId) || {};
    const call = state.voiceCalls.get(remoteId);
    const pc = call && call.peerConnection;
    const stats = await voiceStatsSummary(call);
    const dc = state.dataConns.get(remoteId);
    lines.push('Pessoa: ' + p.name
      + (p.inCall === false ? ' (na sala, fora da call)' : ' (na call)')
      + ' (versão do Call do Rato dela: ' + (p.appVersion || 'desconhecida') + ')');
    lines.push('  conexão de dados (presença/chat): ' + (dc ? (dc.open ? 'aberta' : 'não aberta') : 'nenhuma')
      + ', último sinal há ' + (p.lastSeenAt
        ? Math.max(0, Math.round((Date.now() - p.lastSeenAt) / 1000)) + 's' : '?'));
    const pref = getInitiatorPref(remoteId);
    lines.push('  voz: status=' + (info.status || 'sem chamada')
      + ', tentativas=' + (info.totalAttempts || 0)
      + ', quem iniciou=' + (info.initiator === 'me' ? 'eu' : info.initiator === 'remote' ? 'a outra pessoa' : '?')
      + ', stream recebido=' + (info.streamReceived ? 'sim' : 'não')
      + (info.lastReason ? ', último motivo de falha=' + info.lastReason : '')
      + ', iniciador lembrado=' + (pref && (pref.voiceInitiator || pref.initiator)
        ? ((pref.voiceInitiator || pref.initiator) === 'me' ? 'eu' : 'a outra pessoa')
        : 'nenhum'));
    const quality = state.connectionQuality.get(remoteId) || {};
    lines.push('  qualidade da conexão: ' + (quality.label || 'sem medição')
      + (quality.rttMs !== null && quality.rttMs !== undefined
        ? ', ping=' + quality.rttMs + 'ms' : '')
      + (quality.jitterMs !== null && quality.jitterMs !== undefined
        ? ', jitter=' + quality.jitterMs + 'ms' : '')
      + (quality.lossPct !== null && quality.lossPct !== undefined
        ? ', perda=' + quality.lossPct + '%' : '')
      + ', reconexões de voz=' + (info.reconnects || 0)
      + ', online segurando a sala=' + (p.hostOnline ? 'sim' : 'não'));
    lines.push('  voz ICE: ' + (pc ? pc.iceConnectionState : '(sem chamada)')
      + ' / conexão: ' + (pc ? pc.connectionState : '(sem chamada)')
      + ' / caminho: ' + stats.candidateLocal + ' -> ' + stats.candidateRemote);
    lines.push('  áudio recebido: bytes=' + (stats.bytesReceived === null ? '?' : stats.bytesReceived)
      + ', pacotes=' + (stats.packetsReceived === null ? '?' : stats.packetsReceived)
      + ', nível=' + (stats.audioLevel === null ? '?' : stats.audioLevel.toFixed(3))
      + ' | áudio enviado: bytes=' + (stats.bytesSent === null ? '?' : stats.bytesSent)
      + ', pacotes=' + (stats.packetsSent === null ? '?' : stats.packetsSent)
      + ', nível=' + (stats.outboundLevel === null ? '?' : stats.outboundLevel.toFixed(3))
      + ', sender=' + (info.senderTrackState || '?')
      + ' id=' + (info.senderTrackId || '?'));
    lines.push('  microfone dela silenciado: ' + (p.muted ? 'sim' : 'não')
      + ' | transmitindo tela: ' + (p.sharing ? 'sim' : 'não'));
    // Tela dela chegando aqui (sentido dela -> eu): frames/bytes/track
    // mostram se a mídia realmente entregou imagem ou ficou preta.
    const share = state.shares.get(remoteId);
    const inInfo = state.screenInInfo.get(remoteId);
    const screenInCall = state.screenInCalls.get(remoteId);
    const screenInPc = screenInCall && screenInCall.peerConnection;
    const inStats = await screenStatsSummary(screenInCall);
    if (share && !share.local) {
      const track = share.stream && share.stream.getVideoTracks
        ? share.stream.getVideoTracks()[0] : null;
      const tile = document.querySelector(
        '.share-tile[data-owner-id="' + CSS.escape(remoteId) + '"]');
      const video = tile ? tile.querySelector('video') : null;
      const ageSec = Math.max(0, Math.round((Date.now() - share.startedAt) / 1000));
      lines.push('  tela dela aqui: tile=sim, idade=' + ageSec + 's'
        + ', stream recebido=' + (share.stream ? 'sim' : 'não')
        + ', frames vistos=' + (share.framesSeen ? 'sim' : 'não')
        + ', aviso no tile=' + (share.overlay || 'nenhum')
        + ', resolução do vídeo=' + (video && video.videoWidth
          ? video.videoWidth + 'x' + video.videoHeight : '0x0')
        + ', readyState do vídeo=' + (video ? video.readyState : '?')
        + ', vídeo pausado=' + (video ? video.paused : '?'));
      lines.push('    trilha de vídeo dela: ' + (track
        ? 'estado=' + track.readyState + ', silenciada pelo sistema=' + track.muted
          + ', ativa=' + track.enabled
        : '(nenhuma)')
        + ' | framesDecoded=' + (inStats.framesDecoded === null
          ? (share.framesDecoded === null ? '?' : share.framesDecoded) : inStats.framesDecoded)
        + ', bytes recebidos=' + (inStats.bytesReceived === null
          ? (share.bytesReceived === null ? '?' : share.bytesReceived) : inStats.bytesReceived)
        + ', pacotes=' + (inStats.packetsReceived === null ? '?' : inStats.packetsReceived));
    } else {
      lines.push('  tela dela aqui: tile=não'
        + (p.sharing ? ' (ela diz que está transmitindo, mas nenhum tile/stream chegou aqui)' : ''));
    }
    lines.push('    tela dela modo preferido=' + (inInfo && inInfo.preferredMode
        ? inInfo.preferredMode : (pref && pref.screenMode ? pref.screenMode : 'nenhum'))
      + ', sequência tentada=' + formatScreenAttemptLog(inInfo && inInfo.attemptLog));
    lines.push('    tela dela modo=' + (inInfo && inInfo.mode ? inInfo.mode : '(nenhum)')
      + ', quem iniciou=' + (inInfo && inInfo.initiator === 'me' ? 'eu (pull)'
        : inInfo && inInfo.initiator === 'remote' ? 'a outra pessoa (push)' : '?')
      + ', tentativas pull=' + (inInfo ? inInfo.pullAttempts : 0)
      + ' push=' + (inInfo ? inInfo.pushAttempts : 0)
      + ', fase=' + (inInfo ? inInfo.phase : 'idle')
      + (inInfo && inInfo.lastReason ? ', último motivo=' + inInfo.lastReason : '')
      + ', chamada agora=' + (screenInCall ? 'sim' : 'não'));
    lines.push('    tela dela ICE: ' + (screenInPc ? screenInPc.iceConnectionState : '(sem chamada)')
      + ' / conexão: ' + (screenInPc ? screenInPc.connectionState : '(sem chamada)')
      + ' / caminho: ' + inStats.candidateLocal + ' -> ' + inStats.candidateRemote);
    // Minha tela indo para ela (sentido eu -> ela), se eu estiver transmitindo.
    if (state.sharing) {
      const screenOutCall = state.screenOutCalls.get(remoteId);
      const screenOutPc = screenOutCall && screenOutCall.peerConnection;
      const outStats = await screenStatsSummary(screenOutCall);
      const attempts = state.screenOutAttempts.get(remoteId);
      const outQuality = state.screenOutStats.get(remoteId) || {};
      lines.push('  minha tela qualidade: modo=' + screenQualityMode()
        + ', efetiva=' + effectiveScreenQualityProfile().label
        + ', bitrate medido=' + (outQuality.bitrateKbps
          ? Math.round(outQuality.bitrateKbps) + ' kbps' : '?')
        + ', resolução enviada=' + (outQuality.frameWidth
          ? outQuality.frameWidth + 'x' + outQuality.frameHeight : '?')
        + (outQuality.qualityLimitationReason
          ? ', limitação=' + outQuality.qualityLimitationReason : ''));
      lines.push('  minha tela para ela: chamada=' + (screenOutCall ? 'sim' : 'não')
        + ', modo=' + (attempts && attempts.mode ? attempts.mode : '(nenhum)')
        + ', tentativas=' + (attempts ? attempts.attempts : 0)
        + ' (pull atendidos=' + (attempts ? attempts.pullAnswers || 0 : 0)
        + ', push=' + (attempts ? attempts.pushAttempts || 0 : 0) + ')'
        + ', iniciador preferido=' + (attempts && attempts.preferredInitiator
          ? (attempts.preferredInitiator === 'me' ? 'eu' : 'a outra pessoa') : 'nenhum')
        + ', sequência=' + formatScreenAttemptLog(attempts && attempts.attemptLog)
        + (attempts && attempts.lastReason ? ', último motivo=' + attempts.lastReason : '')
        + ', ICE=' + (screenOutPc ? screenOutPc.iceConnectionState : '(sem chamada)')
        + ' / conexão=' + (screenOutPc ? screenOutPc.connectionState : '(sem chamada)')
        + ' / caminho=' + outStats.candidateLocal + ' -> ' + outStats.candidateRemote
        + ', framesEncoded=' + (outStats.framesEncoded === null ? '?' : outStats.framesEncoded)
        + ', bytes enviados=' + (outStats.bytesSent === null ? '?' : outStats.bytesSent));
    }
  }
  return lines.join('\n');
}

async function copyDiagnostics() {
  try {
    const text = await buildDiagnosticsText();
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Diagnóstico copiado! Cole e envie para o Carllos.');
    addChatMessage('', 'Diagnóstico copiado. Cole onde quiser enviar (não contém IPs nem senhas).', true);
  } catch (err) {
    toast('Não foi possível copiar o diagnóstico: ' + (err && err.message ? err.message : err));
  }
}

/* ---------------- ligações da interface ---------------- */

/* ---- 1.7.24: soundboard so com audios personalizados ----
   Pedido do Carllos: nada de sons embutidos/padrao (os sintetizados antigos);
   so os audios que a pessoa adiciona (ex.: os 20 do Discord).
   Mensagem 'soundboard' de cliente antigo e ignorada. */
function handleSoundboard() { return false; }
/* ---- 1.7.17: audios personalizados no soundboard ----
   Igual ao Discord: a pessoa adiciona um audio do PC (mp3/wav/ogg/
   m4a, ate 2 MB), ele e comprimido localmente (mono 22,05 kHz,
   primeiros 10 s, ~0,6 MB em base64 no maximo) e guardado na
   biblioteca local (IndexedDB; localStorage de reserva), sobrevivendo
   a atualizacao. Ao tocar, vai para todos pelo canal de dados que ja
   existe (LiveKit fragmenta em pedacos de 10 KB; P2P direto), sem
   servidor novo. Anti-spam, volume e silenciar-para-si sao os mesmos
   Quem esta em versao antiga ignora o tipo novo. */
const CUSTOM_SOUND_MAX_FILE_BYTES = 2 * 1024 * 1024;
const CUSTOM_SOUND_MAX_SECONDS = 10;
const CUSTOM_SOUND_SAMPLE_RATE = 22050;
const CUSTOM_SOUND_MAX_DATA_CHARS = 650000;
const CUSTOM_SOUND_MAX_COUNT = 24;
const CUSTOM_SOUNDS_KEY = 'calltela-soundboard-custom-v1';
function customSoundName(raw, fallback) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return name || fallback || 'Áudio';
}
function validateCustomSoundFile(file) {
  if (!file) return 'Nenhum arquivo escolhido.';
  if (Number(file.size) > CUSTOM_SOUND_MAX_FILE_BYTES) {
    return 'Arquivo grande demais: o limite é 2 MB. '
      + 'Corte um trecho curto e tente de novo.';
  }
  const name = String(file.name || '').toLowerCase();
  const type = String(file.type || '').toLowerCase();
  const okExt = /\.(mp3|wav|ogg|m4a|aac|flac|webm)$/.test(name);
  const okType = type.startsWith('audio/');
  if (!okExt && !okType) {
    return 'Formato não aceito: use mp3, wav, ogg ou m4a.';
  }
  return '';
}
function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}
function base64ToBytes(text) {
  const bin = atob(String(text || ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
/* bufferLike: AudioBuffer decodificado (ou objeto equivalente).
   Mistura para mono, reamostra para 22,05 kHz, corta em 10 s,
   normaliza o pico e devolve PCM 16-bit em base64. */
function encodeCustomSoundPcm(bufferLike) {
  if (!bufferLike || typeof bufferLike.getChannelData !== 'function') {
    return null;
  }
  const srcRate = Number(bufferLike.sampleRate) || 48000;
  const channels = Math.max(1, Number(bufferLike.numberOfChannels) || 1);
  const srcLen = Math.min(
    Math.floor((Number(bufferLike.duration) || 0) * srcRate),
    Math.floor(CUSTOM_SOUND_MAX_SECONDS * srcRate));
  if (!(srcLen > 0)) return null;
  const chans = [];
  for (let c = 0; c < channels; c++) chans.push(bufferLike.getChannelData(c));
  const outLen = Math.max(1,
    Math.floor(srcLen * CUSTOM_SOUND_SAMPLE_RATE / srcRate));
  const mono = new Float32Array(outLen);
  let peak = 0;
  for (let i = 0; i < outLen; i++) {
    const pos = i * srcRate / CUSTOM_SOUND_SAMPLE_RATE;
    const i0 = Math.min(srcLen - 1, Math.floor(pos));
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const frac = pos - Math.floor(pos);
    let v = 0;
    for (let c = 0; c < channels; c++) {
      v += (chans[c][i0] * (1 - frac) + chans[c][i1] * frac) / channels;
    }
    mono[i] = v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  const scale = peak > 0.89 ? 0.89 / peak : 1;
  const bytes = new Uint8Array(outLen * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < outLen; i++) {
    const v = Math.max(-1, Math.min(1, mono[i] * scale));
    view.setInt16(i * 2, Math.round(v * 32767), true);
  }
  return {
    data: bytesToBase64(bytes),
    sampleRate: CUSTOM_SOUND_SAMPLE_RATE,
    duration: outLen / CUSTOM_SOUND_SAMPLE_RATE,
    trimmed: (Number(bufferLike.duration) || 0) > CUSTOM_SOUND_MAX_SECONDS + 0.05
  };
}
function decodeCustomSoundPcm(data) {
  const text = String(data || '');
  if (!text || text.length > CUSTOM_SOUND_MAX_DATA_CHARS
      || !/^[A-Za-z0-9+/=]+$/.test(text)) return null;
  let bytes;
  try { bytes = base64ToBytes(text); } catch (e) { return null; }
  const count = Math.floor(bytes.length / 2);
  if (!count || count > CUSTOM_SOUND_SAMPLE_RATE
      * (CUSTOM_SOUND_MAX_SECONDS + 1)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}
function sanitizeCustomSoundRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const data = String(raw.data || '');
  if (!data || data.length > CUSTOM_SOUND_MAX_DATA_CHARS
      || !/^[A-Za-z0-9+/=]+$/.test(data)) return null;
  return {
    id: String(raw.id || ('cs' + Date.now().toString(36)
      + randomSuffix(6))).slice(0, 60),
    name: customSoundName(raw.name),
    data,
    sampleRate: CUSTOM_SOUND_SAMPLE_RATE,
    duration: Math.min(CUSTOM_SOUND_MAX_SECONDS + 1,
      Math.max(0, Number(raw.duration) || 0)),
    at: Number(raw.at) || Date.now()
  };
}
function customSoundsDb() {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open('calltela-soundboard', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('custom', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
}
async function loadCustomSounds() {
  if (state.customSoundsLoaded) return state.customSounds;
  let list = null;
  const db = await customSoundsDb();
  if (db) {
    list = await new Promise((resolve) => {
      try {
        const req = db.transaction('custom', 'readonly')
          .objectStore('custom').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
  }
  if (!Array.isArray(list)) {
    try {
      list = JSON.parse(localStorage.getItem(CUSTOM_SOUNDS_KEY) || '[]');
    } catch (e) { list = []; }
  }
  const seenSoundIds = new Set();
  state.customSounds = (Array.isArray(list) ? list : [])
    .map(sanitizeCustomSoundRecord).filter(Boolean)
    .filter((item) => {
      if (seenSoundIds.has(item.id)) return false;
      seenSoundIds.add(item.id);
      return true;
    })
    .slice(0, CUSTOM_SOUND_MAX_COUNT);
  state.customSoundsLoaded = true;
  return state.customSounds;
}
async function saveCustomSounds() {
  const list = state.customSounds.slice(0, CUSTOM_SOUND_MAX_COUNT);
  const db = await customSoundsDb();
  if (db) {
    const ok = await new Promise((resolve) => {
      try {
        const tx = db.transaction('custom', 'readwrite');
        const store = tx.objectStore('custom');
        store.clear();
        for (const item of list) store.put(item);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (e) { resolve(false); }
    });
    if (ok) { scheduleAccountSync('soundboard'); return true; }
  }
  try {
    localStorage.setItem(CUSTOM_SOUNDS_KEY, JSON.stringify(list));
    scheduleAccountSync('soundboard');
    return true;
  } catch (e) { return false; }
}
function listCustomSounds() { return state.customSounds.slice(); }
async function addCustomSoundRecord(record) {
  await loadCustomSounds();
  const clean = sanitizeCustomSoundRecord(record);
  if (!clean) return null;
  if (state.customSounds.some((x) => x.id === clean.id)) return null;
  if (state.customSounds.length >= CUSTOM_SOUND_MAX_COUNT) return null;
  state.customSounds.push(clean);
  await saveCustomSounds();
  return clean;
}
async function renameCustomSound(id, name) {
  await loadCustomSounds();
  const item = state.customSounds.find((x) => x.id === id);
  if (!item) return false;
  item.name = customSoundName(name, item.name);
  await saveCustomSounds();
  return true;
}
async function deleteCustomSound(id) {
  await loadCustomSounds();
  const before = state.customSounds.length;
  state.customSounds = state.customSounds.filter((x) => x.id !== id);
  if (state.customSounds.length === before) return false;
  sbSaveList(SB_FAV_KEY,
    sbLoadList(SB_FAV_KEY).filter((k) => k !== 'c:' + id));
  sbSaveList(SB_RECENT_KEY,
    sbLoadList(SB_RECENT_KEY).filter((k) => k !== 'c:' + id));
  await saveCustomSounds();
  return true;
}
async function importCustomSoundFile(file) {
  const error = validateCustomSoundFile(file);
  if (error) return { error };
  await loadCustomSounds();
  if (state.customSounds.length >= CUSTOM_SOUND_MAX_COUNT) {
    return { error: 'Sua biblioteca já tem ' + CUSTOM_SOUND_MAX_COUNT
      + ' áudios. Exclua um para adicionar outro.' };
  }
  try {
    if (!state.audioCtx) {
      state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (typeof state.audioCtx.decodeAudioData !== 'function') {
      return { error: 'Não consegui ler esse áudio neste PC.' };
    }
    const raw = await file.arrayBuffer();
    const decoded = await state.audioCtx.decodeAudioData(raw.slice(0));
    if (!decoded || !(decoded.duration > 0.05)) {
      return { error: 'Esse áudio está vazio ou curto demais.' };
    }
    const encoded = encodeCustomSoundPcm(decoded);
    if (!encoded || !encoded.data) {
      return { error: 'Não consegui preparar esse áudio.' };
    }
    const baseName = String(file.name || 'Áudio')
      .replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
    return { pending: Object.assign(encoded,
      { name: customSoundName(baseName) }) };
  } catch (e) {
    return { error: 'Não consegui ler esse arquivo. '
      + 'Tente mp3, wav, ogg ou m4a válido.' };
  }
}
/* 1.7.32: transmitindo tela COM audio do sistema, o loopback captura
   tudo que toca neste PC — inclusive o soundboard, que quem assiste
   ouviria duas vezes (canal do soundboard + audio da live). Durante
   essa live o efeito NAO toca localmente no PC do transmissor (nem o
   que ele solta, nem o que os outros soltam); o envio/recebimento pelo
   canal do soundboard segue normal e cada pessoa ouve uma vez so.
   Sem live ou sem audio do sistema, volta ao normal sozinho. */
function soundboardLiveEchoGuardActive() {
  return !!(state.sharing && state.shareAudioActive);
}
function stopLocalSoundboardPlayback() {
  for (const source of Array.from(state.soundboardActiveSources || [])) {
    try { source.stop(); } catch (e) {}
  }
  if (state.soundboardActiveSources) state.soundboardActiveSources.clear();
}
function refreshSoundboardPanelIfOpen() {
  const panel = $('soundboard-panel');
  if (panel && !panel.hidden) renderSoundboardPanel();
}
function playCustomSoundData(data) {
  const settings = loadSettings();
  if (settings.soundboardEnabled === false || state.deafened) return false;
  if (soundboardLiveEchoGuardActive()) return false;
  const samples = decodeCustomSoundPcm(data);
  if (!samples) return false;
  try {
    if (!state.audioCtx) {
      state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    const ctx = state.audioCtx;
    const buffer = ctx.createBuffer(1, samples.length,
      CUSTOM_SOUND_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = Math.min(1,
      Math.max(0, settings.soundboardVolume)) * 0.9;
    source.connect(gain); gain.connect(ctx.destination);
    if (!state.soundboardActiveSources) state.soundboardActiveSources = new Set();
    state.soundboardActiveSources.add(source);
    source.onended = () => {
      if (state.soundboardActiveSources) state.soundboardActiveSources.delete(source);
    };
    source.start();
    return true;
  } catch (e) { return false; }
}
function sendCustomSound(id) {
  const item = state.customSounds.find((x) => x.id === id);
  if (!item) return false;
  const now = Date.now();
  if (now - state.soundboardLastSentAt < 1200) return false;
  state.soundboardLastSentAt = now;
  playCustomSoundData(item.data);
  if (state.joined) {
    sbTouchRecent('c:'+item.id); broadcast({ type: 'soundboard-custom', name: state.myName,
      soundName: item.name, data: item.data,
      sampleRate: CUSTOM_SOUND_SAMPLE_RATE, at: now });
  }
  addLogMessage('Você tocou ' + item.name + ' no soundboard'
    + (soundboardLiveEchoGuardActive()
      ? ' (não tocou no seu PC para não duplicar na live).' : '.'), false);
  return true;
}
function handleCustomSound(remoteId, msg) {
  const data = String((msg && msg.data) || '');
  if (!data || data.length > CUSTOM_SOUND_MAX_DATA_CHARS) return false;
  const now = Date.now();
  const last = state.soundboardLastBy.get(remoteId) || 0;
  if (now - last < 1200) return false;
  state.soundboardLastBy.set(remoteId, now);
  const p = state.participants.get(remoteId);
  if (p && p.inCall === false) return false;
  if (p && isLocallyMuted(participantPerson(p))) return false;
  const name = String((msg && msg.name) || (p && p.name) || 'Alguém')
    .slice(0, 40);
  const soundName = customSoundName(msg && msg.soundName);
  const played = playCustomSoundData(data);
  addLogMessage(name + ' tocou ' + soundName + ' no soundboard'
    + (played ? '.'
      : soundboardLiveEchoGuardActive()
        ? ' (não tocou no seu PC para não duplicar na live).'
        : ' (silenciado para você).'), false);
  return true;
}

/* ---- 1.7.21/1.7.22: soundboard estilo Discord; emoji proprio por som ---- */
const SB_KNOWN_EMOJI = {
  'segura as bolas':'🏀','tira que vou kh':'🚽','aaaai vegeta':'🥦',
  'ai eu cozinho':'👨‍🍳','apagueeeeeeeee':'🧯','braz':'⏰','trem bala':'🚄',
  'mensagiieie':'💬','dudutaaki':'👋','me come ai':'🍽️','ahhhh':'😱',
  'ssolta':'✋','feirinha':'🧺','cabei baya':'🏁','surdo':'🦻','para':'🛑',
  'katrina':'🌀','parece oq':'👀','parece oq?':'👀','cr7':'🐐','cr7??':'🐐','braz 2':'🤗'
};
const SB_EMOJI_POOL = ['🎸','🚀','🍕','🎮','🔥','💎','🌈','🍔','🎩','🦄','🍩','⚡','🎲','🧲','🍓','🚲','🎺','🦖','🍿','🧸','🛸','🎯','🍋','🦉','🎨','🧩','🍉','🚁','🎭','🦋','🍦','🧨','🎳','🦩','🍇','🛼','🎪','🦜','🍰','🧁','🎻','🦔','🍍','🪩','🎱','🦚','🍒','🪀'];
function sbCustomEmoji(name, used) {
  const key = sbNorm(name).trim().replace(/\s+/g,' ');
  let emoji = SB_KNOWN_EMOJI[key];
  if (emoji && !(used && used.has(emoji))) { if (used) used.add(emoji); return emoji; }
  let h = 2166136261;
  for (let i=0;i<key.length;i++){ h ^= key.charCodeAt(i); h = Math.imul(h,16777619); }
  for (let step=0; step<SB_EMOJI_POOL.length; step++) {
    emoji = SB_EMOJI_POOL[(Math.abs(h)+step) % SB_EMOJI_POOL.length];
    if (!used || !used.has(emoji)) break;
  }
  if (used) used.add(emoji);
  return emoji;
}
const SB_FAV_KEY='calltela-soundboard-favs-v1';
const SB_RECENT_KEY='calltela-soundboard-recent-v1';
function sbLoadList(key){try{const v=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(v)?v.filter(x=>typeof x==='string'):[];}catch{return[];}}
function sbSaveList(key,list){try{localStorage.setItem(key,JSON.stringify(list.slice(0,60)));}catch{}}
function sbToggleFav(key){const favs=sbLoadList(SB_FAV_KEY);const i=favs.indexOf(key);if(i>=0)favs.splice(i,1);else favs.unshift(key);sbSaveList(SB_FAV_KEY,favs);renderSoundboardPanel();}
function sbTouchRecent(key){const r=sbLoadList(SB_RECENT_KEY).filter(x=>x!==key);r.unshift(key);sbSaveList(SB_RECENT_KEY,r);}
function sbNorm(t){return String(t||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');}
function renderSoundboardPanel() {
  const panel = $('soundboard-panel');
  if (!panel) return;
  if (!state.customSoundsLoaded) {
    loadCustomSounds().then(() => { if (!panel.hidden) renderSoundboardPanel(); }).catch(() => {});
  }
  panel.textContent = '';
  const head = document.createElement('div'); head.className = 'soundboard-head';
  const title = document.createElement('span'); title.textContent = 'Soundboard';
  const sub = document.createElement('small'); sub.textContent = 'Toca para todo mundo na call';
  head.append(title, sub); panel.appendChild(head);
  if (soundboardLiveEchoGuardActive()) {
    const note = document.createElement('div');
    note.className = 'soundboard-live-note';
    note.textContent = 'Live com áudio do sistema: os efeitos não tocam '
      + 'neste PC para não duplicar para quem assiste. '
      + 'Eles chegam normalmente para os outros.';
    panel.appendChild(note);
  }

  const toolbar = document.createElement('div'); toolbar.className = 'soundboard-toolbar';
  const search = document.createElement('input');
  search.type = 'search'; search.className = 'soundboard-search';
  search.placeholder = 'Buscar som...'; search.value = state.soundboardSearch || '';
  search.setAttribute('aria-label', 'Buscar som');
  search.addEventListener('input', () => {
    state.soundboardSearch = search.value;
    const pos = search.selectionStart;
    renderSoundboardPanel();
    const again = panel.querySelector('.soundboard-search');
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch {} }
  });
  const addBtn = document.createElement('button');
  addBtn.type = 'button'; addBtn.className = 'btn btn-small btn-primary soundboard-add-btn';
  addBtn.innerHTML = iconSvg('plus', 'ic ic-sm');
  const addLabel = document.createElement('span'); addLabel.textContent = 'Adicionar áudios';
  addBtn.appendChild(addLabel);
  addBtn.title = 'Adicionar um ou vários mp3, wav, ogg ou m4a de até 2 MB cada';
  addBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file'; input.multiple = true;
    input.accept = 'audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac,.webm';
    input.addEventListener('change', async () => {
      const files = [...(input.files || [])];
      if (!files.length) return;
      addBtn.disabled = true;
      if (files.length === 1) {
        const result = await importCustomSoundFile(files[0]);
        addBtn.disabled = false;
        if (result.error) { toast(result.error); return; }
        state.soundboardPending = result.pending; state.soundboardEditingId = '';
        renderSoundboardPanel(); return;
      }
      await loadCustomSounds();
      let ok = 0; const errors = [];
      // Selecionar centenas de arquivos nao decodifica tudo: so o
      // que pode caber na biblioteca e processado.
      const room = Math.max(0,
        CUSTOM_SOUND_MAX_COUNT - state.customSounds.length);
      for (const file of files.slice(room)) errors.push(file.name);
      for (const file of files.slice(0, room)) {
        const result = await importCustomSoundFile(file);
        if (result.error) { errors.push(file.name); continue; }
        const saved = await addCustomSoundRecord({
          name: customSoundName(result.pending.name, result.pending.name),
          data: result.pending.data, duration: result.pending.duration,
          sampleRate: result.pending.sampleRate, at: Date.now()
        });
        if (saved) ok++; else errors.push(file.name);
      }
      addBtn.disabled = false;
      toast(ok + ' áudio(s) adicionado(s)' + (errors.length ? '; ' + errors.length + ' não entrou (limite/tamanho).' : '.'));
      renderSoundboardPanel();
    });
    input.click();
  });
  const volWrap = document.createElement('label'); volWrap.className = 'soundboard-volume';
  volWrap.title = 'Volume do soundboard para você';
  const volIcon = document.createElement('span'); volIcon.innerHTML = iconSvg('volume', 'ic ic-sm');
  const vol = document.createElement('input');
  vol.type = 'range'; vol.min = '0'; vol.max = '100';
  vol.value = String(Math.round(loadSettings().soundboardVolume * 100));
  vol.setAttribute('aria-label', 'Volume do soundboard');
  vol.addEventListener('input', () => { loadSettings().soundboardVolume = Number(vol.value) / 100; saveSettings(); });
  volWrap.append(volIcon, vol);
  toolbar.append(search, volWrap, addBtn);
  panel.appendChild(toolbar);

  const pending = state.soundboardPending;
  const editing = state.customSounds.find((x) => x.id === state.soundboardEditingId);
  if (pending || editing) {
    const form = document.createElement('div'); form.className = 'soundboard-form';
    const nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.maxLength = 40;
    nameInput.placeholder = 'Nome do áudio';
    nameInput.value = pending ? pending.name : editing.name;
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.className = 'btn btn-small btn-primary';
    saveBtn.textContent = pending ? 'Salvar' : 'Renomear';
    saveBtn.addEventListener('click', async () => {
      if (pending) {
        const saved = await addCustomSoundRecord({
          name: customSoundName(nameInput.value, pending.name),
          data: pending.data, duration: pending.duration,
          sampleRate: pending.sampleRate, at: Date.now()
        });
        state.soundboardPending = null;
        toast(saved ? 'Áudio salvo nos seus áudios.' : 'Não consegui salvar: biblioteca cheia.');
      } else { await renameCustomSound(editing.id, nameInput.value); state.soundboardEditingId = ''; }
      renderSoundboardPanel();
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button'; cancelBtn.className = 'btn btn-small'; cancelBtn.textContent = 'Cancelar';
    cancelBtn.addEventListener('click', () => { state.soundboardPending = null; state.soundboardEditingId = ''; renderSoundboardPanel(); });
    form.append(nameInput, saveBtn, cancelBtn); panel.appendChild(form);
    if (pending && pending.trimmed) {
      const trimNote = document.createElement('p'); trimNote.className = 'modal-note';
      trimNote.textContent = 'Áudio longo: vão tocar só os primeiros 10 segundos.';
      panel.appendChild(trimNote);
    }
  }

  // 1.7.24: limpa favoritos/recentes antigos de sons embutidos (b:*).
  const favsAll = sbLoadList(SB_FAV_KEY);
  const recentsAll = sbLoadList(SB_RECENT_KEY);
  const favs = favsAll.filter((k) => k.startsWith('c:'));
  const recents = recentsAll.filter((k) => k.startsWith('c:'));
  if (favs.length !== favsAll.length) sbSaveList(SB_FAV_KEY, favs);
  if (recents.length !== recentsAll.length) sbSaveList(SB_RECENT_KEY, recents);
  const q = sbNorm(state.soundboardSearch);
  const tiles = [];
  const sbUsedEmoji = new Set();
  for (const item of state.customSounds) tiles.push({ key: 'c:' + item.id, name: item.name, emoji: sbCustomEmoji(item.name, sbUsedEmoji), duration: item.duration, item, play: () => sendCustomSound(item.id) });
  const byKey = new Map(tiles.map((t) => [t.key, t]));
  const match = (t) => !q || sbNorm(t.name).includes(q);

  function tileEl(t) {
    const wrap = document.createElement('div'); wrap.className = 'soundboard-tile-wrap';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'soundboard-tile';
    btn.title = 'Tocar ' + t.name + ' para todo mundo';
    const em = document.createElement('span'); em.className = 'soundboard-tile-emoji'; em.textContent = t.emoji;
    const label = document.createElement('span'); label.className = 'soundboard-tile-name'; label.textContent = t.name;
    btn.append(em, label);
    if (t.duration) {
      const dur = document.createElement('small'); dur.className = 'soundboard-tile-dur';
      dur.textContent = t.duration.toFixed(1).replace('.', ',') + 's'; btn.appendChild(dur);
    }
    btn.addEventListener('click', () => { t.play(); });
    const star = document.createElement('button');
    star.type = 'button';
    star.className = 'soundboard-star' + (favs.includes(t.key) ? ' is-fav' : '');
    star.textContent = favs.includes(t.key) ? '★' : '☆';
    star.title = favs.includes(t.key) ? 'Remover dos favoritos' : 'Favoritar';
    star.setAttribute('aria-label', star.title + ': ' + t.name);
    star.addEventListener('click', (e) => { e.stopPropagation(); sbToggleFav(t.key); });
    wrap.append(btn, star);
    if (t.item) {
      const actions = document.createElement('div'); actions.className = 'soundboard-tile-actions';
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button'; renameBtn.className = 'soundboard-icon-btn';
      renameBtn.innerHTML = iconSvg('edit', 'ic ic-sm'); renameBtn.title = 'Renomear';
      renameBtn.setAttribute('aria-label', 'Renomear ' + t.name);
      renameBtn.addEventListener('click', () => { state.soundboardEditingId = t.item.id; state.soundboardPending = null; renderSoundboardPanel(); });
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button'; deleteBtn.className = 'soundboard-icon-btn soundboard-delete-btn';
      deleteBtn.innerHTML = iconSvg('trash', 'ic ic-sm'); deleteBtn.title = 'Excluir';
      deleteBtn.setAttribute('aria-label', 'Excluir ' + t.name);
      deleteBtn.addEventListener('click', async () => { await deleteCustomSound(t.item.id); toast('Áudio excluído.'); renderSoundboardPanel(); });
      actions.append(renameBtn, deleteBtn); wrap.appendChild(actions);
    }
    return wrap;
  }
  function section(titleText, list, emptyText) {
    const visible = list.filter(match);
    if (!visible.length && !emptyText) return;
    const h = document.createElement('div'); h.className = 'soundboard-section'; h.textContent = titleText;
    panel.appendChild(h);
    if (!visible.length) {
      const empty = document.createElement('p'); empty.className = 'modal-note'; empty.textContent = emptyText;
      panel.appendChild(empty); return;
    }
    const grid = document.createElement('div'); grid.className = 'soundboard-grid';
    for (const t of visible) grid.appendChild(tileEl(t));
    panel.appendChild(grid);
  }
  section('⭐ Favoritos', favs.map((k) => byKey.get(k)).filter(Boolean));
  section('🕘 Recentes', recents.map((k) => byKey.get(k)).filter(Boolean).slice(0, 8));
  section('🎧 Meus áudios', tiles.filter((t) => t.item),
    q ? '' : 'Nenhum áudio seu ainda. Clique em Adicionar áudios e escolha um ou vários arquivos (até 2 MB cada, primeiros 10 segundos).');
  if (q && !tiles.some(match)) {
    const none = document.createElement('p'); none.className = 'modal-note';
    none.textContent = 'Nenhum som com esse nome.';
    panel.appendChild(none);
  }
}
function toggleSoundboardPanel() {
  const panel = $('soundboard-panel');
  if (!panel) return;
  if (panel.hidden) renderSoundboardPanel();
  panel.hidden = !panel.hidden;
}
function sendChat() {
  const input = $('chat-input');
  const text = input.value.trim().slice(0, 500);
  if (!text) return;
  input.value = '';
  const entryId = newChatEntryId();
  const at = Date.now();
  const replyTo = state.replyTo;
  cancelReply();
  addChatMessage(state.myName, text, false, { id: entryId, at, replyTo });
  broadcast({ type: 'chat', id: entryId, at, name: state.myName, text, replyTo });
  if (state.participants.size === 0) {
    addChatMessage('', 'Você está sozinho na sala por enquanto. Passe o código ' + state.roomCode + ' para chamar alguém.', true);
  }
}

async function copyCode() {
  const sala = selectedGroup();
  await copyTextToClipboard(
    groupInviteText(sala),
    'Convite da Sala Geral copiado! Manda para o seu amigo.');
}


/* ---------------- atualização automática (1.6.0) ----------------
 * Ao abrir, o programa consulta o manifesto público de atualizações.
 * Versão nova obrigatória: tela bloqueante antes de entrar na sala,
 * com "Atualizar agora" baixando, conferindo o SHA256, aplicando e
 * reiniciando já atualizado. Offline/sem manifesto: entra normal,
 * para nunca travar o app por falta de rede. */

function updateGateBlocksEntry() {
  // 1.7.37 anti-loop: se a troca ja foi tentada e nao aplicou, nao
  // prender a pessoa no gate obrigatorio pedindo o mesmo update.
  // 1.7.40: applyFailed nunca bloqueia a entrada, mesmo sem clique.
  if (state.updateBypassed) return false;
  if (state.updateRequired && state.updateRequired.applyFailed) return false;
  return !!(state.updateRequired && state.updateRequired.mandatory);
}

function showUpdateOverlay(update) {
  if (!update) return;
  const overlay = $('update-overlay');
  if (!overlay) return;
  $('update-version-line').textContent = 'Você está na ' + ownAppVersion()
    + ' → nova versão ' + update.version + '.'
    + (update.mandatory
      ? ' Atualize para continuar usando o Call do Rato.'
      : '');
  $('update-notes').textContent = update.notes || '';
  $('update-notes').hidden = !update.notes;
  const notesLabel = $('update-notes-label');
  if (notesLabel) notesLabel.hidden = !update.notes;
  const laterBtn = $('update-later-btn');
  if (update.applyFailed) {
    laterBtn.hidden = false;
    laterBtn.textContent = 'Entrar mesmo assim';
    setUpdateStatus('A atualização para a ' + update.version
      + ' foi baixada, mas a troca do programa não se concretizou'
      + ' neste PC. Clique em Atualizar agora para tentar de novo ou'
      + ' entre mesmo assim e avise o Carllos.');
  } else {
    laterBtn.hidden = !!update.mandatory;
    laterBtn.textContent = 'Depois';
  }
  overlay.hidden = false;
}
function hideUpdateOverlay() {
  const overlay = $('update-overlay');
  if (overlay) overlay.hidden = true;
}
function setUpdateStatus(text) {
  const el = $('update-status');
  if (el) el.textContent = text || '';
}
function setUpdateProgress(progress) {
  const wrap = $('update-progress-wrap');
  const bar = $('update-progress-bar');
  if (!wrap || !bar) return;
  wrap.hidden = false;
  const percent = progress && typeof progress.percent === 'number'
    ? progress.percent : null;
  bar.style.width = (percent === null ? 15 : percent) + '%';
  setUpdateStatus(percent === null
    ? 'Baixando atualização…'
    : 'Baixando atualização… ' + percent + '%');
}

async function checkForUpdates(manual) {
  const statusEl = $('settings-update-status');
  if (manual && statusEl) statusEl.textContent = 'Verificando atualizações…';
  let result = null;
  try {
    if (window.calltela && window.calltela.checkUpdate) {
      result = await window.calltela.checkUpdate();
    }
  } catch (e) { result = null; }
  if (!result || result.status === 'offline' || result.status === 'error') {
    // Sem rede ou sem release: não bloqueia ninguém.
    if (manual && statusEl) {
      statusEl.textContent = 'Não foi possível verificar atualizações agora. '
        + 'Confira sua internet e tente de novo.';
    }
    return result || { status: 'offline' };
  }
  if (result.status === 'update') {
    state.updateRequired = {
      version: result.version,
      notes: result.notes || '',
      mandatory: result.mandatory !== false,
      applyFailed: !!result.applyFailed
    };
    setUpdateStatus('');
    // 1.7.40 anti-loop de verdade: se esta versao ja foi tentada e a
    // troca nao se concretizou neste PC, a abertura automatica NAO
    // mostra o overlay de novo (era o "pedindo para atualizar toda
    // hora"). O aviso fica em Configuracoes e a verificacao manual
    // mostra o overlay com tentar de novo / entrar mesmo assim.
    if (state.updateRequired.applyFailed && !manual) {
      state.updateBypassed = true;
      hideUpdateOverlay();
      if (statusEl) {
        statusEl.textContent = 'A atualização para a ' + result.version
          + ' foi tentada, mas não se concretizou neste PC. '
          + 'Toque em Verificar atualizações para tentar de novo.';
      }
      return result;
    }
    showUpdateOverlay(state.updateRequired);
    if (statusEl) {
      statusEl.textContent = 'Você está na ' + ownAppVersion() + ' → nova versão ' + result.version + ' disponível.';
    }
    return result;
  }
  state.updateRequired = null;
  hideUpdateOverlay();
  if (manual && statusEl) {
    statusEl.textContent = 'Você já está na versão mais recente ('
      + ownAppVersion() + ').';
  }
  return result;
}

async function applyUpdateFlow() {
  if (state.updateApplying || !state.updateRequired) return false;
  state.updateApplying = true;
  const btn = $('update-apply-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Atualizando…'; }
  setUpdateProgress(null);
  let offProgress = null;
  try {
    if (window.calltela && window.calltela.onUpdateProgress) {
      offProgress = window.calltela.onUpdateProgress(setUpdateProgress);
    }
    const result = window.calltela && window.calltela.applyUpdate
      ? await window.calltela.applyUpdate()
      : { ok: false, error: 'Atualização automática indisponível nesta instalação.' };
    if (result && result.ok) {
      setUpdateProgress({ percent: 100 });
      setUpdateStatus('Atualização aplicada! O Call do Rato vai reiniciar já na versão '
        + state.updateRequired.version + '.');
      if (btn) btn.textContent = 'Reiniciando…';
      return true;
    }
    throw new Error(result && result.error
      ? result.error : 'Falha ao aplicar a atualização.');
  } catch (err) {
    // Falhou: continua bloqueado (se obrigatória) com erro claro e retry.
    setUpdateStatus('Não deu para atualizar: '
      + (err && err.message ? err.message : err)
      + ' Confira sua internet e clique em Tentar de novo.');
    if (btn) { btn.disabled = false; btn.textContent = 'Tentar de novo'; }
    const wrap = $('update-progress-wrap');
    if (wrap) wrap.hidden = true;
    return false;
  } finally {
    state.updateApplying = false;
    if (offProgress) { try { offProgress(); } catch (e) {} }
  }
}

/* ---------------- conta opcional + sync (1.7.26) ----------------
   Login OPCIONAL: sem entrar, nada muda (sala/convite/perfil locais
   intactos, entrada livre). Entrando (usuario+senha ou Google), o
   perfil, o convite da Sala Geral e os audios do soundboard
   sincronizam com o servidor-pc pela MESMA base ja configurada do
   servico de token (base + /auth/... e base + /sync, igual a
   base + /token e base + /health). Sessao fica salva neste PC.
   Senha e token nunca vao para log, diagnostico ou chat. */
const ACCOUNT_KEY = 'calltela-account-v1';
/* 1.7.28: orcamento do push de sync. Perfil+convite SEMPRE sobem;
   os sons entram na ordem da biblioteca ate o JSON caber aqui
   (~7,5M de caracteres, abaixo do teto de 8 MB do servidor antigo).
   Som grande nunca bloqueia o perfil: o que nao couber fica salvo
   neste PC (nada e apagado) e o status avisa quantos ficaram. */
const ACCOUNT_SYNC_MAX_JSON_CHARS = 7500000;
state.account = null;          // {token, username, email, googleLinked}
state.accountBusy = false;
state.accountSyncTimer = null;
state.accountSyncDirty = false;
state.accountSyncSuppress = false;
state.accountGoogleCancel = false;
state.accountStatusText = '';
state.accountStatusError = false;

function accountBaseUrl() {
  const cfg = liveKitConfig();
  return cfg.workerUrl || '';
}
function accountSession() { return null; /* web sem login */ }
function accountSessionDesktopIgnorada() {
  if (state.account) return state.account;
  try {
    const parsed = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null');
    if (parsed && parsed.token && parsed.username) {
      state.account = {
        token: String(parsed.token),
        username: String(parsed.username).slice(0, 60),
        email: String(parsed.email || '').slice(0, 120),
        googleLinked: parsed.googleLinked === true
      };
      return state.account;
    }
  } catch (e) {}
  return null;
}
function saveAccountSession(session) {
  state.account = session || null;
  try {
    if (session) localStorage.setItem(ACCOUNT_KEY, JSON.stringify(session));
    else localStorage.removeItem(ACCOUNT_KEY);
  } catch (e) {}
  renderAccountSection();
}
function setAccountStatus(text, isError) {
  state.accountStatusText = String(text || '');
  state.accountStatusError = !!isError;
  renderAccountSection();
}
function renderAccountSection() {
  const session = accountSession();
  const label = $('account-btn-label');
  // 1.7.29: botao de conta mostra o nome do perfil, nunca @handle/e-mail.
  if (label) {
    label.textContent = session
      ? (ownPerson().displayName || 'Conta') : 'Entrar';
  }
  const btn = $('account-btn');
  if (btn) {
    btn.title = session
      ? 'Sua conta (perfil, sala e soundboard sincronizando)'
      : 'Conta (opcional): entrar para sincronizar perfil, sala e soundboard';
  }
  const out = $('account-logged-out');
  const inn = $('account-logged-in');
  if (out) out.hidden = !!session;
  if (inn) inn.hidden = !session;
  const who = $('account-who');
  if (who && session) {
    who.textContent = 'Você está conectado à sua conta'
      + (session.googleLinked ? ' · Google vinculado' : ' · Google não vinculado')
      + '. Perfil, convite da sala e soundboard sincronizam sozinhos.';
  }
  const linkBtn = $('account-google-link-btn');
  if (linkBtn) {
    linkBtn.hidden = !!(session && session.googleLinked);
    linkBtn.textContent = 'Vincular Google';
  }
  const status = $('account-status');
  if (status) {
    status.textContent = state.accountStatusText || '';
    status.className = 'modal-note'
      + (state.accountStatusError ? ' account-error' : '');
  }
}
function accountErrorMessage(status, data, context) {
  const serverMsg = data && typeof data.error === 'string'
    ? data.error.slice(0, 160) : '';
  if (context === 'google' && status === 501) {
    return 'Entrar com Google ainda não está configurado no servidor. '
      + 'Use usuário e senha por enquanto — ou continue sem conta, '
      + 'que funciona igual.';
  }
  if (status === 404 || status === 405 || status === 501) {
    return 'O servidor ainda não tem login (servidor antigo sem contas). '
      + 'Atualize o servidor-pc para a versão com contas e tente de novo. '
      + 'Sem conta, o Call do Rato continua funcionando normalmente.';
  }
  if (status === 401) {
    return context === 'password'
      ? 'A senha atual não confere. Confira e tente de novo.'
      : 'Usuário ou senha incorretos — ou a sessão expirou. '
        + 'Confira e tente de novo.';
  }
  if (status === 409) {
    return 'Esse usuário (ou esse Google) já está em outra conta. '
      + 'Entre com ele ou escolha outro nome.';
  }
  if (status === 413) {
    return 'Os dados de sincronização passaram do tamanho que o '
      + 'servidor aceita. Seu perfil e seus áudios continuam salvos '
      + 'neste PC; atualize o servidor-pc e sincronize de novo.';
  }
  if (status === 429) {
    return 'Muitas tentativas seguidas. Espere um pouco e tente de novo.';
  }
  if (status === 400) {
    return 'Dados inválidos' + (serverMsg ? ' (' + serverMsg + ')' : '')
      + '. Confira usuário, e-mail e senha (mínimo de 6 caracteres).';
  }
  return 'O servidor da conta respondeu com erro (HTTP ' + status + ')'
    + (serverMsg ? ': ' + serverMsg : '')
    + '. Tente de novo daqui a pouco; sem conta, tudo continua funcionando.';
}
async function accountFetch(path, opts) {
  const options = opts || {};
  const base = accountBaseUrl();
  if (!base) {
    throw new Error('O endereço do servidor não está configurado '
      + '(Configurações > Servidor). Sem conta, tudo continua funcionando.');
  }
  const headers = { 'Content-Type': 'application/json' };
  const session = accountSession();
  if (options.auth !== false && session && session.token) {
    headers.Authorization = 'Bearer ' + session.token;
  }
  let res;
  try {
    res = await fetchWithTimeout(base + path, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    }, options.timeoutMs || 15000);
  } catch (e) {
    throw new Error('Sem conexão com o servidor da conta. Confira a '
      + 'internet e se o servidor-pc está ligado. Você pode usar sem '
      + 'conta normalmente e entrar depois.');
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data: data || {} };
}
function salaGeralMeta() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SALA_GERAL_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) { return {}; }
}
function markSalaGeralUsed() {
  try {
    const meta = salaGeralMeta();
    if (meta.fresh) {
      meta.fresh = false;
      meta.usedAt = Date.now();
      localStorage.setItem(SALA_GERAL_KEY, JSON.stringify(meta));
    }
  } catch (e) {}
}
function localSalaIsFresh() {
  const meta = salaGeralMeta();
  if (meta.fresh === true && !meta.usedAt) return true;
  // Instalacao recem-criada (sala nasceu agora e nunca foi usada):
  // o convite da conta vence. Sala antiga/de uso mantem o local.
  return !!(meta.createdAt && !meta.usedAt
    && Date.now() - Number(meta.createdAt) < 30 * 60 * 1000);
}
function parseInviteCode(value) {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value && typeof value === 'object') {
    text = String(value.code || value.invite || '');
  }
  const formatted = text.toUpperCase()
    .match(/CT\s*-?\s*([A-Z0-9]{5})\s*[-\s]\s*([A-Z0-9]{5})(?![A-Z0-9])/);
  if (formatted) {
    const code = formatted[1] + formatted[2];
    // Convite vindo da conta tambem confere alfabeto + digito:
    // codigo corrompido nao substitui a Sala Geral deste PC.
    return hasValidGroupChecksum(code) ? code : '';
  }
  const clean = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 12 && clean.startsWith('CT')) {
    return hasValidGroupChecksum(clean.slice(2)) ? clean.slice(2) : '';
  }
  if (clean.length === 10) return isGroupCodeChars(clean) ? clean : '';
  const any = text.toUpperCase()
    .match(/(?<![A-Z0-9])([A-Z0-9]{10})(?![A-Z0-9])/);
  return any && isGroupCodeChars(any[1]) ? any[1] : '';
}
function buildAccountSyncData() {
  const profile = loadProfile();
  const sala = ensureSalaGeral();
  return {
    profile: {
      displayName: profile.displayName || '',
      handle: profile.handle || '',
      status: profile.status || '',
      presenceStatus: sanitizePresenceStatus(profile.presenceStatus),
      accent: validAccent(profile.accent, profile.displayName),
      avatar: validImageDataUrl(profile.avatarSync, PROFILE_AVATAR_MAX_CHARS)
        ? profile.avatarSync
        : (validImageDataUrl(profile.avatar, PROFILE_AVATAR_MAX_CHARS)
          ? profile.avatar : ''),
      banner: validImageDataUrl(profile.bannerSync, PROFILE_BANNER_MAX_CHARS)
        ? profile.bannerSync
        : (validImageDataUrl(profile.banner, PROFILE_BANNER_MAX_CHARS)
          ? profile.banner : '')
    },
    invite: sala && sala.code ? sala.code : '',
    soundboard: state.customSounds.slice(0, CUSTOM_SOUND_MAX_COUNT)
      .map((item) => ({
        id: item.id, name: item.name,
        duration: Math.min(CUSTOM_SOUND_MAX_SECONDS,
          Math.max(0, Number(item.duration) || 0)),
        dataB64: item.data
      }))
  };
}
function sanitizeSyncSound(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const data = String(raw.dataB64 || raw.data || '');
  const duration = Number(raw.duration) || 0;
  // Limites da conta: ate 10 s e 2 MB por audio. Neste PC o formato
  // tocavel e o PCM local (teto proprio); maior que isso nao entra
  // na biblioteca local (contado como ignorado na mescla).
  if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return null;
  if (data.length > Math.ceil(2 * 1024 * 1024 * 4 / 3)) return null;
  if (duration > CUSTOM_SOUND_MAX_SECONDS + 0.5) return null;
  if (data.length > CUSTOM_SOUND_MAX_DATA_CHARS) return null;
  return {
    id: String(raw.id || ('cs' + Date.now().toString(36)
      + randomSuffix(6))).slice(0, 60),
    name: customSoundName(raw.name),
    data,
    sampleRate: CUSTOM_SOUND_SAMPLE_RATE,
    duration: Math.min(CUSTOM_SOUND_MAX_SECONDS, Math.max(0, duration)),
    at: Number(raw.at) || Date.now()
  };
}
function syncDataIsEmpty(data) {
  if (!data || typeof data !== 'object') return true;
  const p = data.profile || {};
  const hasProfile = !!(p.displayName || p.handle || p.status
    || p.avatar || p.banner);
  const hasSounds = Array.isArray(data.soundboard) && data.soundboard.length > 0;
  return !hasProfile && !parseInviteCode(data.invite) && !hasSounds;
}
/* Mescla sem perder nada:
   - servidor vazio: sobe o local (migracao);
   - servidor com dados: perfil do servidor vence (campo vazio no
     servidor nao apaga o local), soundboard e uniao por id/nome
     (teto 24), convite do servidor so se o local estiver vazio ou
     for recem-criado; senao mantem o local e sincroniza ele. */
async function mergeAccountSyncData(serverData, opts) {
  const options = opts || {};
  await loadCustomSounds();
  const localInvite = salaGeralSavedCode();
  if (syncDataIsEmpty(serverData)) {
    return { migrated: true, inviteKept: 'local', soundsAdded: 0,
      soundsSkipped: 0, profileFromServer: false };
  }
  const result = { migrated: false, inviteKept: 'local', soundsAdded: 0,
    soundsSkipped: 0, profileFromServer: false };
  state.accountSyncSuppress = true;
  try {
    const sp = (serverData && serverData.profile) || {};
    if (!options.keepLocalProfile && sp && typeof sp === 'object'
        && (sp.displayName || sp.handle || sp.status || sp.avatar || sp.banner)) {
      const profile = loadProfile();
      if (sp.displayName) profile.displayName = String(sp.displayName).slice(0, 30);
      if (sp.handle) profile.handle = sanitizeHandle(sp.handle);
      if (typeof sp.status === 'string' && sp.status) {
        profile.status = sp.status.slice(0, 60);
      }
      if (sp.presenceStatus) {
        profile.presenceStatus = sanitizePresenceStatus(sp.presenceStatus);
      }
      if (sp.accent) profile.accent = validAccent(sp.accent, profile.displayName);
      if (validImageDataUrl(sp.avatar, PROFILE_AVATAR_MAX_CHARS)) {
        profile.avatar = sp.avatar; profile.avatarSync = sp.avatar;
      }
      if (validImageDataUrl(sp.banner, PROFILE_BANNER_MAX_CHARS)) {
        profile.banner = sp.banner; profile.bannerSync = sp.banner;
      }
      saveProfile(profile);
      if (profile.displayName) state.myName = profile.displayName;
      result.profileFromServer = true;
    }
    // Soundboard: uniao por id e por nome (sem duplicar), teto 24.
    const byId = new Map(state.customSounds.map((x) => [x.id, x]));
    const byName = new Map(state.customSounds
      .map((x) => [sbNorm(x.name).trim(), x]));
    const incoming = Array.isArray(serverData.soundboard)
      ? serverData.soundboard : [];
    for (const raw of incoming) {
      const clean = sanitizeSyncSound(raw);
      if (!clean) { result.soundsSkipped += 1; continue; }
      if (byId.has(clean.id)
          || byName.has(sbNorm(clean.name).trim())) continue;
      if (state.customSounds.length >= CUSTOM_SOUND_MAX_COUNT) {
        result.soundsSkipped += 1; continue;
      }
      state.customSounds.push(clean);
      byId.set(clean.id, clean);
      byName.set(sbNorm(clean.name).trim(), clean);
      result.soundsAdded += 1;
    }
    if (result.soundsAdded) await saveCustomSounds();
    // Convite: servidor so vence com local vazio/recem-criado e fora
    // de call (nunca arranca a pessoa da call onde ela esta).
    const serverInvite = parseInviteCode(serverData.invite);
    if (!options.keepLocalInvite && serverInvite && serverInvite !== localInvite
        && (!localInvite || localSalaIsFresh()) && !state.joined) {
      const groups = loadGroups();
      let group = groups.find((g) => g.code === serverInvite);
      if (!group) {
        group = {
          name: SALA_GERAL_NAME, code: serverInvite,
          accent: derivedAccent(SALA_GERAL_NAME), icon: '', banner: '',
          iconSync: '', bannerSync: '', owner: false,
          identityUpdatedAt: 0, identitySyncedHash: '',
          pendingInvite: false, pendingError: '', pendingAt: 0,
          keepOnline: false, lastUsedAt: Date.now(),
          voiceChannels: sanitizeVoiceChannels(null), channelsUpdatedAt: 0
        };
        groups.push(group);
        saveGroups(groups);
      }
      replaceSalaGeral(group);
      result.inviteKept = 'server';
    }
  } finally {
    state.accountSyncSuppress = false;
  }
  renderOwnPanel();
  renderParticipants();
  renderGroups();
  const panel = $('soundboard-panel');
  if (panel && !panel.hidden) renderSoundboardPanel();
  return result;
}
/* Monta o payload do push dentro do orcamento: perfil+convite
   sempre; sons na ordem, pulando o que nao couber neste envio
   (um som menor depois dele ainda pode entrar). Os adiados
   continuam na biblioteca local, intactos. */
function buildAccountSyncPushData() {
  const full = buildAccountSyncData();
  const data = { profile: full.profile, invite: full.invite, soundboard: [] };
  let size = JSON.stringify({ data }).length;
  let soundsDeferred = 0;
  for (const item of full.soundboard) {
    const entrySize = JSON.stringify(item).length
      + (data.soundboard.length ? 1 : 0); // virgula entre itens
    if (size + entrySize <= ACCOUNT_SYNC_MAX_JSON_CHARS) {
      data.soundboard.push(item);
      size += entrySize;
    } else {
      soundsDeferred += 1;
    }
  }
  return { data, soundsIncluded: data.soundboard.length,
    soundsDeferred, soundsTotal: full.soundboard.length };
}
function accountSyncDeferredText(info) {
  const n = info && Number(info.soundsDeferred) || 0;
  if (!n) return '';
  return ' ' + n + ' áudio(s) do soundboard ficaram para depois '
    + '(não couberam neste envio) e continuam salvos neste PC, '
    + 'sem apagar nada.';
}
async function pushAccountSync() {
  const session = accountSession();
  if (!session) return false;
  await loadCustomSounds();
  // Servidor novo aceita tudo (24 MB): tenta o envio completo e so
  // cai para o orcamento se o servidor antigo responder 413. Assim
  // perfil+convite sobem sempre, com ou sem servidor atualizado.
  const full = buildAccountSyncData();
  let push = { data: full, soundsIncluded: full.soundboard.length,
    soundsDeferred: 0, soundsTotal: full.soundboard.length };
  let res = await accountFetch('/sync', {
    method: 'PUT', body: { data: push.data }, timeoutMs: 30000
  });
  if (res.status === 413) {
    push = buildAccountSyncPushData();
    res = await accountFetch('/sync', {
      method: 'PUT', body: { data: push.data }, timeoutMs: 30000
    });
  }
  if (!res.ok) throw new Error(accountErrorMessage(res.status, res.data, 'sync'));
  state.accountSyncDirty = push.soundsDeferred > 0;
  return { ok: true, soundsIncluded: push.soundsIncluded,
    soundsDeferred: push.soundsDeferred, soundsTotal: push.soundsTotal };
}
/* 1.7.28 recuperacao: republica o perfil/convite DESTE PC por cima
   do que esta na conta (ex.: celular migrou o perfil dele antes de
   o PC conseguir subir o dele). Dos dados do servidor so os sons
   sao mesclados (uniao, sem perder nenhum dos dois lados). */
async function accountForcePushProfile() {
  const session = accountSession();
  if (!session || state.accountBusy) return false;
  state.accountBusy = true;
  try {
    setAccountStatus('Enviando o perfil deste PC para a conta…', false);
    const res = await accountFetch('/sync', { method: 'GET' });
    if (!res.ok) throw new Error(accountErrorMessage(res.status, res.data, 'sync'));
    const merged = await mergeAccountSyncData(res.data && res.data.data,
      { keepLocalProfile: true, keepLocalInvite: true });
    const pushed = await pushAccountSync();
    setAccountStatus('Perfil deste PC enviado para a sua conta'
      + ': agora é ele que vale nos outros aparelhos.'
      + (merged.soundsAdded
        ? ' ' + merged.soundsAdded + ' áudio(s) que estavam na conta '
          + 'foram mantidos aqui também.' : '')
      + accountSyncDeferredText(pushed), false);
    return pushed;
  } catch (err) {
    setAccountStatus(err && err.message ? err.message : String(err), true);
    return false;
  } finally {
    state.accountBusy = false;
  }
}
function scheduleAccountSync(reason) {
  if (state.accountSyncSuppress || !accountSession()) return;
  state.accountSyncDirty = true;
  if (state.accountSyncTimer) clearTimeout(state.accountSyncTimer);
  state.accountSyncTimer = setTimeout(() => {
    state.accountSyncTimer = null;
    pushAccountSync().then((info) => {
      setAccountStatus('Sincronizado com a sua conta.'
        + accountSyncDeferredText(info), false);
    }).catch((err) => {
      // Sem toast repetido: fica o aviso na secao Conta e tenta de
      // novo na proxima mudanca / ao sincronizar manualmente.
      setAccountStatus('Não consegui sincronizar agora: '
        + (err && err.message ? err.message : err)
        + ' Suas coisas continuam salvas neste PC.', true);
    });
  }, 1500);
}
async function accountSyncNow(manual) {
  const session = accountSession();
  if (!session) return false;
  try {
    if (manual) setAccountStatus('Sincronizando…', false);
    const res = await accountFetch('/sync', { method: 'GET' });
    if (!res.ok) throw new Error(accountErrorMessage(res.status, res.data, 'sync'));
    const merged = await mergeAccountSyncData(res.data && res.data.data);
    const pushed = await pushAccountSync();
    setAccountStatus((merged.migrated
      ? 'Conta pronta e sincronizada automaticamente: seu perfil, '
        + 'sala e soundboard deste PC subiram para a sua conta.'
      : 'Sincronizado automaticamente com a sua conta.'
        + (merged.soundsAdded
          ? ' ' + merged.soundsAdded + ' áudio(s) do soundboard vieram da conta.' : '')
        + (merged.soundsSkipped
          ? ' ' + merged.soundsSkipped + ' áudio(s) da conta não couberam aqui (limite de 24/2 MB/10 s).' : ''))
      + accountSyncDeferredText(pushed), false);
    return true;
  } catch (err) {
    setAccountStatus(err && err.message ? err.message : String(err), true);
    return false;
  }
}
async function finishAccountLogin(token, username, viaGoogle) {
  hideAllPasswords();
  saveAccountSession({
    token: String(token), username: String(username || '').slice(0, 60),
    email: '', googleLinked: !!viaGoogle
  });
  // Completa email/googleLinked e confirma a sessao.
  try {
    const me = await accountFetch('/auth/me', { method: 'GET' });
    if (me.ok && me.data) {
      saveAccountSession({
        token: String(token),
        username: String(me.data.username || username || '').slice(0, 60),
        email: String(me.data.email || '').slice(0, 120),
        googleLinked: me.data.googleLinked === true || !!viaGoogle
      });
    }
  } catch (e) { /* sessao ja vale; /auth/me completa depois */ }
  toast('Você entrou na sua conta.');
  setAccountStatus('Você entrou na sua conta. '
    + 'Sincronizando automaticamente perfil, sala e soundboard…', false);
  // 1.7.29: criar conta, logar ou entrar com Google sincroniza NA
  // HORA, sem clique em sincronizar: conta vazia recebe o local,
  // conta com perfil puxa o perfil dela. Falha transitória tenta
  // de novo sozinha; o botão manual fica só como reserva.
  if (state.joined) {
    claimCallTakeover();
    sendState();
    broadcastProfile();
  }
  const synced = await accountSyncNow(false);
  if (synced) {
    toast('Sincronizado automaticamente com a sua conta.');
  } else if (accountSession()) {
    setTimeout(() => {
      if (!accountSession()) return;
      accountSyncNow(false).then((ok) => {
        if (ok) toast('Sincronizado automaticamente com a sua conta.');
      }).catch(() => {});
    }, 5000);
  }
}
async function accountLoginFromInputs(register) {
  if (state.accountBusy) return;
  const username = (($('account-username-input') || {}).value || '').trim();
  const email = (($('account-email-input') || {}).value || '').trim();
  const password = ($('account-password-input') || {}).value || '';
  if (username.length < 3) {
    setAccountStatus('Escolha um usuário com pelo menos 3 caracteres.', true);
    return;
  }
  if (register && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setAccountStatus('Esse e-mail não parece válido. Corrija ou deixe em branco (ele é opcional).', true);
    return;
  }
  if (password.length < 6) {
    setAccountStatus('A senha precisa de pelo menos 6 caracteres.', true);
    return;
  }
  state.accountBusy = true;
  setAccountStatus(register ? 'Criando sua conta…' : 'Entrando…', false);
  try {
    const body = { username, password };
    if (register && email) body.email = email;
    const res = await accountFetch(
      register ? '/auth/register' : '/auth/login',
      { method: 'POST', body, auth: false });
    if (!res.ok || !res.data.token) {
      throw new Error(accountErrorMessage(res.status, res.data, 'login'));
    }
    if ($('account-password-input')) $('account-password-input').value = '';
    await finishAccountLogin(res.data.token, res.data.username || username, false);
  } catch (err) {
    setAccountStatus(err && err.message ? err.message : String(err), true);
  } finally {
    state.accountBusy = false;
  }
}
async function accountLogout() {
  const session = accountSession();
  if (!session) return;
  let offline = false;
  try {
    await accountFetch('/auth/logout', { method: 'POST', body: {} });
  } catch (e) { offline = true; }
  if (state.accountSyncTimer) clearTimeout(state.accountSyncTimer);
  saveAccountSession(null);
  state.ownCallClaim = null;
  hideAllPasswords();
  if (state.joined) { sendState(); broadcastProfile(); }
  setAccountStatus('Você saiu da conta neste PC'
    + (offline ? ' (sem conexão para avisar o servidor)' : '')
    + '. Perfil, sala e soundboard continuam aqui, como antes.', false);
  toast('Você saiu da conta. Tudo continua neste PC.');
}
async function accountChangePassword() {
  if (state.accountBusy || !accountSession()) return;
  const current = ($('account-current-password-input') || {}).value || '';
  const next = ($('account-new-password-input') || {}).value || '';
  const next2 = ($('account-new-password2-input') || {}).value || '';
  if (!current) { setAccountStatus('Digite a senha atual.', true); return; }
  if (next.length < 6) {
    setAccountStatus('A nova senha precisa de pelo menos 6 caracteres.', true);
    return;
  }
  if (next !== next2) {
    setAccountStatus('A nova senha e a repetição não são iguais.', true);
    return;
  }
  state.accountBusy = true;
  setAccountStatus('Trocando a senha…', false);
  try {
    const res = await accountFetch('/auth/password', {
      method: 'POST',
      body: { currentPassword: current, newPassword: next }
    });
    if (!res.ok) {
      throw new Error(accountErrorMessage(res.status, res.data, 'password'));
    }
    for (const id of ['account-current-password-input',
      'account-new-password-input', 'account-new-password2-input']) {
      if ($(id)) $(id).value = '';
    }
    hideAllPasswords();
    setAccountStatus('Senha trocada! Use a nova senha nos próximos logins.', false);
    toast('Senha trocada!');
  } catch (err) {
    setAccountStatus(err && err.message ? err.message : String(err), true);
  } finally {
    state.accountBusy = false;
  }
}
async function accountGoogleFlow() {
  if (state.accountBusy) {
    state.accountGoogleCancel = true;
    setAccountStatus('Cancelando o login com Google…', false);
    return;
  }
  const wasLogged = !!accountSession();
  state.accountBusy = true;
  state.accountGoogleCancel = false;
  setAccountStatus(wasLogged
    ? 'Abrindo o Google no navegador para vincular…'
    : 'Abrindo o Google no navegador…', false);
  try {
    const start = await accountFetch('/auth/google/start', {
      method: 'POST', body: {}
    });
    if (!start.ok || !start.data.authUrl || !start.data.pollId) {
      throw new Error(accountErrorMessage(start.status, start.data, 'google'));
    }
    const authUrl = String(start.data.authUrl);
    if (!/^https:\/\//i.test(authUrl)) {
      throw new Error('O servidor devolveu um endereço de login inválido. '
        + 'Use usuário e senha por enquanto.');
    }
    let opened = false;
    if (window.calltela && window.calltela.openExternal) {
      opened = await window.calltela.openExternal(authUrl).catch(() => false);
    }
    if (!opened && typeof window.open === 'function') {
      opened = !!window.open(authUrl, '_blank');
    }
    if (!opened) {
      throw new Error('Não consegui abrir o navegador para o Google. '
        + 'Use usuário e senha por enquanto.');
    }
    setAccountStatus('Termine o login do Google no navegador que abriu. '
      + 'Estou aguardando aqui (até 3 minutos; clique de novo para cancelar)…',
      false);
    const deadline = Date.now() + 3 * 60 * 1000;
    while (Date.now() < deadline) {
      if (state.accountGoogleCancel) {
        setAccountStatus('Login com Google cancelado. '
          + 'Você pode entrar com usuário e senha, ou sem conta.', false);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
      let poll;
      try {
        poll = await accountFetch('/auth/google/poll?pollId='
          + encodeURIComponent(String(start.data.pollId)),
          { method: 'GET', auth: false, timeoutMs: 10000 });
      } catch (e) { continue; } // rede oscilou: segue aguardando
      const data = poll.data || {};
      if (poll.status === 404 || data.status === 'expired') {
        throw new Error('O link do Google expirou. Clique em '
          + (wasLogged ? 'Vincular Google' : 'Entrar com Google')
          + ' para gerar outro.');
      }
      if (data.status === 'pending') continue;
      if (data.status === 'error') {
        throw new Error('O Google não concluiu o login'
          + (data.error ? ' (' + String(data.error).slice(0, 160) + ')' : '')
          + '. Tente de novo ou use usuário e senha.');
      }
      if (data.status === 'done' && data.token) {
        await finishAccountLogin(data.token, data.username || '', true);
        return;
      }
      if (!poll.ok) {
        throw new Error(accountErrorMessage(poll.status, data, 'google'));
      }
    }
    throw new Error('O login com Google demorou demais e foi cancelado. '
      + 'Clique de novo para tentar outra vez.');
  } catch (err) {
    setAccountStatus(err && err.message ? err.message : String(err), true);
  } finally {
    state.accountBusy = false;
    state.accountGoogleCancel = false;
  }
}
function initAccount() {
  renderAccountSection();
  const session = accountSession();
  if (!session) return; // sem conta: entra como hoje, sem bloquear nada
  // Sessao salva: confirma e sincroniza em segundo plano, sem travar
  // a abertura nem a entrada na sala.
  setTimeout(async () => {
    try {
      const me = await accountFetch('/auth/me', { method: 'GET' });
      if (me.status === 401) {
        saveAccountSession(null);
        setAccountStatus('Sua sessão expirou. Entre de novo em '
          + 'Configurações > Conta quando quiser — sem conta, tudo '
          + 'continua funcionando.', true);
        return;
      }
      if (me.ok && me.data) {
        saveAccountSession({
          token: session.token,
          username: String(me.data.username || session.username).slice(0, 60),
          email: String(me.data.email || session.email || '').slice(0, 120),
          googleLinked: me.data.googleLinked === true
        });
        await accountSyncNow(false);
      } else {
        setAccountStatus(accountErrorMessage(me.status, me.data, 'login'), true);
      }
    } catch (err) {
      setAccountStatus('Sua conta está salva neste PC, '
        + 'mas sem conexão agora para sincronizar. '
        + (err && err.message ? err.message : ''), true);
    }
  }, 1200);
}

document.addEventListener('DOMContentLoaded', () => {
  loadProfile();
  loadSettings();
  loadCustomSounds().catch(() => {});
  applyAppearance();
  if (window.calltela && window.calltela.appInfo) {
    window.calltela.appInfo()
      .then((info) => { if (info && info.version) state.appVersion = info.version; })
      .catch(() => {})
      .then(() => checkForUpdates(false));
  }
  refreshMicDevices();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', refreshMicDevices);
  }
  // Sala Geral única: migra/cria a sala e abre direto nela.
  const initialGroup = ensureSalaGeral();
  renderGroups();
  renderParticipants();
  renderOwnPanel();
  updateControls();
  // Presença fora da call: sonda a Sala Geral ao abrir e reverifica.
  startPresenceScheduler();
  if (initialGroup) schedulePresenceProbe(initialGroup, 400);
  scheduleLiveKitLobby(700);
  initHostModeFromSavedGroups();
  try { localStorage.removeItem('calltela-account-v1'); } catch (e) {} /* web sem login: sem initAccount */

  const bind = (id, event, handler) => {
    const el = $(id);
    if (el) el.addEventListener(event, handler);
    return el;
  };

  // Sala Geral única: entrar na call, convite e engrenagem da sala.
  bind('welcome-add-group-btn', 'click', () => openGroupModal('add'));
  bind('invite-btn', 'click', () => openGroupModal('add'));
  bind('group-overview-enter-btn', 'click', () => {
    const group = selectedGroup();
    if (group) enterGroup(group);
  });
  bind('group-edit-gear-btn', 'click', () => openGroupModal('edit'));
    bind('save-voice-channel-btn', 'click', saveVoiceChannel);
  bind('delete-voice-channel-btn', 'click', deleteVoiceChannel);
  bind('cancel-voice-channel-btn', 'click',
    () => closeModal('voice-channel-modal'));
  bind('presence-refresh-btn', 'click', () => {
    const group = selectedGroup();
    if (group && !state.joined) {
      schedulePresenceProbe(group, 0, { resetStreak: true });
    }
  });
  bind('update-apply-btn', 'click', () => applyUpdateFlow());
  bind('update-later-btn', 'click', () => {
    if (state.updateRequired && state.updateRequired.applyFailed) {
      state.updateBypassed = true;
      hideUpdateOverlay();
      return;
    }
    if (!updateGateBlocksEntry()) hideUpdateOverlay();
  });
  bind('settings-check-update-btn', 'click', () => checkForUpdates(true));
  bind('text-channel-btn', 'click', () => selectTextChannel('geral'));
  bind('logs-channel-btn', 'click', () => selectTextChannel('logs'));
  bind('clear-logs-btn', 'click', () => {
    $('log-messages').textContent = '';
    state.logErrorCount = 0;
    renderLogsBadge();
  });

  // Modais
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  for (const id of ['group-modal', 'settings-modal', 'profile-card-modal']) {
    const modal = $(id);
    if (modal) {
      modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(id); });
    }
  }
  bind('group-tab-add', 'click', () => showGroupTab('add'));
  bind('group-tab-edit', 'click', () => showGroupTab('edit'));
  bind('add-group-btn', 'click', addGroup);
  bind('group-edit-save-btn', 'click', saveGroupEdit);
  bind('group-invite-input', 'keydown', (e) => { if (e.key === 'Enter') addGroup(); });
  bind('group-icon-remove-btn', 'click', () => {
    if (state.groupDraft) { state.groupDraft.icon = ''; state.groupDraft.iconSync = ''; }
    toast('Foto da sala removida (salve para confirmar).');
  });
  bind('group-banner-remove-btn', 'click', () => {
    if (state.groupDraft) { state.groupDraft.banner = ''; state.groupDraft.bannerSync = ''; }
    toast('Banner da sala removido (salve para confirmar).');
  });
  const groupImage = async (input, kind) => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !state.groupDraft) return;
    try {
      const processed = kind === 'icon'
        ? await processImageFile(file, 256, 256, 128, 128)
        : await processImageFile(file, 960, 320, 480, 160);
      state.groupDraft[kind] = processed.full;
      state.groupDraft[kind + 'Sync'] = processed.sync;
      toast(kind === 'icon' ? 'Foto da sala pronta. Clique em Salvar.' : 'Banner da sala pronto. Clique em Salvar.');
    } catch (err) {
      toast(err && err.message ? err.message : 'Não foi possível usar essa imagem.');
    }
  };
  bind('group-icon-input', 'change', (e) => groupImage(e.target, 'icon'));
  bind('group-banner-input', 'change', (e) => groupImage(e.target, 'banner'));


  // Painel próprio / perfil / configurações
  bind('own-profile-btn', 'click', () => showProfileCard(ownPerson(), true));
  bind('settings-btn', 'click', () => openSettings('perfil'));
  bind('account-btn', 'click', () => openSettings('conta'));
  bind('account-login-btn', 'click', () => accountLoginFromInputs(false));
  bind('account-register-btn', 'click', () => accountLoginFromInputs(true));
  bind('account-google-btn', 'click', () => accountGoogleFlow());
  bind('account-google-link-btn', 'click', () => accountGoogleFlow());
  bind('account-logout-btn', 'click', () => accountLogout());
  bind('account-password-btn', 'click', () => accountChangePassword());
  bind('account-sync-now-btn', 'click', () => accountSyncNow(true));
  bind('account-force-push-btn', 'click', () => accountForcePushProfile());
  for (const pwId of PASSWORD_FIELD_IDS) {
    bind(pwId + '-eye', 'click', () => togglePasswordVisibility(pwId));
  }
  bind('account-password-input', 'keydown', (e) => { if (e.key === 'Enter') accountLoginFromInputs(false); });
  bind('settings-profile-head', 'click', () => showSettingsSection('perfil'));
  bind('user-mute-btn', 'click', () => setMuted(!state.manualMuted));
  bind('user-deafen-btn', 'click', () => setDeafened(!state.deafened));
  document.querySelectorAll('.settings-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => showSettingsSection(btn.dataset.settingsSection));
  });
  bind('settings-search', 'input', (e) => {
    const term = e.target.value.trim().toLowerCase();
    document.querySelectorAll('.settings-nav-btn').forEach((btn) => {
      btn.hidden = !!term && !btn.textContent.toLowerCase().includes(term);
    });
  });
  for (const id of ['name-input', 'profile-handle-input', 'profile-status-input', 'profile-presence-select']) {
    bind(id, 'input', syncProfileDraftFromInputs);
  }
  colorPickerHandlers['profile-accent-input'] = applyProfileAccent;
  colorPickerHandlers['appearance-accent-input'] = applyAppearanceAccent;
  colorPickerHandlers['group-accent-input'] = () => {};
  initColorPickers();
  bind('profile-save-btn', 'click', saveProfileFromSettings);
  bind('name-input', 'keydown', (e) => { if (e.key === 'Enter') saveProfileFromSettings(); });
  const profileImage = async (input, kind) => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (!state.profileDraft) state.profileDraft = Object.assign({}, loadProfile());
    try {
      const processed = kind === 'avatar'
        ? await processImageFile(file, 256, 256, 128, 128)
        : await processImageFile(file, 960, 320, 480, 160);
      state.profileDraft[kind] = processed.full;
      state.profileDraft[kind + 'Sync'] = processed.sync;
      renderProfilePreview();
      toast(kind === 'avatar' ? 'Foto pronta. Clique em Salvar perfil.' : 'Banner pronto. Clique em Salvar perfil.');
    } catch (err) {
      toast(err && err.message ? err.message : 'Não foi possível usar essa imagem.');
    }
  };
  bind('profile-avatar-input', 'change', (e) => profileImage(e.target, 'avatar'));
  bind('profile-banner-input', 'change', (e) => profileImage(e.target, 'banner'));
  bind('profile-avatar-remove-btn', 'click', () => {
    if (!state.profileDraft) state.profileDraft = Object.assign({}, loadProfile());
    state.profileDraft.avatar = '';
    state.profileDraft.avatarSync = '';
    renderProfilePreview();
  });
  bind('profile-banner-remove-btn', 'click', () => {
    if (!state.profileDraft) state.profileDraft = Object.assign({}, loadProfile());
    state.profileDraft.banner = '';
    state.profileDraft.bannerSync = '';
    renderProfilePreview();
  });

  // Voz e vídeo
  const micSelect = $('mic-device-select');
  if (micSelect) {
    micSelect.addEventListener('change', async () => {
      state.micDeviceId = micSelect.value || '';
      try {
        if (state.micDeviceId) localStorage.setItem(MIC_DEVICE_KEY, state.micDeviceId);
        else localStorage.removeItem(MIC_DEVICE_KEY);
      } catch (e) {}
      state.micForceRaw = false;
      if (state.joined && state.micStream) {
        // 1.5.1: trocar o dispositivo durante a call aplica NA HORA
        // em todos os peers (antes só reiniciava o teste e a call
        // continuava com a trilha antiga).
        try {
          await switchMicDevice('troca de dispositivo nas configurações');
          toast('Microfone trocado na call: '
            + (state.micDeviceLabel || 'padrão do Windows') + '.');
        } catch (e) {
          showBanner('Não consegui trocar o microfone na call: '
            + micErrorMessage(e));
        }
      }
      if (micTest.stream) {
        stopMicTest();
        await toggleMicTest();
      }
    });
  }
  bind('speaker-device-select', 'change', (e) => {
    loadSettings().speakerDeviceId = e.target.value || '';
    saveSettings();
    applySpeakerSettings();
  });
  bind('mic-volume-input', 'input', (e) => {
    loadSettings().micVolume = Math.min(4, Math.max(0, Number(e.target.value) / 100));
    loadSettings().micGainDefaultsVersion = 2;
    saveSettings();
    if ($('mic-volume-value')) {
      $('mic-volume-value').textContent = Math.round(loadSettings().micVolume * 100) + '%';
    }
    // Ao vivo no GainNode da cadeia enviada: sem republicar no
    // LiveKit, sem trocar sender P2P e sem desconectar. O teste fora
    // da call usa a mesma cadeia, entao tambem reflete na hora.
    applyMicVolumeLive();
  });
  bind('mic-volume-input', 'change', () => {
    // Se a cadeia tinha falhado e a call esta na trilha crua (sem
    // watchdog forcando cru), mexer no volume tenta a cadeia de novo.
    if (state.joined && state.micStream && !state.micProcessed
        && !state.micForceRaw) {
      switchMicDevice('volume do microfone')
        .catch((err) => showBanner('Não consegui reaplicar o microfone: '
          + micErrorMessage(err)));
    }
  });
  bind('speaker-volume-input', 'input', (e) => {
    loadSettings().speakerVolume = Number(e.target.value) / 100;
    saveSettings();
    applySpeakerSettings();
  });
  bind('sensitivity-input', 'input', (e) => {
    loadSettings().sensitivity = Number(e.target.value) / 1000;
    saveSettings();
  });
  bind('echo-cancel-input', 'change', (e) => {
    loadSettings().echoCancellation = !!e.target.checked;
    saveSettings();
    if (state.joined && state.micStream) {
      switchMicDevice('ajuste de voz nas configurações')
        .catch((err) => showBanner('Não consegui reaplicar o microfone: '
          + micErrorMessage(err)));
    }
  });
  const reapplyMicSettings = () => {
    saveSettings();
    state.micForceRaw = false;
    if (state.joined && state.micStream) {
      switchMicDevice('ajuste de voz nas configurações')
        .catch((err) => showBanner('Não consegui reaplicar o microfone: '
          + micErrorMessage(err)));
    }
    if (micTest.stream) {
      stopMicTest();
      toggleMicTest();
    }
  };
  bind('noise-mode-select', 'change', (e) => {
    loadSettings().noiseMode = e.target.value;
    loadSettings().rnnoiseOptIn = e.target.value === 'forte';
    loadSettings().noiseSuppression = e.target.value !== 'desligada';
    if ($('noise-intensity-select')) {
      $('noise-intensity-select').disabled = e.target.value !== 'forte';
    }
    reapplyMicSettings();
  });
  bind('noise-intensity-select', 'change', (e) => {
    loadSettings().noiseIntensity = e.target.value;
    reapplyMicSettings();
  });
  bind('auto-gain-input', 'change', (e) => {
    loadSettings().autoGainControl = !!e.target.checked;
    reapplyMicSettings();
  });
  bind('mic-test-btn', 'click', toggleMicTest);
  bind('mic-test-hear', 'change', (e) => {
    if (e.target.checked) startMicTestPlayback();
    else stopMicTestPlayback();
  });
  bind('call-sounds-input', 'change', (e) => {
    loadSettings().callSounds = !!e.target.checked;
    saveSettings();
    if (e.target.checked) playCallSound('join', { force: true });
  });
  bind('call-sound-volume-input', 'input', (e) => {
    loadSettings().callSoundVolume = Number(e.target.value) / 100;
    saveSettings();
  });
  bind('call-sound-volume-input', 'change', () => {
    playCallSound('join', { force: true });
  });
  bind('call-sound-test-join-btn', 'click', () => playCallSound('join', { force: true }));
  bind('call-sound-test-leave-btn', 'click', () => playCallSound('leave', { force: true }));
  bind('auto-open-share-input', 'change', (e) => {
    setAutoOpenShare(!!e.target.checked);
  });
  bind('screen-quality-select', 'change', (e) => {
    setScreenQualityMode(e.target.value);
  });
  bind('auto-start-input', 'change', (e) => {
    setAutoStart(!!e.target.checked);
  });
  // Primeiro gesto na janela já libera o contexto de áudio dos sons.
  document.addEventListener('pointerdown', primeCallSounds, { once: true });

  // Aparência / sobre
  bind('theme-select', 'change', (e) => {
    loadSettings().theme = e.target.value;
    saveSettings();
    applyAppearance();
  });
  bind('compact-members-input', 'change', (e) => {
    loadSettings().compactMembers = !!e.target.checked;
    saveSettings();
    applyAppearance();
  });
  bind('settings-diagnostics-btn', 'click', copyDiagnostics);
  bind('livekit-save-btn', 'click', () => saveLiveKitSettings());
  bind('livekit-test-btn', 'click', testLiveKitSettings);
  // Mexeu nos campos do servidor: salva sozinho (e marca sujo para a
  // entrada aplicar mesmo se fechar as configurações sem salvar).
  for (const id of ['livekit-worker-url-input', 'livekit-url-input',
      'livekit-enabled-input']) {
    bind(id, 'input', () => { state.lkSettingsDirty = true; });
    bind(id, 'change', () => {
      state.lkSettingsDirty = true;
      saveLiveKitSettings({ quiet: true });
    });
  }

  // Call
  bind('copy-diagnostics-btn', 'click', copyDiagnostics);
  bind('reopen-group-btn', 'click', () => claimGroupDiscovery(true));
  bind('copy-code-btn', 'click', copyCode);
  bind('share-btn', 'click', () => {
    if (state.sharing) stopShare(false);
    else openPicker();
  });
  bind('picker-cancel-btn', 'click', () => { $('picker-modal').hidden = true; });
  const picker = $('picker-modal');
  if (picker) {
    picker.addEventListener('click', (e) => {
      if (e.target === picker) picker.hidden = true;
    });
  }
  bind('leave-btn', 'click', () => {
    // Sair manualmente desliga o manter online: senão ele voltaria
    // sozinho para a call contra a vontade de quem clicou em Sair.
    if (state.hostKeepOnlineCode) {
      const groups = loadGroups();
      for (const g of groups) {
        if (g.code === state.hostKeepOnlineCode) g.keepOnline = false;
      }
      saveGroups(groups);
      deactivateHostMode('saída manual da call', false);
    }
    leaveCall();
  });
  bind('chat-send-btn', 'click', sendChat);
  bind('chat-search-input', 'input', (e) => applyChatSearch(e.target.value));
  bind('soundboard-btn', 'click', toggleSoundboardPanel);
  bind('input-mode-select', 'change', (e) => {
    loadSettings().inputMode = e.target.value === 'ptt' ? 'ptt' : 'open';
    saveSettings();
    state.pttHeld = false;
    if (state.joined) applyEffectiveMute(); else updateControls();
    toast(loadSettings().inputMode === 'ptt'
      ? 'Push-to-talk ligado: segure ' + shortcutLabel(loadSettings().pttKey) + ' para falar.'
      : 'Voz aberta de volta (padrão).');
  });
  for (const [id, action] of [['ptt-key-btn', 'ptt'],
      ['mute-key-btn', 'mute'], ['deafen-key-btn', 'deafen']]) {
    bind(id, 'click', () => {
      state.shortcutCapture = action;
      renderShortcutButtons();
    });
  }
  bind('soundboard-enabled-input', 'change', (e) => {
    loadSettings().soundboardEnabled = !!e.target.checked; saveSettings();
  });
  bind('soundboard-volume-input', 'input', (e) => {
    loadSettings().soundboardVolume = Number(e.target.value) / 100; saveSettings();
  });
  bind('notify-join-input', 'change', (e) => {
    loadSettings().notifyJoin = !!e.target.checked; saveSettings();
  });
  bind('notify-mention-input', 'change', (e) => {
    loadSettings().notifyMention = !!e.target.checked; saveSettings();
  });
  document.addEventListener('keydown', handleShortcutKeyDown);
  document.addEventListener('keyup', handleShortcutKeyUp);
  window.addEventListener('blur', () => setPttHeld(false));
  if (window.calltela && typeof window.calltela.onShortcut === 'function') {
    window.calltela.onShortcut(handleShortcutAction);
  }
  registerGlobalShortcuts();
  bind('chat-input', 'keydown', (e) => { if (e.key === 'Enter') sendChat(); });
  // Chat: historico, notificacoes, lightbox de GIF. Sem anexo,
  // sem arrastar arquivo, sem colar imagem (1.7.3); colar TEXTO
  // segue o comportamento normal do campo de mensagem.
  bind('clear-history-btn', 'click', clearChatHistory);
  bind('clear-chat-history-btn', 'click', clearChatHistory);
  bind('desktop-notifications-input', 'change', (e) => {
    loadSettings().desktopNotifications = !!e.target.checked;
    saveSettings();
    if (e.target.checked && typeof Notification !== 'undefined'
        && Notification.permission === 'default'
        && typeof Notification.requestPermission === 'function') {
      Notification.requestPermission().catch(() => {});
    }
  });
  bind('image-lightbox', 'click', () => { $('image-lightbox').hidden = true; });
  document.addEventListener('paste', (e) => {
    const files = (e.clipboardData && e.clipboardData.files) || [];
    const items = (e.clipboardData && e.clipboardData.items) || [];
    const hasFile = files.length > 0
      || Array.from(items).some((item) => item && item.kind === 'file');
    if (hasFile) {
      e.preventDefault();
      toast('O envio de arquivos foi removido do chat na 1.7.3. '
        + 'Colar texto continua funcionando.');
    }
    // Texto colado: nao mexe, o campo recebe normalmente.
  });
  // Arrastar arquivo para a janela nao envia nada (e nao navega).
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = (e.dataTransfer && e.dataTransfer.files) || [];
    if (files.length) {
      toast('O envio de arquivos foi removido do chat na 1.7.3.');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      if (window.calltela && window.calltela.setFullscreen) {
        const next = !document.body.classList.contains('window-fullscreen');
        document.body.classList.toggle('window-fullscreen', next);
        window.calltela.setFullscreen(next).catch(() => {});
      }
      return;
    }
    if (e.key === 'Escape') {
      for (const id of ['image-lightbox', 'profile-card-modal', 'settings-modal', 'group-modal']) {
        const modal = $(id);
        if (modal && !modal.hidden) { closeModal(id); break; }
      }
    }
  });

  window.addEventListener('beforeunload', () => {
    try {
      if (state.sharing) announceShareStop(state.shareSessionId);
      broadcast({ type: 'leave' });
    } catch (e) {}
    if (state.discoveryPeer) { try { destroyPeer(state.discoveryPeer); } catch (e) {} }
    destroyEntrySlots();
    destroyReverseJoin();
    if (state.peer) { try { destroyPeer(state.peer); } catch (e) {} }
  });
});
