/**
 * ============================================================================
 * CRE-ATTIVI ON AIR - REGIA PRINCIPALE (regia.js)
 * Ideazione e sviluppo: P.Garè per Cre-attivi OnAir
 * ============================================================================
 * Architettura modulare:
 * - MODULO 1: Autenticazione, Orologio e Connessione WebSocket
 * - MODULO 2: Grafo Audio (WebAudio API 48 kHz), Microfono, Effetti Voce & Ducking
 * - MODULO 3: Speaker I.A. (ElevenLabs API + Sintesi Vocale Browser)
 * - MODULO 4: Regia Musicale, Playlist & 4 Pad Jingle Persistenti (Foglio Google)
 * - MODULO 5: Palinsesto & Puntate via Modulo Google (anti-riavvio Render)
 * - MODULO 6: Studio Ospiti WebRTC (Slot 1..3 unificati con ospite-studio.html) + OBS Mix
 * - MODULO 7: Diretta Live (/live-stream), Registratore WAV 2 Tracce & Chat Live
 * ============================================================================
 */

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

let regiaPass = '';
let ws = null;

// Nodi WebAudio API
let audioCtx = null;
let micStream = null;
let micGainNode = null;
let musicGainNode = null;
let jingleGainNode = null;
let aiGainNode = null;
let guestsBusGain = null;
let masterMixDest = null;     // Somma completa per la diretta radio (/live-stream)
let monitorAudioEl = null;    // Ascolto onda /live-stream in cuffia

// Analizzatori VU Meter
let anMic = null, anMusic = null, anGuest = null, anMaster = null;

// Stato Microfono, Diretta e Registrazione WAV
let isTalkActive = false;
let isOnAir = false;
let isRecordingWav = false;
let liveRecorder = null;
let wavProcessor = null;
let wavSamples = 0;
let wavDiskMode = false;
let wavWriter1 = null, wavWriter2 = null;
let wavRam1 = [], wavRam2 = [];
let recStartTs = 0, recTimerId = null;

// Playlist musicale e Jingle
let playlistTracks = [];
let currentTrackIdx = -1;
const jingleAudios = [null, null, null, null];

// Stato Ospiti WebRTC (slot 1, 2, 3) e OBS
let regiaCamStream = null;
let regiaCamOn = true;
const studioGuests = {
  1: { pc: null, stream: null, name: 'Ospite 1', pendingIce: [], gain: null },
  2: { pc: null, stream: null, name: 'Ospite 2', pendingIce: [], gain: null },
  3: { pc: null, stream: null, name: 'Ospite 3', pendingIce: [], gain: null }
};
const obsPeers = {};

// Avviso anti-chiusura durante Diretta o REC
window.addEventListener('beforeunload', (e) => {
  if (isOnAir || isRecordingWav) {
    e.preventDefault();
    e.returnValue = 'Diretta o Registrazione in corso! Vuoi davvero uscire?';
  }
});

// ============================================================================
// MODULO 1: AUTENTICAZIONE, OROLOGIO & WEBSOCKET
// ============================================================================

document.getElementById('btnUnlockRegia').onclick = async () => {
  const pass = document.getElementById('regiaPassInput').value.trim();
  if (!pass) return;
  regiaPass = pass;
  document.getElementById('lockError').textContent = 'Verifica credenziali...';

  // Verifica password tramite endpoint protetto /api/restart-autodj oppure studio-register
  connectRegiaWs();
};

