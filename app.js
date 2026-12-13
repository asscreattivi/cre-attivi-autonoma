function switchTab(tabId, navId) {
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('tab-' + tabId).classList.add('active');
  document.getElementById(navId).classList.add('active');
}

document.getElementById('nav-radio').onclick = () => switchTab('radio', 'nav-radio');
document.getElementById('nav-palinsesto').onclick = () => switchTab('palinsesto', 'nav-palinsesto');
document.getElementById('nav-chat').onclick = () => switchTab('chat', 'nav-chat');

const audio = document.getElementById('streamAudio');
const btnPlay = document.getElementById('btnPlay');
const statusText = document.getElementById('playerStatus');
let isPlaying = false;
function setOfflineState(msg) {
  audio.pause();
  audio.src = "";
  isPlaying = false;
  btnPlay.innerHTML = iconPlay;
  btnPlay.classList.remove('playing');
  statusText.textContent = msg || "Radio attualmente spenta (Offline)";
}

audio.onerror = () => setOfflineState("Radio attualmente spenta (Offline)");
audio.onended = () => setOfflineState("Trasmissione terminata (Radio spenta)");

const iconPlay = '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" style="vertical-align:middle;"><polygon points="6,4 20,12 6,20"/></svg>';
const iconPause = '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" style="vertical-align:middle;"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';

btnPlay.innerHTML = iconPlay;

btnPlay.onclick = () => {
  if (!isPlaying) {
    statusText.textContent = "Connessione allo stream...";
    audio.src = "/live-stream?t=" + Date.now();
    audio.play().then(() => {
      isPlaying = true;
      btnPlay.innerHTML = iconPause;
      btnPlay.classList.add('playing');
      statusText.textContent = "In ascolto live";
    }).catch(() => {
      statusText.textContent = "Radio attualmente spenta (Offline)";
    });
  } else {
    audio.pause();
    audio.src = "";
    isPlaying = false;
    btnPlay.innerHTML = iconPlay;
    btnPlay.classList.remove('playing');
    statusText.textContent = "In pausa";
  }
};

document.getElementById('volSlider').oninput = (e) => { audio.volume = e.target.value; };

const giorni = new Array('domenica', 'lunedi', 'martedi', 'mercoledi', 'giovedi', 'venerdi', 'sabato');
const giorni = ['domenica', 'lunedi', 'martedi', 'mercoledi', 'giovedi', 'venerdi', 'sabato'];
const nomiGiorni = new Array('Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab');
const ordineGiorni = new Array(1, 2, 3, 4, 5, 6, 0);
let palinsestoData = {};
let selectedDay = giorni[new Date().getDay()];

async function loadPalinsesto() {
  try {
    const res = await fetch('/api/palinsesto');
    palinsestoData = await res.json();
    renderDayButtons();
    renderSchedule(selectedDay);
    updateCurrentOnAir();
  } catch (e) {
    document.getElementById('scheduleList').textContent = "Palinsesto non disponibile.";
  }
}

function renderDayButtons() {
  const container = document.getElementById('daySelector');
  container.innerHTML = '';
  ordineGiorni.forEach(dIdx => {
    const gKey = giorni[dIdx];
    const btn = document.createElement('button');
    btn.className = 'day-btn' + (gKey === selectedDay ? ' active' : '');
    btn.textContent = nomiGiorni[dIdx];
    btn.onclick = () => {
      selectedDay = gKey;
      renderDayButtons();
      renderSchedule(gKey);
    };
    container.appendChild(btn);
  });
}

function isTimeNow(inizio, fine) {
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const [h1, m1] = inizio.split(':').map(Number);
  const [h2, m2] = fine.split(':').map(Number);
  return cur >= (h1 * 60 + m1) && cur <= (h2 * 60 + m2);
}

function renderSchedule(day) {
  const list = document.getElementById('scheduleList');
  const items = palinsestoData[day] || [];
  const todayKey = giorni[new Date().getDay()];

  if (!items.length) {
    list.innerHTML = '<p style="color:var(--muted); text-align:center; padding:20px;">Rotazione musicale automatica</p>';
    return;
  }

  list.innerHTML = '';
  items.forEach(item => {
    const activeNow = (day === todayKey) && isTimeNow(item.inizio, item.fine);
    const div = document.createElement('div');
    div.className = 'prog-card' + (activeNow ? ' on-air' : '');
    div.innerHTML = `
      <div>
        <div class="prog-time">${item.inizio} - ${item.fine} ${activeNow ? '• IN ONDA ORA' : ''}</div>
        <div class="prog-title">${item.programma}</div>
        <div class="prog-speaker">Con ${item.speaker}</div>
      </div>
    `;
    list.appendChild(div);
  });
}

function updateCurrentOnAir() {
  const todayKey = giorni[new Date().getDay()];
  const items = palinsestoData[todayKey] || [];
  const current = items.find(i => isTimeNow(i.inizio, i.fine));
  if (current) {
    document.getElementById('currentProgramTitle').textContent = current.programma;
    document.getElementById('currentProgramSpeaker').textContent = "In onda con " + current.speaker;
  }
}

loadPalinsesto();

const chatBox = document.getElementById('chatBox');
const savedName = localStorage.getItem('creattivi_chat_name');
if (savedName) document.getElementById('chatName').value = savedName;

let ws;
function connectChat() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  ws.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.type === 'chat_history') { msgBoxClear(); data.messages.forEach(m => appendMessage(m.author, m.text, m.isStudio)); } else if (data.type === 'chat') appendMessage(data.author, data.text, data.isStudio);
    } catch (err) {}
  };
  ws.onclose = () => setTimeout(connectChat, 3000);
}
connectChat();

function msgBoxClear() { const w = chatBox.querySelector('.msg.studio'); chatBox.innerHTML = ''; if (w) chatBox.appendChild(w); }
function appendMessage(author, text, isStudio) {
  const div = document.createElement('div');
  div.className = 'msg' + (isStudio ? ' studio' : '');
  div.innerHTML = `<div class="msg-author">${author}</div><div>${text}</div>`;
  chatBox.appendChild(div);
  chatBox.scrollTop = chatBox.scrollHeight;
}

document.getElementById('btnSendChat').onclick = () => {
  const author = document.getElementById('chatName').value.trim() || 'Ascoltatore';
  const text = document.getElementById('chatText').value.trim();
  if (!text || !ws || ws.readyState !== 1) return;
  localStorage.setItem('creattivi_chat_name', author);
  ws.send(JSON.stringify({ type: 'chat', author, text, isStudio: false }));
  document.getElementById('chatText').value = '';
};


setInterval(async () => {
  try {
    const st = await (await fetch('/api/radio-status')).json();
    const el = document.getElementById('playerStatus');
    if (el && st.currentTrack) {
      const cleanName = st.currentTrack.replace(/\.(mp3|ogg|wav|m4a|flac)$/i, '').replace(/_/g, ' ');
      el.textContent = (st.source === 'live' ? 'IN DIRETTA: ' : 'In onda: ') + cleanName;
    }
  } catch (e) {}
}, 8000);


