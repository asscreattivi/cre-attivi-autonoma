let ws = null;
let regiaPass = sessionStorage.getItem('regiaPass') || '';
if (regiaPass === 'regia') { document.getElementById('regiaLock').style.display = 'none'; connectWS(); }
document.getElementById('btnUnlockRegia').onclick = () => {
  const val = document.getElementById('regiaPassInput').value;
  if (val === 'regia') {
    regiaPass = val;
    sessionStorage.setItem('regiaPass', val);
    document.getElementById('regiaLock').style.display = 'none';
  connectWS();
  } else {
    alert('Password errata');
  }
};
let audioCtx, destNode, recDestNode, recMerger, studioOnlyGain, masterGain, micGain, musicGain, guestGain, guestAnalyser;
let micRawNode, micEffectOut, micAnalyser, musicAnalyser, masterAnalyser;
let mediaRecorder, broadcastMode = null;
let micActive = false, playlistFiles = [], currentTrack = 0;

const musicPlayer = document.getElementById('musicPlayer');
const statusEl = document.getElementById('status');

async function initAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    return;
  }
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  destNode = audioCtx.createMediaStreamDestination();
  recDestNode = audioCtx.createMediaStreamDestination();
  recMerger = audioCtx.createChannelMerger(2);
  recMerger.connect(recDestNode);
  studioOnlyGain = audioCtx.createGain();
  studioOnlyGain.connect(recMerger, 0, 1);
  window.recMicDest = audioCtx.createMediaStreamDestination();
  window.recMusicDest = audioCtx.createMediaStreamDestination();
  window.recVdoDest = audioCtx.createMediaStreamDestination();
  window.rtcSlots = {};
  masterGain = audioCtx.createGain();
  masterGain.connect(destNode);

  micAnalyser = audioCtx.createAnalyser();
  musicAnalyser = audioCtx.createAnalyser();
  masterAnalyser = audioCtx.createAnalyser();
  masterGain.connect(masterAnalyser);

  const musicSrc = audioCtx.createMediaElementSource(musicPlayer);
  musicGain = audioCtx.createGain();
  musicGain.gain.value = parseFloat(document.getElementById('musicVol').value);
  musicSrc.connect(musicGain);
  musicGain.connect(musicAnalyser);
  musicGain.connect(masterGain); musicGain.connect(studioOnlyGain); if (window.recMusicDest) musicGain.connect(window.recMusicDest);
  musicGain.connect(audioCtx.destination);

  micGain = audioCtx.createGain();
  micGain.gain.value = 0;
  micGain.connect(micAnalyser);
  micGain.connect(masterGain); micGain.connect(studioOnlyGain); if (window.recMicDest) micGain.connect(window.recMicDest);
  micGain.connect(audioCtx.destination);

  await setupMicrophone(document.getElementById('micSelect').value);
  requestAnimationFrame(updateMeters);
}

async function setupMicrophone(deviceId) {
  try {
    if (micRawNode && micRawNode.mediaStream) micRawNode.mediaStream.getTracks().forEach(t => t.stop());
    const constraints = { audio: deviceId ? { deviceId: { ideal: deviceId } } : true };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (micRawNode) micRawNode.disconnect();
    micRawNode = audioCtx.createMediaStreamSource(stream);
    applyVoiceFx(document.getElementById('voiceFx').value);
  } catch (e) {
    statusEl.textContent = 'Avviso Mic (solo musica attiva): ' + e.message;
  }
}

function applyVoiceFx(type) {
  if (!audioCtx || !micRawNode) return;
  if (micEffectOut) micEffectOut.disconnect();
  if (type === 'radio') {
    const hp = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 120;
    const boost = audioCtx.createBiquadFilter(); boost.type = 'peaking'; boost.frequency.value = 3200; boost.gain.value = 6;
    const comp = audioCtx.createDynamicsCompressor();
    micRawNode.connect(hp); hp.connect(boost); boost.connect(comp); comp.connect(micGain);
    micEffectOut = comp;
  } else if (type === 'deep') {
    const low = audioCtx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 220; low.gain.value = 10;
    micRawNode.connect(low); low.connect(micGain);
    micEffectOut = low;
  } else if (type === 'robot') {
    const bp = audioCtx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1400; bp.Q.value = 3;
    micRawNode.connect(bp); bp.connect(micGain);
    micEffectOut = bp;
  } else {
    micRawNode.connect(micGain);
    micEffectOut = micRawNode;
  }
}