function connectRegiaWs() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${window.location.host}`);

  ws.onopen = () => {
    const b = document.getElementById('wsStatusBadge');
    b.textContent = 'Server Connesso';
    b.className = 'badge ok';
    // Registra questa sessione sia per la chat studio sia per il routing ospiti studio-*
    ws.send(JSON.stringify({ type: 'studio-register', role: 'regia', pass: regiaPass }));
  };

  ws.onclose = () => {
    const b = document.getElementById('wsStatusBadge');
    b.textContent = 'Riconnessione...';
    b.className = 'badge';
    setTimeout(connectRegiaWs, 2500);
  };

  ws.onmessage = async (ev) => {
    if (typeof ev.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }

    // Esito autenticazione Regia
    if (msg.type === 'studio-auth-error') {
      document.getElementById('lockError').textContent = 'Password Regia errata!';
      return;
    }
    if (msg.type === 'studio-auth-ok') {
      document.getElementById('regiaLock').style.display = 'none';
      await initRegiaConsole();
      ws.send(JSON.stringify({ type: 'studio-regia-ready' }));
      return;
    }

    // Messaggi Chat Live (storico e nuovi messaggi)
    if (msg.type === 'chat_history' && Array.isArray(msg.messages)) {
      const box = document.getElementById('regiaChatBox');
      box.innerHTML = '';
      msg.messages.forEach(appendChatLine);
      return;
    }
    if (msg.type === 'chat') {
      appendChatLine(msg);
      return;
    }

    // Gestione segnalazione Ospiti & OBS (protocollo unificato studio-*)
    if (msg.type && msg.type.startsWith('studio-')) {
      await handleStudioSignaling(msg);
    }
  };
}

// Inizializza tutti i moduli dopo lo sblocco password
async function initRegiaConsole() {
  await initAudioEngine();
  await initRegiaCamera();
  await populateMediaDevices();
  await loadServerFileLists();
  await loadJinglesFromServer();
  await loadPalinsestoFromServer();
  startClockAndStatusPolling();
}

// ============================================================================
// MODULO 2: GRAFO AUDIO (48 kHz), MICROFONO, EFFETTI VOCE & AUTO-DUCKING
// ============================================================================

async function initAudioEngine() {
  if (audioCtx) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AudioCtx({ sampleRate: 48000 });

  // Nodi gain principali
  micGainNode = audioCtx.createGain();
  micGainNode.gain.value = 0; // Muto finche non si preme TALK

  musicGainNode = audioCtx.createGain();
  musicGainNode.gain.value = parseFloat(document.getElementById('musicVol').value);

  jingleGainNode = audioCtx.createGain();
  jingleGainNode.gain.value = 1.0;

  aiGainNode = audioCtx.createGain();
  aiGainNode.gain.value = 1.0;

  guestsBusGain = audioCtx.createGain();
  guestsBusGain.gain.value = 1.0;

  // Bus Master di uscita per la Diretta Live (/live-stream)
  masterMixDest = audioCtx.createMediaStreamDestination();

  // Analizzatori VU Meter
  anMic = audioCtx.createAnalyser(); anMic.fftSize = 256;
  anMusic = audioCtx.createAnalyser(); anMusic.fftSize = 256;
  anGuest = audioCtx.createAnalyser(); anGuest.fftSize = 256;
  anMaster = audioCtx.createAnalyser(); anMaster.fftSize = 256;

  // Collegamenti al Master Mix (va in onda) e agli analizzatori
  micGainNode.connect(anMic);
  micGainNode.connect(masterMixDest);

  musicGainNode.connect(anMusic);
  musicGainNode.connect(masterMixDest);
  musicGainNode.connect(audioCtx.destination); // Ascolto musica in regia

  jingleGainNode.connect(anMusic);
  jingleGainNode.connect(masterMixDest);
  jingleGainNode.connect(audioCtx.destination);

  aiGainNode.connect(anMaster);
  aiGainNode.connect(masterMixDest);
  aiGainNode.connect(audioCtx.destination);

  guestsBusGain.connect(anGuest);
  guestsBusGain.connect(masterMixDest);

  // Collega il player HTML5 <audio id="musicPlayer"> al grafo WebAudio
  const playerEl = document.getElementById('musicPlayer');
  const playerSrc = audioCtx.createMediaElementSource(playerEl);
  playerSrc.connect(musicGainNode);

  // Acquisisce microfono iniziale
  await setupMicrophoneStream();
  requestAnimationFrame(renderVuMetersLoop);
}

async function setupMicrophoneStream(deviceId) {
  if (micStream) {
    micStream.getTracks().forEach(t => t.stop());
  }
  const constraints = {
    audio: deviceId
      ? { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true }
      : { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false
  };
  try {
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
    const src = audioCtx.createMediaStreamSource(micStream);

    // Catena effetti voce leggera (Filtro Radio FM / Profonda / Megafono)
    const filter = audioCtx.createBiquadFilter();
    const fx = document.getElementById('voiceFx').value;
    if (fx === 'radio') {
      filter.type = 'lowshelf'; filter.frequency.value = 180; filter.gain.value = 8;
    } else if (fx === 'deep') {
      filter.type = 'lowpass'; filter.frequency.value = 900;
    } else if (fx === 'robot') {
      filter.type = 'bandpass'; filter.frequency.value = 1400; filter.Q.value = 4;
    } else {
      filter.type = 'allpass';
    }

    src.connect(filter);
    filter.connect(micGainNode);
  } catch (e) {
    console.warn('Microfono non disponibile:', e.message);
  }
}

document.getElementById('micSelect').onchange = (e) => setupMicrophoneStream(e.target.value);
document.getElementById('voiceFx').onchange = () => setupMicrophoneStream(document.getElementById('micSelect').value);
document.getElementById('micVol').oninput = (e) => {
  if (isTalkActive && micGainNode) micGainNode.gain.value = parseFloat(e.target.value);
};

// Pulsante TALK (attiva microfono e abbassa automaticamente la musica con Auto-Ducking)
document.getElementById('btnTalk').onclick = async () => {
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
  isTalkActive = !isTalkActive;
  const btn = document.getElementById('btnTalk');
  const targetMicVol = parseFloat(document.getElementById('micVol').value);
  const baseMusicVol = parseFloat(document.getElementById('musicVol').value);
  const duckVol = parseFloat(document.getElementById('duckLevel').value);

  if (isTalkActive) {
    micGainNode.gain.setTargetAtTime(targetMicVol, audioCtx.currentTime, 0.03);
    musicGainNode.gain.setTargetAtTime(Math.min(baseMusicVol, duckVol), audioCtx.currentTime, 0.08);
    btn.textContent = '🔴 MICROFONO IN ONDA (TALK ATTIVO)';
    btn.className = 'btn-red';
  } else {
    micGainNode.gain.setTargetAtTime(0, audioCtx.currentTime, 0.03);
    musicGainNode.gain.setTargetAtTime(baseMusicVol, audioCtx.currentTime, 0.15);
    btn.textContent = '🎤 ATTIVA MICROFONO (TALK)';
    btn.className = '';
  }
};

function renderVuMetersLoop() {
  const calc = (an) => {
    if (!an) return 0;
    const arr = new Uint8Array(an.frequencyBinCount);
    an.getByteTimeDomainData(arr);
    let s = 0;
    for (let i = 0; i < arr.length; i++) { const v = (arr[i] - 128) / 128; s += v * v; }
    return Math.min(100, Math.round(Math.sqrt(s / arr.length) * 320));
  };
  document.getElementById('vuMic').style.width = calc(anMic) + '%';
  document.getElementById('vuMusic').style.width = calc(anMusic) + '%';
  document.getElementById('vuGuest').style.width = calc(anGuest) + '%';
  document.getElementById('vuMaster').style.width = Math.max(calc(anMic), calc(anMusic), calc(anGuest)) + '%';
  requestAnimationFrame(renderVuMetersLoop);
}

// ============================================================================
// MODULO 3: SPEAKER I.A. (ELEVENLABS + VOCE BROWSER)
// ============================================================================

let aiCurrentAudio = null;

document.getElementById('btnSpeakAi').onclick = async () => {
  const text = document.getElementById('aiText').value.trim();
  if (!text) return;
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();

  const engine = document.getElementById('aiEngine').value;
  if (engine === 'browser') {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'it-IT';
    window.speechSynthesis.speak(u);
    return;
  }

  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-regia-pass': regiaPass },
      body: JSON.stringify({
        text,
        voiceId: document.getElementById('aiVoice').value,
        apiKey: document.getElementById('elApiKey').value.trim()
      })
    });
    if (!res.ok) throw new Error('Errore TTS server');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    if (aiCurrentAudio) { aiCurrentAudio.pause(); }
    aiCurrentAudio = new Audio(url);
    const src = audioCtx.createMediaElementSource(aiCurrentAudio);
    src.connect(aiGainNode);
    aiCurrentAudio.play();
  } catch (e) {
    alert('Speaker I.A. non disponibile: ' + e.message);
  }
};

document.getElementById('btnStopAi').onclick = () => {
  window.speechSynthesis.cancel();
  if (aiCurrentAudio) { aiCurrentAudio.pause(); aiCurrentAudio = null; }
};

// ============================================================================
// MODULO 4: MUSICA, PLAYLIST & 4 PAD JINGLE PERSISTENTI (FOGLIO GOOGLE)
// ============================================================================

document.getElementById('musicVol').oninput = (e) => {
  if (!isTalkActive && musicGainNode) musicGainNode.gain.value = parseFloat(e.target.value);
};

document.getElementById('musicFiles').onchange = (e) => {
  const files = Array.from(e.target.files || []);
  files.forEach(f => playlistTracks.push({ name: f.name, url: URL.createObjectURL(f) }));
  renderPlaylist();
  if (currentTrackIdx === -1 && playlistTracks.length > 0) playTrackAt(0);
};

function renderPlaylist() {
  const ul = document.getElementById('playlist');
  ul.innerHTML = playlistTracks.map((t, i) =>
    `<li class="${i === currentTrackIdx ? 'active' : ''}" onclick="playTrackAt(${i})">${i + 1}. ${t.name}</li>`
  ).join('');
}

function playTrackAt(idx) {
  if (idx < 0 || idx >= playlistTracks.length) return;
  currentTrackIdx = idx;
  const p = document.getElementById('musicPlayer');
  p.src = playlistTracks[idx].url;
  p.play();
  renderPlaylist();
}

document.getElementById('btnPrev').onclick = () => playTrackAt(currentTrackIdx - 1);
document.getElementById('btnNext').onclick = () => playTrackAt(currentTrackIdx + 1);
document.getElementById('musicPlayer').onended = () => {
  if (document.getElementById('autoNext').checked && currentTrackIdx + 1 < playlistTracks.length) {
    playTrackAt(currentTrackIdx + 1);
  }
};

// Carica automaticamente i 4 Jingle dalla scheda Jingle (gid=349622705)
async function loadJinglesFromServer() {
  try {
    const pads = await (await fetch('/api/jingle')).json();
    pads.forEach(p => {
      const lbl = document.getElementById('jLabel' + p.pad);
      if (lbl) lbl.textContent = p.name || ('Jingle ' + p.pad);
      if (p.file) {
        setupJingleAudio(p.pad, p.file);
      }
    });
  } catch (e) { console.warn('Errore caricamento Jingle:', e); }
}

function setupJingleAudio(padNum, url) {
  const idx = padNum - 1;
  const audio = new Audio(url);
  audio.crossOrigin = 'anonymous';
  jingleAudios[idx] = audio;
  if (audioCtx) {
    try {
      const src = audioCtx.createMediaElementSource(audio);
      src.connect(jingleGainNode);
    } catch (e) {}
  }
}

for (let i = 1; i <= 4; i++) {
  document.getElementById('j' + i + 'File').onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    document.getElementById('jLabel' + i).textContent = f.name;
    setupJingleAudio(i, URL.createObjectURL(f));
  };
  document.getElementById('playJ' + i).onclick = async () => {
    if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
    const a = jingleAudios[i - 1];
    if (a) { a.currentTime = 0; a.play(); }
  };
  document.getElementById('stopJ' + i).onclick = () => {
    const a = jingleAudios[i - 1];
    if (a) { a.pause(); a.currentTime = 0; }
  };
}

// ============================================================================
// MODULO 5: PALINSESTO & PUNTATE (MODULO GOOGLE ANTI-RIAVVIO)
// ============================================================================

let palinsestoCache = {};

// Popola il menu a tendina con gli MP3 reali presenti in puntate/
async function loadServerFileLists() {
  try {
    const data = await (await fetch('/api/lista-file')).json();
    const sel = document.getElementById('palAddFile');
    sel.innerHTML = '<option value="">-- Nessun MP3 automatico (Solo Diretta) --</option>' +
      (data.puntate || []).map(f => `<option value="${f}">${f}</option>`).join('');
  } catch (e) {}
}

async function loadPalinsestoFromServer() {
  try {
    palinsestoCache = await (await fetch('/api/palinsesto')).json();
    renderPalinsestoDay();
  } catch (e) {
    document.getElementById('regiaPalList').textContent = 'Errore caricamento palinsesto.';
  }
}

function renderPalinsestoDay() {
  const day = document.getElementById('regiaPalDay').value;
  const list = palinsestoCache[day] || [];
  const box = document.getElementById('regiaPalList');
  if (!list.length) {
    box.innerHTML = '<div style="color:#94a3b8;">Nessun programma inserito per questo giorno.</div>';
    return;
  }
  box.innerHTML = list.map(item => `
    <div class="pal-item">
      <strong>${item.inizio}${item.fine ? ' - ' + item.fine : ''}</strong> · ${item.programma}
      ${item.speaker ? `<span style="color:#94a3b8;">(${item.speaker})</span>` : ''}
      ${item.file ? `<span style="color:#4ade80;font-size:0.74rem;"> [MP3: ${item.file}]</span>` : ''}
    </div>
  `).join('');
}

document.getElementById('regiaPalDay').onchange = renderPalinsestoDay;
document.getElementById('btnRefreshPal').onclick = async () => {
  await loadServerFileLists();
  await loadPalinsestoFromServer();
};

// Invia la nuova voce al Modulo Google tramite server.js
document.getElementById('btnSavePalForm').onclick = async () => {
  const giorno = document.getElementById('palAddDay').value;
  const inizio = document.getElementById('palAddStart').value;
  const fine = document.getElementById('palAddEnd').value;
  const programma = document.getElementById('palAddTitle').value.trim();
  const speaker = document.getElementById('palAddSpeaker').value.trim();
  const file = document.getElementById('palAddFile').value;

  if (!programma) { alert('Inserisci il titolo del programma.'); return; }

  const btn = document.getElementById('btnSavePalForm');
  btn.disabled = true;
  btn.textContent = 'Salvataggio...';

  try {
    const res = await fetch('/api/palinsesto/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-regia-pass': regiaPass },
      body: JSON.stringify({ giorno, inizio, fine, speaker, programma, file })
    });
    const out = await res.json();
    if (out.success) {
      document.getElementById('palAddTitle').value = '';
      if (out.palinsesto) {
        palinsestoCache = out.palinsesto;
        document.getElementById('regiaPalDay').value = giorno;
        renderPalinsestoDay();
      } else {
        await loadPalinsestoFromServer();
      }
    } else {
      alert(out.error || 'Errore salvataggio palinsesto');
    }
  } catch (e) {
    alert('Errore di rete: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '💾 Salva nel Foglio';
  }
};

// ============================================================================
// MODULO 6: STUDIO OSPITI WEBRTC (3 SLOT UNIFICATI) & OBS SOLO AUDIO MIX
// ============================================================================

async function initRegiaCamera(deviceId) {
  if (regiaCamStream) regiaCamStream.getTracks().forEach(t => t.stop());
  try {
    regiaCamStream = await navigator.mediaDevices.getUserMedia({
      video: deviceId
        ? { deviceId: { exact: deviceId }, width: { ideal: 480 }, height: { ideal: 270 }, frameRate: { ideal: 20 } }
        : { width: { ideal: 480 }, height: { ideal: 270 }, frameRate: { ideal: 20 } },
      audio: false
    });
    document.getElementById('regiaSelfVid').srcObject = regiaCamStream;
  } catch (e) {
    console.warn('Webcam regia non disponibile:', e.message);
  }
}

async function populateMediaDevices() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const micSel = document.getElementById('micSelect');
    const camSel = document.getElementById('regiaCamSelect');
    devs.forEach(d => {
      if (d.kind === 'audioinput' && d.label) {
        micSel.innerHTML += `<option value="${d.deviceId}">${d.label}</option>`;
      } else if (d.kind === 'videoinput' && d.label) {
        camSel.innerHTML += `<option value="${d.deviceId}">${d.label}</option>`;
      }
    });
    camSel.onchange = (e) => initRegiaCamera(e.target.value);
  } catch (e) {}
}

document.getElementById('btnToggleRegiaCam').onclick = () => {
  if (!regiaCamStream) return;
  regiaCamOn = !regiaCamOn;
  regiaCamStream.getVideoTracks().forEach(t => t.enabled = regiaCamOn);
  const b = document.getElementById('btnToggleRegiaCam');
  b.textContent = regiaCamOn ? 'Cam ON' : 'Cam OFF';
  b.className = regiaCamOn ? 'btn-green' : 'btn-amber';
};

// Copia link ospite-studio.html?slot=1..3 oppure link OBS view-studio.html?slot=mix
function copyStudioLink(target, btn) {
  const base = window.location.origin;
  const url = target === 'obs-mix'
    ? `${base}/view-studio.html?slot=mix`
    : `${base}/ospite-studio.html?slot=${target}`;
  navigator.clipboard.writeText(url).then(() => {
    const old = btn.textContent;
    btn.textContent = 'Copiato!';
    setTimeout(() => btn.textContent = old, 1400);
  });
}

// Costruisce lo stream di ritorno Mix-Minus per gli ospiti (Audio Master meno gli altri ospiti + Video Cam Regia)
function buildRegiaReturnStream() {
  const outStream = new MediaStream();
  if (micStream) {
    micStream.getAudioTracks().forEach(t => outStream.addTrack(t));
  }
  if (regiaCamStream) {
    regiaCamStream.getVideoTracks().forEach(t => outStream.addTrack(t));
  }
  return outStream;
}
async function handleStudioSignaling(msg) {
  if (msg.type === 'studio-register' && msg.role === 'ospite') {
    const slot = parseInt(msg.slot, 10);
    if (!studioGuests[slot]) return;
    studioGuests[slot].name = msg.name || ('Ospite ' + slot);
    document.getElementById('rtcLabel' + slot).textContent = studioGuests[slot].name;
    const st = document.getElementById('rtcState' + slot);
    st.textContent = 'In attesa di risposta...';
    st.className = 'rtc-status wait';
    document.getElementById('btnAcc' + slot).disabled = false;
    return;
  }

  if (msg.type === 'studio-answer' && msg.fromRole === 'ospite') {
    const slot = parseInt(msg.fromSlot, 10);
    const g = studioGuests[slot];
    if (!g || !g.pc) return;
    await g.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
    while (g.pendingIce.length) await g.pc.addIceCandidate(g.pendingIce.shift());
    return;
  }

  if (msg.type === 'studio-ice') {
    if (msg.fromRole === 'ospite') {
      const g = studioGuests[parseInt(msg.fromSlot, 10)];
      if (!g || !g.pc) return;
      const cand = new RTCIceCandidate(msg.candidate);
      if (g.pc.remoteDescription) await g.pc.addIceCandidate(cand);
      else g.pendingIce.push(cand);
    } else if (msg.fromRole === 'obs' && msg.obsId && obsPeers[msg.obsId]) {
      await obsPeers[msg.obsId].addIceCandidate(new RTCIceCandidate(msg.candidate));
    }
    return;
  }

  if (msg.type === 'studio-obs-request' && msg.obsId) {
    await handleObsMixRequest(msg.obsId);
    return;
  }

  if (msg.type === 'studio-answer' && msg.fromRole === 'obs' && msg.obsId && obsPeers[msg.obsId]) {
    await obsPeers[msg.obsId].setRemoteDescription(new RTCSessionDescription(msg.sdp));
    return;
  }

  if (msg.type === 'studio-peer-left' && msg.role === 'ospite') {
    cleanupStudioGuest(msg.slot, 'Disconnesso');
  }
}

async function acceptStudioGuest(slot) {
  const g = studioGuests[slot];
  if (!g) return;
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
  if (g.pc) { try { g.pc.close(); } catch (e) {} }
  g.pendingIce = [];

  const pc = new RTCPeerConnection(ICE_SERVERS);
  g.pc = pc;

  const retStream = buildRegiaReturnStream();
  retStream.getTracks().forEach(t => pc.addTrack(t, retStream));

  pc.ontrack = (ev) => {
    const remote = ev.streams[0];
    if (!remote || g.stream === remote) return;
    g.stream = remote;
    document.getElementById('rtcVid' + slot).srcObject = remote;

    if (audioCtx && remote.getAudioTracks().length > 0) {
      const src = audioCtx.createMediaStreamSource(remote);
      const gain = audioCtx.createGain();
      gain.gain.value = parseFloat(document.getElementById('rtcVol' + slot).value);
      src.connect(gain);
      gain.connect(guestsBusGain);
      g.gain = gain;
    }

    const st = document.getElementById('rtcState' + slot);
    st.textContent = '🟢 Collegato in onda';
    st.className = 'rtc-status on';
    document.getElementById('btnAcc' + slot).disabled = true;
    document.getElementById('btnChiudi' + slot).disabled = false;

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'studio-slot-live', targetRole: 'obs', slot: 'mix' }));
    }
  };

  pc.onicecandidate = (e) => {
    if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'studio-ice', targetRole: 'ospite', targetSlot: slot, fromRole: 'regia', candidate: e.candidate }));
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.send(JSON.stringify({ type: 'studio-offer', targetRole: 'ospite', targetSlot: slot, sdp: pc.localDescription }));
}

function hangupStudioGuest(slot) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'studio-hangup', targetRole: 'ospite', targetSlot: slot }));
  }
  cleanupStudioGuest(slot, 'Chiuso');
}

function cleanupStudioGuest(slot, label) {
  const g = studioGuests[slot];
  if (!g) return;
  if (g.pc) { try { g.pc.close(); } catch (e) {} g.pc = null; }
  g.stream = null;
  g.gain = null;
  document.getElementById('rtcVid' + slot).srcObject = null;
  const st = document.getElementById('rtcState' + slot);
  st.textContent = label || 'Libero';
  st.className = 'rtc-status';
  document.getElementById('btnAcc' + slot).disabled = true;
  document.getElementById('btnChiudi' + slot).disabled = true;
}

for (let s = 1; s <= 3; s++) {
  document.getElementById('rtcVol' + s).oninput = (e) => {
    const v = parseFloat(e.target.value);
    document.getElementById('rtcVid' + s).volume = Math.min(1, v);
    if (studioGuests[s].gain) studioGuests[s].gain.gain.value = v;
  };
}

// Invia a OBS Studio solo il bus audio mixato (Regia + Musica + Jingle + Ospiti)
async function handleObsMixRequest(obsId) {
  if (!masterMixDest) return;
  if (obsPeers[obsId]) { try { obsPeers[obsId].close(); } catch (e) {} }
  const pc = new RTCPeerConnection(ICE_SERVERS);
  obsPeers[obsId] = pc;
  masterMixDest.stream.getTracks().forEach(t => pc.addTrack(t, masterMixDest.stream));

  pc.onicecandidate = (e) => {
    if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'studio-ice', targetRole: 'obs', obsId, fromRole: 'regia', candidate: e.candidate }));
    }
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.send(JSON.stringify({ type: 'studio-offer', targetRole: 'obs', obsId, sdp: pc.localDescription }));
}

document.getElementById('btnLoadVdo').onclick = () => {
  const u = document.getElementById('vdoUrl').value.trim();
  if (u) document.getElementById('vdoFrame').src = u;
};

// ============================================================================
// MODULO 7: DIRETTA LIVE (/live-stream), WAV 2 TRACCE SU DISCO & CHAT LIVE
// ============================================================================

document.getElementById('btnOnAir').onclick = async () => {
  if (!isOnAir) {
    if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
    ws.send(JSON.stringify({ type: 'start', mode: 'live', pass: regiaPass }));
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    liveRecorder = new MediaRecorder(masterMixDest.stream, { mimeType: mime, audioBitsPerSecond: 128000 });
    liveRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0 && ws && ws.readyState === WebSocket.OPEN) ws.send(e.data);
    };
    liveRecorder.start(250);
    isOnAir = true;
    document.getElementById('btnOnAir').textContent = '⏹ FERMA DIRETTA';
    document.getElementById('status').textContent = 'Stato: 🔴 IN ONDA LIVE';
    if (!isRecordingWav) await startWavTwoTracks();
  } else {
    if (liveRecorder && liveRecorder.state !== 'inactive') liveRecorder.stop();
    ws.send(JSON.stringify({ type: 'stop' }));
    isOnAir = false;
    document.getElementById('btnOnAir').textContent = '📡 VAI IN ONDA (Live + REC)';
    document.getElementById('status').textContent = 'Stato: AutoDJ attiva';
    if (isRecordingWav) await stopWavTwoTracks();
  }
};

document.getElementById('btnRecOnly').onclick = async () => {
  if (!isRecordingWav) await startWavTwoTracks();
  else await stopWavTwoTracks();
};

function makeWavHeader(bytes, rate) {
  const b = new ArrayBuffer(44);
  const v = new DataView(b);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, bytes, true);
  return new Uint8Array(b);
}

function f32ToPcm16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return new Uint8Array(out.buffer);
}

async function startWavTwoTracks() {
  if (isRecordingWav) return;
  if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  wavDiskMode = false; wavWriter1 = null; wavWriter2 = null; wavRam1 = []; wavRam2 = []; wavSamples = 0;

  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      const f1 = await dir.getFileHandle(`01_Regia_${ts}.wav`, { create: true });
      const f2 = await dir.getFileHandle(`02_Ospiti_Musica_${ts}.wav`, { create: true });
      wavWriter1 = await f1.createWritable();
      wavWriter2 = await f2.createWritable();
      const h0 = makeWavHeader(0, audioCtx.sampleRate);
      await wavWriter1.write(h0);
      await wavWriter2.write(h0);
      wavDiskMode = true;
    } catch (e) { if (e.name === 'AbortError') return; }
  }

  // Traccia 1 = Microfono Regia | Traccia 2 = Ospiti + Musica + Jingle + IA
  const merger = audioCtx.createChannelMerger(2);
  micGainNode.connect(merger, 0, 0);
  guestsBusGain.connect(merger, 0, 1);
  musicGainNode.connect(merger, 0, 1);
  jingleGainNode.connect(merger, 0, 1);
  aiGainNode.connect(merger, 0, 1);

  wavProcessor = audioCtx.createScriptProcessor(4096, 2, 2);
  const muteOut = audioCtx.createGain(); muteOut.gain.value = 0;
  merger.connect(wavProcessor);
  wavProcessor.connect(muteOut);
  muteOut.connect(audioCtx.destination);

  wavProcessor.onaudioprocess = (e) => {
    if (!isRecordingWav) return;
    const c1 = f32ToPcm16(e.inputBuffer.getChannelData(0));
    const c2 = f32ToPcm16(e.inputBuffer.getChannelData(1));
    wavSamples += e.inputBuffer.length;
    if (wavDiskMode && wavWriter1 && wavWriter2) {
      wavWriter1.write(c1).catch(() => {});
      wavWriter2.write(c2).catch(() => {});
    } else {
      wavRam1.push(c1); wavRam2.push(c2);
    }
  };

  isRecordingWav = true;
  recStartTs = Date.now();
  document.getElementById('btnRecOnly').textContent = '⏹ Stop REC WAV';
  document.getElementById('btnRecOnly').className = 'btn-amber';
  recTimerId = setInterval(() => {
    const s = Math.floor((Date.now() - recStartTs) / 1000);
    document.getElementById('recTimer').textContent =
      [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map(n => String(n).padStart(2, '0')).join(':');
  }, 500);
}

async function stopWavTwoTracks() {
  if (!isRecordingWav) return;
  isRecordingWav = false;
  clearInterval(recTimerId);
  if (wavProcessor) { try { wavProcessor.disconnect(); } catch (e) {} wavProcessor = null; }

  const hFinal = makeWavHeader(wavSamples * 2, audioCtx.sampleRate);
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (wavDiskMode && wavWriter1 && wavWriter2) {
    await wavWriter1.write({ type: 'write', position: 0, data: hFinal });
    await wavWriter2.write({ type: 'write', position: 0, data: hFinal });
    await wavWriter1.close();
    await wavWriter2.close();
  } else {
    [ { p: [hFinal, ...wavRam1], n: `01_Regia_${ts}.wav` },
      { p: [hFinal, ...wavRam2], n: `02_Ospiti_Musica_${ts}.wav` } ].forEach((item, idx) => {
      setTimeout(() => {
        const u = URL.createObjectURL(new Blob(item.p, { type: 'audio/wav' }));
        const a = document.createElement('a'); a.href = u; a.download = item.n; a.click();
      }, idx * 500);
    });
  }
  document.getElementById('btnRecOnly').textContent = '⏺ Registra WAV (2 Tracce)';
  document.getElementById('btnRecOnly').className = 'btn-blue';
}

document.getElementById('btnRestartAutoDj').onclick = async () => {
  await fetch('/api/restart-autodj', { method: 'POST', headers: { 'x-regia-pass': regiaPass } });
};

document.getElementById('btnMonitorOnda').onclick = () => {
  const b = document.getElementById('btnMonitorOnda');
  if (!monitorAudioEl) {
    monitorAudioEl = new Audio('/live-stream?t=' + Date.now());
    monitorAudioEl.play();
    b.textContent = '🔇 Stop Onda';
    b.className = 'btn-amber';
  } else {
    monitorAudioEl.pause(); monitorAudioEl = null;
    b.textContent = '🎧 Ascolta Onda';
    b.className = '';
  }
};

function appendChatLine(m) {
  const box = document.getElementById('regiaChatBox');
  const div = document.createElement('div');
  div.className = m.isStudio ? 'chat-msg studio' : 'chat-msg';
  div.innerHTML = `<strong>${m.isStudio ? '🎙️ ' : ''}${m.author}:</strong> ${m.text}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function sendRegiaChat() {
  const inp = document.getElementById('regiaChatInput');
  const text = inp.value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'chat', author: 'Regia Studio', text, isStudio: true, pass: regiaPass }));
  inp.value = '';
}

function startClockAndStatusPolling() {
  setInterval(() => {
    document.getElementById('regiaClock').textContent = new Date().toLocaleTimeString('it-IT');
  }, 1000);

  setInterval(async () => {
    try {
      const st = await (await fetch('/api/radio-status')).json();
      document.getElementById('radioEngineStatus').textContent =
        `Motore: ${st.source.toUpperCase()} · In onda: ${st.track || '---'} · Ascoltatori: ${st.listeners || 0}`;
    } catch (e) {}
  }, 5000);
}

