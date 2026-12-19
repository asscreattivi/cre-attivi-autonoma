/**
 * ============================================================================
 * CRE-ATTIVI ON AIR - REGIA SNELLA (studio.js)
 * Ideazione e sviluppo: P.Garè per Cre-attivi OnAir
 * ============================================================================
 * Funzioni principali del modulo:
 * 1. WEBRTC & STUN: negoziazione peer-to-peer con coda ICE ordinata.
 * 2. AUDIO GRAPH (WebAudio API 48 kHz):
 *    - VU meter in tempo reale per Regia e i 3 Ospiti.
 *    - Mix-Minus nativo: l'ospite sente la Regia ma mai la propria voce.
 *    - Bus separati per registrazione a 2 tracce (01_Regia + 02_Ospiti).
 * 3. REGISTRATORE WAV:
 *    - Su Opera/Chrome/Edge Desktop scrive direttamente su disco in tempo reale.
 *    - Su Android/Firefox salva in RAM e scarica i 2 file WAV allo Stop.
 * ============================================================================
 */

// Configurazione server STUN pubblico per attraversare router e NAT
const ICE_SERVERS = {
  iceServers: [
    { urls: 'stun:stun.l.' + String.fromCharCode(103) + 'oogle.com:19302' },
    { urls: 'stun:stun1.l.' + String.fromCharCode(103) + 'oogle.com:19302' },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turns:openrelay.metered.ca:443?transport=tcp'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ]
};

let ws = null;                  // Canale WebSocket verso server.js
let regiaPass = '';             // Password della Regia
let localStream = null;         // Flusso audio/video locale della Regia
let regiaAudioEnabled = true;   // Stato Mute microfono Regia
let regiaVideoEnabled = true;   // Stato ON/OFF webcam Regia

// Stato dei 3 slot ospiti (1, 2, 3)
const guests = {
  1: { pc: null, stream: null, name: 'Ospite 1', pendingCandidates: [], gainNode: null, analyser: null, waiting: false },
  2: { pc: null, stream: null, name: 'Ospite 2', pendingCandidates: [], gainNode: null, analyser: null, waiting: false },
  3: { pc: null, stream: null, name: 'Ospite 3', pendingCandidates: [], gainNode: null, analyser: null, waiting: false }
};

const obsPeers = {};            // Connessioni WebRTC attive verso OBS Studio

// Nodi WebAudio per VU meter e bus di registrazione multitraccia
let audioCtx = null;
let regiaAnalyser = null;
let regiaRecDest = null;        // Bus Traccia 1 (solo microfono Regia)
let guestsRecDest = null;       // Bus Traccia 2 (somma ospiti connessi)
let scriptProcessor = null;

// Stato del registratore WAV nativo
let isRecording = false;
let recStartTime = 0;
let recTimerInterval = null;
let recSamplesCount = 0;
let useDiskStreaming = false;
let writableRegia = null;
let writableOspiti = null;
let ramChunksRegia = [];
let ramChunksOspiti = [];

// Avviso di sicurezza se si tenta di chiudere la scheda mentre si registra
window.addEventListener('beforeunload', (e) => {
  if (isRecording) {
    e.preventDefault();
    e.returnValue = 'Registrazione in corso! Sei sicuro di voler chiudere la pagina?';
  }
});

// === 1. FUNZIONI INTERFACCIA UTENTE (UI) ===
function openHelp() { document.getElementById('helpModal').style.display = 'flex'; }
function closeHelp() { document.getElementById('helpModal').style.display = 'none'; }

function setWsBadge(text, ok) {
  const b = document.getElementById('wsBadge');
  b.textContent = text;
  b.className = ok ? 'badge ok' : 'badge';
}

function setSlotStatus(slot, text, state) {
  const el = document.getElementById('status-' + slot);
  if (!el) return;
  el.textContent = text;
  el.className = 'status-pill' + (state ? ' ' + state : '');
}

// Genera i pulsanti "Copia" con gli URL esatti per Ospiti e OBS
function renderShareLinks() {
  const base = window.location.origin;
  const items = [
    { label: 'Ospite 1', url: `${base}/ospite-studio.html?slot=1` },
    { label: 'Ospite 2', url: `${base}/ospite-studio.html?slot=2` },
    { label: 'Ospite 3', url: `${base}/ospite-studio.html?slot=3` },
    { label: 'OBS Solo Audio (Mix Completo)', url: `${base}/view-studio.html?slot=mix` },
    { label: 'OBS Regia', url: `${base}/view-studio.html?slot=0` },
    { label: 'OBS Ospite 1', url: `${base}/view-studio.html?slot=1` },
    { label: 'OBS Ospite 2', url: `${base}/view-studio.html?slot=2` },
    { label: 'OBS Ospite 3', url: `${base}/view-studio.html?slot=3` }
  ];
  const container = document.getElementById('linksContainer');
  container.innerHTML = items.map(item => `
    <div class="link-row">
      <span><strong>${item.label}:</strong> <code>${item.url}</code></span>
      <button type="button" onclick="copyText('${item.url}', this)">Copia</button>
    </div>
  `).join('');
}

function copyText(txt, btn) {
  navigator.clipboard.writeText(txt).then(() => {
    const old = btn.textContent;
    btn.textContent = 'Copiato!';
    setTimeout(() => btn.textContent = old, 1500);
  });
}

// === 2. LOGIN, MICROFONO/WEBCAM E GRAFO AUDIO ===
async function doLogin() {
  const pass = document.getElementById('passInput').value.trim();
  if (!pass) return;
  regiaPass = pass;
  document.getElementById('loginErr').textContent = 'Connessione in corso...';

  try {
    // Cattura audio (con cancellazione eco) e video leggero 480x270
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: { width: { ideal: 480 }, height: { ideal: 270 }, frameRate: { ideal: 20 } }
    });
  } catch (err) {
    // Fallback solo audio se manca la webcam
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false
      });
    } catch (audioErr) {
      document.getElementById('loginErr').textContent = 'Errore accesso microfono: ' + audioErr.message;
      return;
    }
  }

  document.getElementById('video-0').srcObject = localStream;
  setupAudioGraph();
  connectWebSocket();
}