async function loadMicDevices() {
  try {
    await navigator.mediaDevices.getUserMedia({ audio: true });
    const devices = await navigator.mediaDevices.enumerateDevices();
    const sel = document.getElementById('micSelect');
    sel.innerHTML = '';
    devices.filter(d => d.kind === 'audioinput').forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId; opt.textContent = d.label || `Microfono ${idx + 1}`;
      sel.appendChild(opt);
    });
  } catch (e) {}
}
loadMicDevices();

document.getElementById('micSelect').onchange = async (e) => { if (!audioCtx) await initAudio(); else await setupMicrophone(e.target.value); };
document.getElementById('voiceFx').onchange = (e) => applyVoiceFx(e.target.value);
document.getElementById('micVol').oninput = (e) => { if (micActive && micGain) micGain.gain.value = parseFloat(e.target.value); };

document.getElementById('btnTalk').onclick = async () => {
  await initAudio();
  micActive = !micActive;
  const btn = document.getElementById('btnTalk');
  const baseMusic = parseFloat(document.getElementById('musicVol').value);
  const duck = parseFloat(document.getElementById('duckLevel').value);
  if (micActive) {
    micGain.gain.value = parseFloat(document.getElementById('micVol').value);
    musicGain.gain.setTargetAtTime(baseMusic * duck, audioCtx.currentTime, 0.15);
    btn.textContent = '[ON AIR] MICROFONO ATTIVO'; btn.className = 'btn-red';
  } else {
    micGain.gain.value = 0;
    musicGain.gain.setTargetAtTime(baseMusic, audioCtx.currentTime, 0.25);
    btn.textContent = 'ATTIVA MICROFONO (TALK)'; btn.className = 'btn-gray';
  }
};

function getLevel(analyser) {
  if (!analyser) return 0;
  const arr = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(arr);
  return Math.min(100, Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 1.6));
}
function updateMeters() {
  document.getElementById('vuMic').style.width = getLevel(micAnalyser) + '%';
  if (document.getElementById('vuMusic')) document.getElementById('vuMusic').style.width = getLevel(musicAnalyser) + '%';
  document.getElementById('vuMaster').style.width = getLevel(masterAnalyser) + '%'; if (document.getElementById('vuGuest')) document.getElementById('vuGuest').style.width = getLevel(guestAnalyser) + '%';
  requestAnimationFrame(updateMeters);
}
let recChunks = [], sessionDownloads = [];
async function startBroadcast(mode) {
  await initAudio();
  recChunks = [];
  if (mode === 'live') ws.send(JSON.stringify({ type: 'start', mode, pass: regiaPass }));
  else statusEl.textContent = 'Stato: Registrazione locale in corso...';
  mediaRecorder = new MediaRecorder(recDestNode.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 192000 });
  mediaRecorder.ondataavailable = e => {
    if (e.data.size > 0) {
      recChunks.push(e.data);
      if (mode === 'live' && ws && ws.readyState === 1) ws.send(e.data);
    }
  };
  mediaRecorder.onstop = async () => {
    window.stopAndDownloadMultiTracks && window.stopAndDownloadMultiTracks();
    if (!recChunks.length) return;
    statusEl.textContent = 'Conversione registrazione in MP3...';
    const webmBlob = new Blob(recChunks, { type: 'audio/webm' });
    let finalBlob = webmBlob, ext = 'webm';
    try {
      const r = await fetch('/api/convert-mp3', { method: 'POST', headers: { 'x-regia-pass': regiaPass }, body: webmBlob });
      if (r.ok) { finalBlob = await r.blob(); ext = 'mp3'; }
    } catch (e) {}
    const ts = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
    const fileName = `CreAttivi_Rec_${ts}.${ext}`;
    const url = URL.createObjectURL(finalBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    sessionDownloads.push(fileName);
    statusEl.textContent = `Registrazione MP3 salvata in Download: ${fileName}`;
  };
  mediaRecorder.start(100);
  broadcastMode = mode;
}

function stopBroadcast() {
  const prevMode = broadcastMode;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  if (prevMode === 'live' && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' }));
  broadcastMode = null;
  document.getElementById('btnOnAir').textContent = 'VAI IN ONDA (Live + Reg.)';
  document.getElementById('btnRecOnly').textContent = 'Registra (Offline)';
}

document.getElementById('btnOnAir').onclick = () => {
  if (broadcastMode === 'live') stopBroadcast();
  else if (!broadcastMode) { document.getElementById('btnOnAir').textContent = 'TERMINA DIRETTA'; startBroadcast('live'); }
};

document.getElementById('btnRecOnly').onclick = () => {
  if (broadcastMode === 'record') stopBroadcast();
  else if (!broadcastMode) { document.getElementById('btnRecOnly').textContent = 'FERMA REGISTRAZIONE'; startBroadcast('record'); }
};

if (document.getElementById('btnOpenRec')) document.getElementById('btnOpenRec').onclick = async () => {
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    await fetch('/api/open-recordings', { method: 'POST', headers: { 'x-regia-pass': regiaPass } });
  } else {
    const elenco = sessionDownloads.length ? '\n\nFile salvati in questa sessione:\n- ' + sessionDownloads.join('\n- ') : '';
    alert('I file vengono scaricati automaticamente nella cartella "Download" del tuo PC.\nPremi CTRL + J nel browser per aprirla subito.' + elenco);
  }
};
document.getElementById('btnRestartAutoDj').onclick = async () => { await fetch('/api/restart-autodj', { method: 'POST', headers: { 'x-regia-pass': regiaPass } }); refreshRadioEngine(); };

document.getElementById('musicFiles').onchange = (e) => {
  playlistFiles = Array.from(e.target.files);
  const ul = document.getElementById('playlist');
  ul.innerHTML = '';
  playlistFiles.forEach((f, i) => {
    const li = document.createElement('li');
    li.textContent = `${i + 1}. ${f.name}`;
    li.onclick = () => playTrack(i);
    ul.appendChild(li);
  });
  if (playlistFiles.length) playTrack(0);
};

async function playTrack(idx) {
  if (!playlistFiles[idx]) return;
  await initAudio();
  currentTrack = idx;
  musicPlayer.src = URL.createObjectURL(playlistFiles[idx]);
  musicPlayer.play();
  document.querySelectorAll('#playlist li').forEach((el, i) => el.classList.toggle('active', i === idx));
}

document.getElementById('btnPrev').onclick = () => playTrack((currentTrack - 1 + playlistFiles.length) % playlistFiles.length);
document.getElementById('btnNext').onclick = () => playTrack((currentTrack + 1) % playlistFiles.length);
musicPlayer.onended = () => { if (document.getElementById('autoNext').checked) playTrack((currentTrack + 1) % playlistFiles.length); };
document.getElementById('musicVol').oninput = (e) => { if (musicGain && !micActive) musicGain.gain.value = parseFloat(e.target.value); };

function setupJingle(fileId, playId, stopId) {
  const audio = new Audio();
  let connected = false;
  document.getElementById(fileId).onchange = (e) => { if (e.target.files[0]) audio.src = URL.createObjectURL(e.target.files[0]); };
  document.getElementById(playId).onclick = async () => {
    if (!audio.src) return;
    await initAudio();
    if (!connected) { const src = audioCtx.createMediaElementSource(audio); src.connect(masterGain); src.connect(studioOnlyGain); if (window.recMusicDest) src.connect(window.recMusicDest); src.connect(audioCtx.destination); connected = true; }
    audio.currentTime = 0; audio.play();
  };
  document.getElementById(stopId).onclick = () => { audio.pause(); audio.currentTime = 0; };
}
setupJingle('j1File', 'playJ1', 'stopJ1');
setupJingle('j2File', 'playJ2', 'stopJ2');
setupJingle('j3File', 'playJ3', 'stopJ3');
setupJingle('j4File', 'playJ4', 'stopJ4');

const aiAudio = new Audio();
let aiConnected = false;
document.getElementById('btnSpeakAi').onclick = async () => {
  const text = document.getElementById('aiText').value.trim();
  if (!text) return;
  await initAudio();
  if (document.getElementById('aiEngine').value === 'browser') { window.speechSynthesis.cancel(); window.speechSynthesis.speak(new SpeechSynthesisUtterance(text)); return; }
  const res = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-regia-pass': regiaPass }, body: JSON.stringify({ text, voiceId: document.getElementById('aiVoice').value, apiKey: document.getElementById('elApiKey').value.trim() }) });
  if (!res.ok) return alert('Errore ElevenLabs: verifica API Key');
  aiAudio.src = URL.createObjectURL(await res.blob());
  if (!aiConnected) { const src = audioCtx.createMediaElementSource(aiAudio); src.connect(masterGain); src.connect(studioOnlyGain); if (window.recMusicDest) src.connect(window.recMusicDest); src.connect(audioCtx.destination); aiConnected = true; }
  aiAudio.play();
};
document.getElementById('btnStopAi').onclick = () => { aiAudio.pause(); aiAudio.currentTime = 0; window.speechSynthesis.cancel(); };