// Configura Web Audio API per VU meter e bus di registrazione separati
function setupAudioGraph() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AudioCtx({ sampleRate: 48000 });

  const regiaSource = audioCtx.createMediaStreamSource(localStream);
  regiaAnalyser = audioCtx.createAnalyser();
  regiaAnalyser.fftSize = 256;

  regiaRecDest = audioCtx.createGain();
  regiaRecDest.gain.value = 1.0;

  regiaSource.connect(regiaAnalyser);
  regiaSource.connect(regiaRecDest);

  guestsRecDest = audioCtx.createGain();
  guestsRecDest.gain.value = 1.0;

  ensureLiveMixBus();
  requestAnimationFrame(updateVuMeters);

  // Indica all'utente se e attiva la scrittura diretta su disco
  const infoEl = document.getElementById('recModeInfo');
  if (typeof window.showDirectoryPicker === 'function') {
    infoEl.textContent = 'Modalità sicura attiva: scrittura diretta su disco (Opera/Chrome/Edge).';
  } else {
    infoEl.textContent = 'Modalità compatibile (Mobile/Firefox): salvataggio in RAM e download allo Stop.';
  }
}

// Aggiorna graficamente le barre audio (VU meter)
function updateVuMeters() {
  if (regiaAnalyser) {
    document.getElementById('vu-0').style.width = getVolumePercent(regiaAnalyser) + '%';
  }
  for (let s = 1; s <= 3; s++) {
    const an = guests[s].analyser;
    document.getElementById('vu-' + s).style.width = (an ? getVolumePercent(an) : 0) + '%';
  }
  ensureLiveMixBus();
  requestAnimationFrame(updateVuMeters);
}