document.getElementById('btnLoadVdo').onclick = () => { document.getElementById('vdoFrame').src = document.getElementById('vdoUrl').value.trim(); };
document.getElementById('btnCaptureGuest').onclick = async () => {
  await initAudio();
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  const src = audioCtx.createMediaStreamSource(stream);
  guestGain = audioCtx.createGain(); guestGain.gain.value = parseFloat(document.getElementById('guestVol').value); guestAnalyser = audioCtx.createAnalyser(); src.connect(guestGain); guestGain.connect(guestAnalyser); guestGain.connect(masterGain); window.allGuestsBus = audioCtx.createGain(); window.allGuestsBus.connect(recMerger, 0, 0); guestGain.connect(window.allGuestsBus); if (window.recVdoDest) guestGain.connect(window.recVdoDest); guestGain.connect(audioCtx.destination);
};
document.getElementById('guestVol').oninput = (e) => { if (guestGain) guestGain.gain.value = parseFloat(e.target.value); };

function connectWS() {
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.onmessage = (e) => {
    try { const d = JSON.parse(e.data); if (d && typeof d.type === 'string' && d.type.startsWith('rtc-')) { handleRtcMessage(d); return; } } catch (err) {}
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'started') statusEl.textContent = `Stato: IN ONDA (${msg.mode}) - File: ${msg.recFile}`;
      if (msg.type === 'stopped') statusEl.textContent = 'Stato: AutoDJ attiva (Registrazione salvata)';
            if (msg.type === 'chat_history') {
        const box = document.getElementById('regiaChatBox');
        box.innerHTML = '';
        msg.messages.forEach(m => {
          const div = document.createElement('div');
          div.className = 'chat-line' + (m.isStudio ? ' studio' : '');
          div.innerHTML = `<b>${m.author}:</b> ${m.text}`;
          box.appendChild(div);
        });
        box.scrollTop = box.scrollHeight;
      }
      if (msg.type === 'chat') {
        const box = document.getElementById('regiaChatBox');
        const div = document.createElement('div');
        div.className = 'chat-line' + (msg.isStudio ? ' studio' : '');
        div.innerHTML = `<b>${msg.author}:</b> ${msg.text}`;
        box.appendChild(div); box.scrollTop = box.scrollHeight;
      }
    } catch (err) {}
  };
  ws.onclose = () => setTimeout(connectWS, 3000);
}
connectWS();

document.getElementById('btnRegiaSendChat').onclick = () => {
  const inp = document.getElementById('regiaChatInput');
  const text = inp.value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'chat', author: 'Regia Cre-Attivi', text, isStudio: true, pass: regiaPass }));
  inp.value = '';
};

let progData = [];
async function refreshRadioEngine() {
  try {
    const st = await (await fetch('/api/radio-status')).json();
    const labelMap = { autodj: 'AutoDJ: ' + (st.currentTrack || 'in onda'), puntata: 'Puntata: ' + (st.currentTrack || 'in onda'), live: 'DIRETTA LIVE REGIA', idle: 'In attesa (aggiungi audio)' };
    document.getElementById('radioEngineStatus').textContent = `${labelMap[st.source] || st.source} | Ascoltatori: ${st.listeners} | Brani AutoDJ: ${st.autodjFiles.length}`;
    const sel = document.getElementById('progFileSelect');
    const currentVal = sel.value;
    sel.innerHTML = '<option value="">Seleziona MP3 caricato...</option>';
    st.puntateFiles.forEach(f => { const opt = document.createElement('option'); opt.value = f; opt.textContent = f; sel.appendChild(opt); });
    if (currentVal) sel.value = currentVal;
  } catch (e) {}
}

async function loadProg() {
  progData = await (await fetch('/api/programmazione')).json();
  const list = document.getElementById('progList');
  list.innerHTML = '';
  progData.forEach((p, idx) => {
    const div = document.createElement('div');
    div.className = 'pal-item';
    div.innerHTML = `<span><b>${p.giorno.toUpperCase()} ${p.ora}</b> - ${p.file}</span><button class="btn-red" style="padding:2px 6px;" onclick="delProg(${idx})">X</button>`;
    list.appendChild(div);
  });
}

window.delProg = async (idx) => {
  progData.splice(idx, 1);
  await fetch('/api/programmazione', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-regia-pass': regiaPass }, body: JSON.stringify(progData) });
  loadProg();
};

document.getElementById('btnUploadPuntata').onclick = async () => {
  const f = document.getElementById('puntataFile').files[0];
  if (!f) return alert('Seleziona prima un file MP3 dal PC');
  const fd = new FormData(); fd.append('file', f);
  const res = await fetch('/api/upload-puntata', { method: 'POST', headers: { 'x-regia-pass': regiaPass }, body: fd });
  if (res.ok) { alert('Puntata caricata nella cartella puntate!'); refreshRadioEngine(); }
};

document.getElementById('btnAddProg').onclick = async () => {
  const file = document.getElementById('progFileSelect').value;
  if (!file) return alert('Seleziona una puntata MP3 dall\'elenco');
  progData.push({ giorno: document.getElementById('progDay').value, ora: document.getElementById('progTime').value, file });
  await fetch('/api/programmazione', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-regia-pass': regiaPass }, body: JSON.stringify(progData) });
  loadProg();
};

refreshRadioEngine();
loadProg();
setInterval(refreshRadioEngine, 10000);

setInterval(() => {
  const el = document.getElementById('regiaClock');
  if (el) el.textContent = new Date().toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }).toUpperCase();
}, 1000);





const returnAudio = new Audio();
returnAudio.crossOrigin = 'anonymous';
let returnAnalyser, returnActive = false;
document.getElementById('btnMonitorOnda').onclick = async () => {
  await initAudio();
  const btn = document.getElementById('btnMonitorOnda');
  if (!returnActive) {
    returnAudio.src = '/live-stream?t=' + Date.now();
    if (!returnAnalyser) {
      const src = audioCtx.createMediaElementSource(returnAudio);
      returnAnalyser = audioCtx.createAnalyser();
      src.connect(returnAnalyser);
      src.connect(audioCtx.destination);
    }
    returnAudio.play();
    returnActive = true;
    btn.textContent = 'Stop Onda';
    btn.className = 'btn-green';
  } else {
    returnAudio.pause();
    returnAudio.src = '';
    returnActive = false;
    btn.textContent = 'Ascolta Onda';
    btn.className = 'btn-gray';
  }
};
setInterval(() => {
  if (document.getElementById('vuReturn')) document.getElementById('vuReturn').style.width = (returnActive ? getLevel(returnAnalyser) : 0) + '%';
}, 80);


let regiaPalData = {};
const giorniWeek = ['domenica', 'lunedi', 'martedi', 'mercoledi', 'giovedi', 'venerdi', 'sabato'];
document.getElementById('regiaPalDay').value = giorniWeek[new Date().getDay()];

function renderRegiaPal() {
  const day = document.getElementById('regiaPalDay').value;
  const list = document.getElementById('regiaPalList');
  const items = regiaPalData[day] || [];
  if (!items.length) {
    list.innerHTML = '<div style="color:#9ca3af; padding:4px;">Nessun programma inserito per questo giorno.</div>';
    return;
  }
  list.innerHTML = items.map(it => `<div class="pal-item"><span><b>${it.inizio} - ${it.fine}</b> | ${it.programma}</span><span style="color:#9ca3af;">${it.speaker || ''}</span></div>`).join('');
}

async function loadRegiaPal() {
  try {
    regiaPalData = await (await fetch('/api/palinsesto')).json();
    renderRegiaPal();
  } catch (e) {
    document.getElementById('regiaPalList').textContent = 'Errore lettura palinsesto';
  }
}

document.getElementById('regiaPalDay').onchange = renderRegiaPal;
document.getElementById('btnRefreshPal').onclick = loadRegiaPal;
loadRegiaPal();








window.copyGuestLink = (slot) => {
  
  const link = `${location.origin}/ospite.html?slot=${slot}`;
  navigator.clipboard.writeText(link);
  alert(`Link Ospite ${slot} copiato:\n${link}`);
};