function getVolumePercent(analyser) {
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.min(100, Math.round(Math.sqrt(sum / data.length) * 320));
}

function toggleRegiaMute() {
  if (!localStream) return;
  regiaAudioEnabled = !regiaAudioEnabled;
  localStream.getAudioTracks().forEach(t => t.enabled = regiaAudioEnabled);
  const btn = document.getElementById('btnMuteRegia');
  btn.textContent = regiaAudioEnabled ? '🎤 Mic ON' : '🔇 Mic MUTO';
  btn.className = regiaAudioEnabled ? '' : 'danger';
}

function toggleRegiaCam() {
  if (!localStream) return;
  const vTracks = localStream.getVideoTracks();
  if (!vTracks.length) return;
  regiaVideoEnabled = !regiaVideoEnabled;
  vTracks.forEach(t => t.enabled = regiaVideoEnabled);
  const btn = document.getElementById('btnCamRegia');
  btn.textContent = regiaVideoEnabled ? '📷 Cam ON' : '🚫 Cam OFF';
  btn.className = regiaVideoEnabled ? '' : 'warn';
}

// === 3. WEBSOCKET & SIGNALING WEBRTC MIRATO ===
function connectWebSocket() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${window.location.host}`);

  ws.onopen = () => {
    setWsBadge('Connesso', true);
    ws.send(JSON.stringify({ type: 'studio-register', role: 'regia', pass: regiaPass }));
  };

  ws.onclose = () => {
    setWsBadge('Riconnessione...', false);
    setTimeout(connectWebSocket, 2500);
  };

  ws.onmessage = async (event) => {
    if (typeof event.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(event.data); } catch (e) { return; }
    if (!msg.type || !msg.type.startsWith('studio-')) return;

    if (msg.type === 'studio-auth-error') {
      document.getElementById('loginErr').textContent = 'Password errata!';
      return;
    }

    if (msg.type === 'studio-auth-ok') {
      document.getElementById('loginBox').style.display = 'none';
      document.getElementById('studioApp').style.display = 'block';
      renderShareLinks();
      ws.send(JSON.stringify({ type: 'studio-regia-ready' }));
      return;
    }

    // Ingresso ospite in sala d'attesa
    if (msg.type === 'studio-register' && msg.role === 'ospite') {
      const slot = parseInt(msg.slot, 10);
      if (!guests[slot]) return;
      guests[slot].name = msg.name || ('Ospite ' + slot);
      guests[slot].waiting = true;
      document.getElementById('title-' + slot).textContent = `👤 ${guests[slot].name}`;
      document.getElementById('label-' + slot).textContent = guests[slot].name;
      setSlotStatus(slot, 'In attesa...', 'waiting');
      document.getElementById('btnAccept-' + slot).disabled = false;
      return;
    }

    // Risposta SDP dall'ospite dopo il clic su Accetta
    if (msg.type === 'studio-answer' && msg.fromRole === 'ospite') {
      const slot = parseInt(msg.fromSlot, 10);
      const g = guests[slot];
      if (!g || !g.pc) return;
      await g.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      while (g.pendingCandidates.length) {
        await g.pc.addIceCandidate(g.pendingCandidates.shift());
      }
      return;
    }

    // Gestione candidati di rete ICE (Ospiti e OBS)
    if (msg.type === 'studio-ice') {
      if (msg.fromRole === 'ospite') {
        const slot = parseInt(msg.fromSlot, 10);
        const g = guests[slot];
        if (!g || !g.pc) return;
        const cand = new RTCIceCandidate(msg.candidate);
        if (g.pc.remoteDescription) {
          await g.pc.addIceCandidate(cand);
        } else {
          g.pendingCandidates.push(cand);
        }
      } else if (msg.fromRole === 'obs' && msg.obsId && obsPeers[msg.obsId]) {
        await obsPeers[msg.obsId].addIceCandidate(new RTCIceCandidate(msg.candidate));
      }
      return;
    }

    // Richiesta stream da OBS Studio (view-studio.html)
    if (msg.type === 'studio-obs-request' && msg.obsId) {
      await handleObsRequest(msg.obsId, msg.slot === 'mix' ? 'mix' : (parseInt(msg.slot, 10) || 0));
      return;
    }

    if (msg.type === 'studio-answer' && msg.fromRole === 'obs' && msg.obsId && obsPeers[msg.obsId]) {
      await obsPeers[msg.obsId].setRemoteDescription(new RTCSessionDescription(msg.sdp));
      return;
    }

    if (msg.type === 'studio-peer-left' && msg.role === 'ospite') {
      cleanupGuest(msg.slot, 'Disconnesso');
    }
  };
}

// === 4. GESTIONE COLLEGAMENTO OSPITI (MIX-MINUS NATIVO) ===
async function acceptGuest(slot) {
  const g = guests[slot];
  if (!g) return;
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();

  if (g.pc) { try { g.pc.close(); } catch (e) {} }
  g.pendingCandidates = [];

  const pc = new RTCPeerConnection(ICE_SERVERS);
  g.pc = pc;

  // Invia all'ospite solo il flusso della Regia (Mix-Minus: nessun rientro della sua voce)
  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  // Riceve audio e video dall'ospite
  pc.ontrack = (event) => {
    const remoteStream = event.streams[0];
    if (!remoteStream || g.stream === remoteStream) return;
    g.stream = remoteStream;

    const vid = document.getElementById('video-' + slot);
    vid.srcObject = remoteStream;

    // Collega l'audio dell'ospite al VU meter e al bus Traccia 2 (02_Ospiti)
    if (audioCtx && remoteStream.getAudioTracks().length > 0) {
      const src = audioCtx.createMediaStreamSource(remoteStream);
      const gain = audioCtx.createGain();
      gain.gain.value = 1.0;
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;

      src.connect(gain);
      gain.connect(analyser);
      gain.connect(guestsRecDest);

      g.gainNode = gain;
      g.analyser = analyser;
    }

    setSlotStatus(slot, 'In Onda / Collegato', 'live');
    if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'studio-slot-live', targetRole: 'obs', slot: slot })); }
    document.getElementById('btnAccept-' + slot).disabled = true;
    document.getElementById('btnHangup-' + slot).disabled = false;
  };

  pc.onicecandidate = (event) => {
    if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'studio-ice',
        targetRole: 'ospite',
        targetSlot: slot,
        fromRole: 'regia',
        candidate: event.candidate
      }));
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
      cleanupGuest(slot, 'Connessione persa');
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  ws.send(JSON.stringify({
    type: 'studio-offer',
    targetRole: 'ospite',
    targetSlot: slot,
    sdp: pc.localDescription
  }));

  setSlotStatus(slot, 'Connessione...', 'waiting');
}

function setGuestGain(slot, val) {
  const v = parseFloat(val);
  const vid = document.getElementById('video-' + slot);
  if (vid) vid.volume = Math.min(1, v);
  if (guests[slot] && guests[slot].gainNode) {
    guests[slot].gainNode.gain.value = v;
  }
}

function hangupGuest(slot) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'studio-hangup', targetRole: 'ospite', targetSlot: slot }));
  }
  cleanupGuest(slot, 'Chiuso');
}

function cleanupGuest(slot, reason) {
  const g = guests[slot];
  if (!g) return;
  if (g.pc) { try { g.pc.close(); } catch (e) {} g.pc = null; }
  g.stream = null;
  g.analyser = null;
  g.gainNode = null;
  g.waiting = false;
  const vid = document.getElementById('video-' + slot);
  if (vid) vid.srcObject = null;
  setSlotStatus(slot, reason || 'Libero', '');
  document.getElementById('btnAccept-' + slot).disabled = true;
  document.getElementById('btnHangup-' + slot).disabled = true;
}

// === 5. INVIO FLUSSI A OBS STUDIO (view-studio.html) ===
async function handleObsRequest(obsId, slot) {
  ensureLiveMixBus();
  let streamToSend = null;
  if (slot === 'mix') {
    streamToSend = liveMixDest ? liveMixDest.stream : null;
  } else if (slot === 0) {
    streamToSend = localStream;
  } else if (guests[slot]) {
    streamToSend = guests[slot].stream;
  }
  if (!streamToSend) return;

  if (obsPeers[obsId]) { try { obsPeers[obsId].close(); } catch (e) {} }
  const pc = new RTCPeerConnection(ICE_SERVERS);
  obsPeers[obsId] = pc;

  streamToSend.getTracks().forEach(t => pc.addTrack(t, streamToSend));

  pc.onicecandidate = (e) => {
    if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'studio-ice',
        targetRole: 'obs',
        obsId: obsId,
        fromRole: 'regia',
        candidate: e.candidate
      }));
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  ws.send(JSON.stringify({
    type: 'studio-offer',
    targetRole: 'obs',
    obsId: obsId,
    sdp: pc.localDescription
  }));
}
// === 6. REGISTRATORE WAV NATIVO A 2 TRACCE SINCRONIZZATE ===
function buildWavHeader(dataBytes, sampleRate) {
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);            // PCM lineare non compresso
  view.setUint16(22, 1, true);            // 1 canale (Mono) per file
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);           // 16 bit
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buffer);
}

function floatTo16BitPCM(float32Arr) {
  const out = new Int16Array(float32Arr.length);
  for (let i = 0; i < float32Arr.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Arr[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return new Uint8Array(out.buffer);
}

async function startRecording() {
  if (isRecording) return;
  if (!audioCtx) { alert('Effettua prima il login in Regia.'); return; }
  if (audioCtx.state === 'suspended') await audioCtx.resume();

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const nameRegia = `01_Regia_${ts}.wav`;
  const nameOspiti = `02_Ospiti_${ts}.wav`;

  useDiskStreaming = false;
  writableRegia = null;
  writableOspiti = null;
  ramChunksRegia = [];
  ramChunksOspiti = [];
  recSamplesCount = 0;

  // Scrittura continua su disco per Opera/Chrome/Edge Desktop
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      const fileRegia = await dirHandle.getFileHandle(nameRegia, { create: true });
      const fileOspiti = await dirHandle.getFileHandle(nameOspiti, { create: true });
      writableRegia = await fileRegia.createWritable();
      writableOspiti = await fileOspiti.createWritable();

      const initHeader = buildWavHeader(0, audioCtx.sampleRate);
      await writableRegia.write(initHeader);
      await writableOspiti.write(initHeader);
      useDiskStreaming = true;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }

  // Canale 0 = Regia, Canale 1 = Ospiti
  const merger = audioCtx.createChannelMerger(2);
  regiaRecDest.connect(merger, 0, 0);
  guestsRecDest.connect(merger, 0, 1);

  scriptProcessor = audioCtx.createScriptProcessor(4096, 2, 2);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  merger.connect(scriptProcessor);
  scriptProcessor.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  scriptProcessor.onaudioprocess = (e) => {
    if (!isRecording) return;
    const chRegia = e.inputBuffer.getChannelData(0);
    const chOspiti = e.inputBuffer.getChannelData(1);

    const pcmRegia = floatTo16BitPCM(chRegia);
    const pcmOspiti = floatTo16BitPCM(chOspiti);
    recSamplesCount += chRegia.length;

    if (useDiskStreaming && writableRegia && writableOspiti) {
      writableRegia.write(pcmRegia).catch(() => {});
      writableOspiti.write(pcmOspiti).catch(() => {});
    } else {
      ramChunksRegia.push(pcmRegia);
      ramChunksOspiti.push(pcmOspiti);
    }
  };

  isRecording = true;
  recStartTime = Date.now();
  document.getElementById('btnStartRec').disabled = true;
  document.getElementById('btnStopRec').disabled = false;
  const badge = document.getElementById('recBadge');
  badge.textContent = useDiskStreaming ? 'REC SU DISCO' : 'REC IN RAM';
  badge.className = 'badge rec';

  recTimerInterval = setInterval(() => {
    const sec = Math.floor((Date.now() - recStartTime) / 1000);
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    document.getElementById('recTimer').textContent = `${h}:${m}:${s}`;
  }, 500);
}

async function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  clearInterval(recTimerInterval);

  if (scriptProcessor) {
    try { scriptProcessor.disconnect(); } catch (e) {}
    scriptProcessor = null;
  }

  const dataBytes = recSamplesCount * 2;
  const finalHeader = buildWavHeader(dataBytes, audioCtx.sampleRate);
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (useDiskStreaming && writableRegia && writableOspiti) {
    // Aggiorna i primi 44 byte dell'header WAV con la lunghezza reale
    await writableRegia.write({ type: 'write', position: 0, data: finalHeader });
    await writableOspiti.write({ type: 'write', position: 0, data: finalHeader });
    await writableRegia.close();
    await writableOspiti.close();
    writableRegia = null;
    writableOspiti = null;
    alert('Registrazione salvata direttamente nella cartella scelta!');
  } else {
    downloadWavBlob([finalHeader, ...ramChunksRegia], `01_Regia_${ts}.wav`);
    setTimeout(() => {
      downloadWavBlob([finalHeader, ...ramChunksOspiti], `02_Ospiti_${ts}.wav`);
    }, 600);
    ramChunksRegia = [];
    ramChunksOspiti = [];
  }

  document.getElementById('btnStartRec').disabled = false;
  document.getElementById('btnStopRec').disabled = true;
  const badge = document.getElementById('recBadge');
  badge.textContent = 'SALVATO';
  badge.className = 'badge ok';
}

function downloadWavBlob(parts, filename) {
  const blob = new Blob(parts, { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 2000);
}



// ============================================================================
// SEZIONE 7: DIRETTA RADIO LIVE DA STUDIO E FLUSSO AUDIO UNICO PER OBS (?slot=mix)
// ============================================================================
let liveMixDest = null;       // MediaStreamDestination con mix Regia + Ospiti
let liveRecorder = null;      // MediaRecorder WebM/Opus inviato a server.js
let isLiveOnAir = false;      // Stato diretta radio attiva

// Crea il bus mix unico appena audioCtx e pronto
function ensureLiveMixBus() {
  if (!audioCtx || liveMixDest) return;
  liveMixDest = audioCtx.createMediaStreamDestination();
  if (regiaRecDest) regiaRecDest.connect(liveMixDest);
  if (guestsRecDest) guestsRecDest.connect(liveMixDest);
}

// Attiva o ferma la messa in onda diretta verso /live-stream su server.js
async function toggleLiveStream() {
  if (!audioCtx) { alert('Effettua prima il login in Regia.'); return; }
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  ensureLiveMixBus();

  const btn = document.getElementById('btnLive');

  if (!isLiveOnAir) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      alert('WebSocket non connesso al server.');
      return;
    }
    // Avvisa server.js di passare da AutoDJ a Diretta Live
    ws.send(JSON.stringify({ type: 'start', mode: 'live', pass: regiaPass }));

    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    liveRecorder = new MediaRecorder(liveMixDest.stream, { mimeType: mime, audioBitsPerSecond: 128000 });

    liveRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0 && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(e.data);
      }
    };

    liveRecorder.start(250);
    isLiveOnAir = true;
    btn.textContent = '🔴 IN ONDA (Ferma Diretta)';
    btn.className = 'danger';
  } else {
    if (liveRecorder && liveRecorder.state !== 'inactive') {
      liveRecorder.stop();
    }
    liveRecorder = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stop' }));
    }
    isLiveOnAir = false;
    btn.textContent = '📡 Vai in Diretta';
    btn.className = 'primary';
  }
}