window.copyObsLink = (slot) => {
  const link = `${location.origin}/view.html?slot=${slot}`;
  navigator.clipboard.writeText(link);
  alert(`Link OBS Browser Source (Ospite ${slot}) copiato:\n${link}`);
};

let regiaCamStream = null, regiaCamEnabled = true;
const mixCanvas = document.createElement('canvas');
mixCanvas.width = 640; mixCanvas.height = 360;
const mixCtx = mixCanvas.getContext('2d');
let mixVideoTrack = null;

async function startRegiaCamera(deviceId) {
  if (regiaCamStream) { regiaCamStream.getTracks().forEach(t => t.stop()); }
  try {
    const constraints = {
      video: deviceId ? { deviceId: { exact: deviceId }, width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 15 } } : { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 15 } },
      audio: false
    };
    regiaCamStream = await navigator.mediaDevices.getUserMedia(constraints);
    const selfVid = document.getElementById('regiaSelfVid');
    if (selfVid) { selfVid.srcObject = regiaCamStream; selfVid.play().catch(() => {}); }
    const devs = await navigator.mediaDevices.enumerateDevices();
    const sel = document.getElementById('regiaCamSelect');
    if (sel && sel.options.length <= 1) {
      devs.filter(d => d.kind === 'videoinput').forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId; opt.textContent = d.label || `Webcam ${i + 1}`;
        sel.appendChild(opt);
      });
    }
  } catch (e) { regiaCamStream = null; }
}

function ensureMixVideoTrack() {
  if (!mixVideoTrack) {
    mixVideoTrack = mixCanvas.captureStream(15).getVideoTracks()[0];
    setInterval(() => {
      mixCtx.fillStyle = '#111'; mixCtx.fillRect(0, 0, 640, 360);
      const mode = (document.getElementById('guestViewMode') || {}).value || 'regia';
      const selfVid = document.getElementById('regiaSelfVid');
      if (mode === 'regia') {
        if (selfVid && selfVid.readyState >= 2 && regiaCamEnabled) mixCtx.drawImage(selfVid, 0, 0, 640, 360);
        else { mixCtx.fillStyle = '#38bdf8'; mixCtx.font = 'bold 24px sans-serif'; mixCtx.textAlign = 'center'; mixCtx.fillText('STUDIO REGIA CRE-ATTIVI', 320, 185); }
      } else {
        const tiles = [{ vid: selfVid, label: 'REGIA', active: regiaCamEnabled }];
        [1, 2, 3].forEach(s => { const v = document.getElementById('rtcVid' + s); tiles.push({ vid: v, label: rtcNames[s] || `Ospite ${s}`, active: v && v.srcObject }); });
        const coords = [[0, 0], [320, 0], [0, 180], [320, 180]];
        tiles.forEach((t, i) => {
          const [x, y] = coords[i];
          if (t.vid && t.vid.readyState >= 2 && t.active) mixCtx.drawImage(t.vid, x, y, 320, 180);
          else { mixCtx.fillStyle = '#1e1e24'; mixCtx.fillRect(x + 2, y + 2, 316, 176); mixCtx.fillStyle = '#9ca3af'; mixCtx.font = '16px sans-serif'; mixCtx.textAlign = 'center'; mixCtx.fillText(t.label, x + 160, y + 95); }
        });
      }
    }, 66);
  }
  return mixVideoTrack;
}

if (document.getElementById('btnToggleRegiaCam')) {
  document.getElementById('btnToggleRegiaCam').onclick = async () => {
    if (!regiaCamStream) await startRegiaCamera();

    regiaCamEnabled = !regiaCamEnabled;
    if (regiaCamStream) regiaCamStream.getVideoTracks().forEach(t => t.enabled = regiaCamEnabled);
    const b = document.getElementById('btnToggleRegiaCam');
    b.textContent = regiaCamEnabled ? 'Cam: ON' : 'Cam: OFF'; b.className = regiaCamEnabled ? 'btn-green' : 'btn-red';
  };
}
if (document.getElementById('regiaCamSelect')) document.getElementById('regiaCamSelect').onchange = (e) => startRegiaCamera(e.target.value);




const rtcPeers = {}, rtcNames = {};
const rtcIceCfg = { iceServers: [{ urls: 'stun:stun.l.' + 'google.com:19302' }] };

function ensureRtcSlot(slot) {
  if (!window.rtcSlots) window.rtcSlots = {};
  if (!window.rtcSlots[slot] && audioCtx) {
    const gain = audioCtx.createGain();
    const volEl = document.getElementById('rtcVol' + slot);
    gain.gain.value = volEl ? parseFloat(volEl.value) : 1;
    gain.connect(masterGain); gain.connect(audioCtx.destination);
    const recDest = audioCtx.createMediaStreamDestination();
    if (window.allGuestsBus) gain.connect(window.allGuestsBus);
    if (volEl) volEl.oninput = (e) => { gain.gain.value = parseFloat(e.target.value); };
    window.rtcSlots[slot] = { gain, recDest, source: null };
  }
  return window.rtcSlots ? window.rtcSlots[slot] : null;
}

function buildMixMinusStream(excludeSlot) {
  const outStream = new MediaStream();
  if (audioCtx) {
    const mmDest = audioCtx.createMediaStreamDestination();
    if (micGain) micGain.connect(mmDest);
    if (musicGain) musicGain.connect(mmDest);
    if (guestGain) guestGain.connect(mmDest);
    if (window.rtcSlots) {
      Object.keys(window.rtcSlots).forEach(k => {
        if (parseInt(k, 10) !== excludeSlot && window.rtcSlots[k].gain) window.rtcSlots[k].gain.connect(mmDest);
      });
    }
    mmDest.stream.getAudioTracks().forEach(t => outStream.addTrack(t));
  }
  const vTrack = ensureMixVideoTrack();
  if (vTrack) outStream.addTrack(vTrack);
  return outStream;
}

async function handleRtcMessage(msg) {
  const slot = msg.slot;
  if (!slot || slot < 1 || slot > 3) return;
  try { initAudio(); } catch (e) {}
  if (!regiaCamStream) { try { await startRegiaCamera(); } catch (e) {} }
  ensureRtcSlot(slot);

  if (msg.type === 'rtc-join') {
    rtcNames[slot] = msg.name || ('Ospite ' + slot);
    const lbl = document.getElementById('rtcLabel' + slot);
    if (lbl) lbl.textContent = `${rtcNames[slot]}...`;
    if (rtcPeers[slot]) { try { rtcPeers[slot].close(); } catch (e) {} }
    const pc = new RTCPeerConnection(rtcIceCfg);
    rtcPeers[slot] = pc;
    const mmStream = buildMixMinusStream(slot);
    mmStream.getTracks().forEach(t => pc.addTrack(t, mmStream));
    pc.ontrack = (ev) => {
      const stream = ev.streams && ev.streams[0];
      if (!stream) return;
      const vid = document.getElementById('rtcVid' + slot);
      if (vid) { vid.srcObject = stream; vid.muted = true; vid.play().catch(() => {}); }
      if (stream.getAudioTracks().length) {
        const attachGuestAudio = () => {
          if (!audioCtx) return setTimeout(attachGuestAudio, 300);
          ensureRtcSlot(slot);
          if (window.rtcSlots[slot] && !window.rtcSlots[slot].source) {
            const src = audioCtx.createMediaStreamSource(stream);
            src.connect(window.rtcSlots[slot].gain);
            window.rtcSlots[slot].source = src;
          }
        };
        attachGuestAudio();
      }
      if (lbl) lbl.textContent = `${rtcNames[slot]} (ON)`;
    };
    pc.onicecandidate = (ev) => { if (ev.candidate && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'rtc-ice', from: 'regia', target: 'guest', slot, candidate: ev.candidate })); };
    pc.onconnectionstatechange = () => { if (['disconnected','failed','closed'].includes(pc.connectionState)) { if (lbl) lbl.textContent = `Ospite ${slot}`; if (window.rtcSlots[slot]) window.rtcSlots[slot].source = null; } };
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
    await pc.setLocalDescription(offer);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'rtc-offer', from: 'regia', slot, sdp: offer }));
  } else if (msg.type === 'rtc-answer' && (!msg.target || msg.target === 'regia') && rtcPeers[slot]) {
    await rtcPeers[slot].setRemoteDescription(new RTCSessionDescription(msg.sdp));
  } else if (msg.type === 'rtc-ice' && msg.from === 'guest' && (!msg.target || msg.target === 'regia') && rtcPeers[slot]) {
    try { await rtcPeers[slot].addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch (e) {}
  } else if (msg.type === 'rtc-leave') {
    if (rtcPeers[slot]) { try { rtcPeers[slot].close(); } catch (e) {} delete rtcPeers[slot]; }
    if (window.rtcSlots[slot]) window.rtcSlots[slot].source = null;
    const vid = document.getElementById('rtcVid' + slot); if (vid) vid.srcObject = null;
    const lbl = document.getElementById('rtcLabel' + slot); if (lbl) lbl.textContent = `Ospite ${slot}`;
  }
}


function encodeWavMono(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

let wavProcessor = null, wavRegiaChunks = [], wavOspitiChunks = [], wavActive = false;
window.startMultiTrackRec = () => {
  if (!audioCtx || !studioOnlyGain) return;
  wavRegiaChunks = []; wavOspitiChunks = []; wavActive = true;
  const merger = audioCtx.createChannelMerger(2);
  studioOnlyGain.connect(merger, 0, 0);
  if (window.allGuestsBus) window.allGuestsBus.connect(merger, 0, 1);
  wavProcessor = audioCtx.createScriptProcessor(4096, 2, 2);
  wavProcessor.onaudioprocess = (e) => {
    if (!wavActive) return;
    wavRegiaChunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    wavOspitiChunks.push(new Float32Array(e.inputBuffer.getChannelData(1)));
  };
  merger.connect(wavProcessor);
  wavProcessor.connect(audioCtx.destination);
};

window.stopAndDownloadMultiTracks = () => {
  if (!wavActive) return;
  wavActive = false;
  if (wavProcessor) { try { wavProcessor.disconnect(); } catch (e) {} wavProcessor = null; }
  const mergeFloat = (list) => {
    const len = list.reduce((acc, a) => acc + a.length, 0);
    const out = new Float32Array(len);
    let pos = 0; list.forEach(a => { out.set(a, pos); pos += a.length; });
    return out;
  };
  const sr = audioCtx ? audioCtx.sampleRate : 44100;
  const ts = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const regiaBlob = encodeWavMono(mergeFloat(wavRegiaChunks), sr);
  const ospitiBlob = encodeWavMono(mergeFloat(wavOspitiChunks), sr);

  const dl = (blob, name, delay) => setTimeout(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }, delay);

  dl(regiaBlob, `CreAttivi_${ts}_01_Regia.wav`, 100);
  dl(ospitiBlob, `CreAttivi_${ts}_02_Ospiti.wav`, 700);
};

let obsRegiaPeer = null;
async function handleObsRegiaPing() {
  await initAudio();
  if (!regiaCamStream) await startRegiaCamera();
  if (obsRegiaPeer) { try { obsRegiaPeer.close(); } catch (e) {} }
  const pc = new RTCPeerConnection(rtcIceCfg);
  obsRegiaPeer = pc;
  const studioDest = audioCtx.createMediaStreamDestination();
  if (micGain) micGain.connect(studioDest);
  if (musicGain) musicGain.connect(studioDest);
  const outStream = new MediaStream();
  studioDest.stream.getAudioTracks().forEach(t => outStream.addTrack(t));
  if (regiaCamStream && regiaCamStream.getVideoTracks().length) outStream.addTrack(regiaCamStream.getVideoTracks()[0]);
  outStream.getTracks().forEach(t => pc.addTrack(t, outStream));
  pc.onicecandidate = (ev) => { if (ev.candidate && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'rtc-ice', from: 'regia', target: 'obs0', slot: 0, candidate: ev.candidate })); };
  const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
  await pc.setLocalDescription(offer);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'rtc-offer', from: 'regia', slot: 0, sdp: offer }));
}

const origHandleRtc = handleRtcMessage;
handleRtcMessage = async function(msg) {
  if (msg.slot === 0) {
    if (msg.type === 'rtc-obs-ping') return handleObsRegiaPing();
    if (msg.type === 'rtc-answer' && obsRegiaPeer) return obsRegiaPeer.setRemoteDescription(new RTCSessionDescription(msg.sdp));
    if (msg.type === 'rtc-ice' && obsRegiaPeer && msg.candidate) { try { await obsRegiaPeer.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch (e) {} }
    return;
  }
  return origHandleRtc(msg);
};


startRegiaCamera();





if (typeof refreshRadioEngine === 'function') { refreshRadioEngine(); setInterval(refreshRadioEngine, 10000); }
if (typeof loadProg === 'function') loadProg();
if (typeof loadRegiaPal === 'function') loadRegiaPal();
if (typeof startRegiaCamera === 'function') startRegiaCamera();

