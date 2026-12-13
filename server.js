const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const WebSocket = require('ws');
const multer = require('multer');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(__dirname));
const REGIA_PASSWORD = process.env.REGIA_PASSWORD || 'regia';
function checkRegiaAuth(req, res, next) {
  if (req.headers['x-regia-pass'] !== REGIA_PASSWORD) {
    return res.status(401).json({ error: 'Password Regia errata o mancante' });
  }
  next();
}

const autodjDir = path.join(__dirname, 'autodj');
const puntateDir = path.join(__dirname, 'puntate');
const recDir = path.join(__dirname, 'registrazioni');
const progPath = path.join(__dirname, 'programmazione.json');
const palinsestoPath = path.join(__dirname, 'palinsesto.json');

[autodjDir, puntateDir, recDir].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
if (!fs.existsSync(progPath)) fs.writeFileSync(progPath, JSON.stringify([], null, 2));

const uploadPuntata = multer({ dest: puntateDir });
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'app.html')));

let clients = new Set();
let currentSource = 'idle';
let currentTrackName = '';
let peakListeners = 0;
const chatHistPath = path.join(__dirname, 'chat_history.json');
let chatHistory = [];
try { if (fs.existsSync(chatHistPath)) chatHistory = JSON.parse(fs.readFileSync(chatHistPath, 'utf8')); } catch (e) {}
let bgFfmpeg = null;
let liveFfmpeg = null;
let gocastReq = null;
let gocastActive = false;

function startGocast() {
  const rawUrl = (process.env.GOCAST_URL || '').trim().replace(/^shout:\/\//i, 'icecast://');
  if (!rawUrl) return false;
  if (currentSource === 'idle') startAutoDjLoop();
  if (gocastReq) { try { gocastReq.destroy(); } catch (e) {} gocastReq = null; }
  const u = new URL(rawUrl.replace(/^icecast:\/\//i, 'http://'));
  const pass = decodeURIComponent(u.password || '');
  const user = decodeURIComponent(u.username || 'source');
  const mount = u.pathname || '/cre-attivi-on-air';
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  gocastActive = true;

  const portNum = parseInt(u.port || '8010', 10);
  const tryHttpPut = () => {
    if (!gocastActive) return;
    console.log(`[GOCAST] Connessione HTTP/PUT a ${u.hostname}:${portNum}${mount}...`);
    const req = http.request({
      hostname: u.hostname, port: portNum, path: mount, method: 'PUT',
      headers: {
        'Authorization': 'Basic ' + auth, 'Content-Type': 'audio/mpeg',
        'User-Agent': 'CreAttivi/1.0', 'Ice-Name': 'Cre-Attivi On Air',
        'Ice-Public': '1', 'Ice-Bitrate': '128'
      }
    }, (res) => {
      console.log('[GOCAST] Risposta HTTP/PUT:', res.statusCode, res.statusMessage);
      if (res.statusCode !== 200) { gocastReq = null; if (gocastActive) setTimeout(startGocast, 5000); }
    });
    req.on('error', (e) => { console.error('[GOCAST PUT ERR]', e.message); gocastReq = null; if (gocastActive) setTimeout(startGocast, 5000); });
    req.on('close', () => { gocastReq = null; if (gocastActive) setTimeout(startGocast, 5000); });
    req.flushHeaders();
    gocastReq = req;
  };

  console.log(`[GOCAST] Connessione TLS/SOURCE a ${u.hostname}:${portNum}${mount}...`);
  const sock = require('tls').connect({ host: u.hostname, port: portNum, servername: u.hostname, rejectUnauthorized: false }, () => {
    const hdr = `SOURCE ${mount} ICE/1.0\r\nAuthorization: Basic ${auth}\r\nUser-Agent: CreAttivi/1.0\r\nContent-Type: audio/mpeg\r\nIce-Name: Cre-Attivi On Air\r\nIce-Public: 1\r\nIce-Bitrate: 128\r\n\r\n`;
    sock.write(hdr);
  });
  let tlsOk = false;
  sock.once('data', (d) => {
    const resp = d.toString();
    console.log('[GOCAST] Risposta TLS:', resp.trim());
    if (/200 OK|OK2/i.test(resp)) { tlsOk = true; gocastReq = sock; }
    else { sock.destroy(); }
  });
  sock.on('error', (e) => {
    console.log('[GOCAST] TLS non supportato, passo a HTTP/PUT:', e.message);
    if (!tlsOk) tryHttpPut();
  });
  sock.on('close', () => {
    gocastReq = null;
    if (gocastActive && tlsOk) setTimeout(startGocast, 5000);
  });
  return true;
}

function stopGocast() {
  gocastActive = false;
  if (gocastReq) {
    try { gocastReq.destroy(); } catch (e) {}
    gocastReq = null;
  }
}
let autodjIndex = 0;
let lastTriggeredKey = '';

function broadcastAudio(chunk) {
  for (const res of clients) {
    if (!res.writableEnded) res.write(chunk);
  }
  if (gocastActive && gocastReq && !gocastReq.destroyed) {
    try { gocastReq.write(chunk); } catch (e) {}
  }
}

let bgToken = 0;
function stopBgProcess() {
  bgToken++;
  if (bgFfmpeg) {
    try { bgFfmpeg.stdout.removeAllListeners(); bgFfmpeg.kill('SIGKILL'); } catch (e) {}
    bgFfmpeg = null;
  }
}

function playMp3File(filePath, modeLabel, onFinish) {
  stopBgProcess();
  const myToken = bgToken;
  currentSource = modeLabel;
  currentTrackName = path.basename(filePath);
  bgFfmpeg = spawn(ffmpegPath, [
    '-re', '-i', filePath,
    '-vn', '-af', 'aresample=async=1', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-f', 'mp3', 'pipe:1'
  ]);
  bgFfmpeg.stdout.on('data', (chunk) => {
    if (myToken === bgToken && currentSource !== 'live') broadcastAudio(chunk);
  });
  bgFfmpeg.on('close', () => {
    if (myToken === bgToken) {
      bgFfmpeg = null;
      if (currentSource === modeLabel && onFinish) onFinish();
    }
  });
}

function startAutoDjLoop() {
  if (currentSource === 'live') return;
  const files = fs.readdirSync(autodjDir).filter(f => f.match(/\.(mp3|ogg|wav|m4a|flac)$/i)).sort();
  if (files.length === 0) { currentSource = 'idle'; return; }
  const track = files[autodjIndex % files.length];
  autodjIndex++;
  playMp3File(path.join(autodjDir, track), 'autodj', () => { if (currentSource !== 'live') startAutoDjLoop(); });
}

setInterval(() => {
  if (currentSource === 'live' || currentSource === 'puntata') return;
  const dtf = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Rome',
    weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date()).map(p => [p.type, p.value]));
  const mapGiorni = { Sunday: 'domenica', Monday: 'lunedi', Tuesday: 'martedi', Wednesday: 'mercoledi', Thursday: 'giovedi', Friday: 'venerdi', Saturday: 'sabato' };
  const giornoOggi = mapGiorni[parts.weekday];
  const oraAttuale = `${parts.hour}:${parts.minute}`;
  const triggerKey = `${parts.year}-${parts.month}-${parts.day}_${oraAttuale}`;
  if (triggerKey === lastTriggeredKey) return;
  try {
    const lista = JSON.parse(fs.readFileSync(progPath, 'utf8'));
    const match = lista.find(p => p.giorno === giornoOggi && p.ora === oraAttuale);
    if (match) {
      const fullPath = path.join(puntateDir, match.file);
      if (fs.existsSync(fullPath)) {
        lastTriggeredKey = triggerKey;
        console.log(`[PROGRAMMAZIONE] Avvio puntata: ${match.file} (${giornoOggi} ${oraAttuale})`);
        playMp3File(fullPath, 'puntata', () => { if (currentSource !== 'live') startAutoDjLoop(); });
      } else {
        console.log(`[PROGRAMMAZIONE] File non trovato: ${fullPath}`);
      }
    }
  } catch (e) { console.error('[PROGRAMMAZIONE] Errore:', e.message); }
}, 5000);

app.get('/live-stream', (req, res) => {
  if (currentSource === 'idle') startAutoDjLoop();
  if (currentSource === 'idle') return res.status(503).end();
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
    const joinTime = Date.now();
  clients.add(res);
  if (clients.size > peakListeners) peakListeners = clients.size;
  req.on('close', () => {
    clients.delete(res);
    const mins = Math.max(1, Math.round((Date.now() - joinTime) / 60000));
    const peak = Math.max(1, peakListeners);
    if (clients.size === 0) peakListeners = 0;
    const ua = (req.headers['user-agent'] || '').toLowerCase();
    const device = /mobile|android|iphone|ipad/.test(ua) ? 'Mobile' : 'PC';
    const track = encodeURIComponent((currentTrackName || 'AutoDJ').replace(/\.(mp3|ogg|wav|m4a|flac)$/i, '').replace(/_/g, ' '));
    const body = `entry.234649683=${mins}&entry.1585893179=${peak}&entry.813396366=${device}&entry.1085517464=${track}`;
    const r = https.request({
      hostname: 'docs.google.com',
      path: '/forms/d/e/1FAIpQLSelOjFpRzT5ttBoHTC7bDFDPOHXcELxYJl4ddtm4UWFcmFsaw/formResponse',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
    }, () => {});
    r.on('error', () => {});
    r.write(body);
    r.end();
  });
});
app.get('/api/radio-status', (req, res) => {
  res.json({
    source: currentSource, currentTrack: currentTrackName, gocastActive,
    listeners: clients.size,
    autodjFiles: fs.readdirSync(autodjDir).filter(f => f.match(/\.(mp3|ogg|wav|m4a|flac)$/i)),
    puntateFiles: fs.readdirSync(puntateDir).filter(f => f.match(/\.(mp3|ogg|wav|m4a|flac)$/i))
  });
});

app.get('/api/programmazione', (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(progPath, 'utf8'))); }
  catch (e) { res.json([]); }
});

app.post('/api/upload-puntata', checkRegiaAuth, uploadPuntata.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nessun file ricevuto' });
  const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
  fs.renameSync(req.file.path, path.join(puntateDir, safeName));
  res.json({ success: true, file: safeName });
});

app.post('/api/programmazione', checkRegiaAuth, (req, res) => {
  try {
    fs.writeFileSync(progPath, JSON.stringify(req.body, null, 2));
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Errore salvataggio programmazione' }); }
});

const GOOGLE_SHEET_CSV = 'https://google.com' + '2PACX-1vR6fM5s4_LHq0iSXbqqhXHHLQoS1MVFcC2GWUyV8BhSUWxbwfOVEMcPTtNYVpfX_WXEVWjIEwfWJ_iX/pub?output=csv';

function parseCsvLine(line) {
  const res = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) { res.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  res.push(cur.trim());
  return res;
}

app.get('/api/palinsesto', (req, res) => {
  const fetchCsv = (url) => {
    https.get(url, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) return fetchCsv(resp.headers.location);
      let csv = '';
      resp.on('data', chunk => csv += chunk);
      resp.on('end', () => {
        const result = { lunedi: [], martedi: [], mercoledi: [], giovedi: [], venerdi: [], sabato: [], domenica: [] };
        csv.split(/\r?\n/).slice(1).forEach(line => {
          if (!line.trim()) return;
          const [giornoRaw, inizio, fine, programma, speaker] = parseCsvLine(line);
          const giorno = (giornoRaw || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          if (result[giorno]) result[giorno].push({ inizio: inizio || '', fine: fine || '', programma: programma || '', speaker: speaker || '' });
        });
        res.json(result);
      });
    }).on('error', () => {
      try { res.json(JSON.parse(fs.readFileSync(palinsestoPath, 'utf8'))); }
      catch (e) { res.status(500).json({ error: 'Errore lettura palinsesto' }); }
    });
  };
  fetchCsv(GOOGLE_SHEET_CSV);
});

app.post('/api/tts', (req, res) => {
  const text = req.body.text, voiceId = req.body.voiceId, apiKey = req.body.apiKey || process.env.ELEVENLABS_API_KEY;
  if (!text || !apiKey) return res.status(400).json({ error: 'Dati mancanti' });
  const postData = JSON.stringify({ text, model_id: 'eleven_multilingual_v2' });
  const options = {
    hostname: 'api.elevenlabs.io',
    path: `/v1/text-to-speech/${voiceId || '21m00Tcm4TlvDq8ikWAM'}`,
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' }
  };
  const apiReq = https.request(options, (apiRes) => {
    if (apiRes.statusCode !== 200) return res.status(apiRes.statusCode).end();
    res.setHeader('Content-Type', 'audio/mpeg');
    apiRes.pipe(res);
  });
  apiReq.on('error', () => res.status(500).end());
  apiReq.write(postData);
  apiReq.end();
});

app.post('/api/toggle-gocast', checkRegiaAuth, (req, res) => {
  if (gocastActive) { stopGocast(); return res.json({ gocastActive: false }); }
  const ok = startGocast();
  if (!ok) return res.status(400).json({ error: 'Variabile GOCAST_URL non configurata su Render' });
  res.json({ gocastActive: true });
});

app.post('/api/restart-autodj', checkRegiaAuth, (req, res) => { if (currentSource !== 'live') { startAutoDjLoop(); } res.json({ success: true }); });

app.post('/api/convert-mp3', checkRegiaAuth, (req, res) => {
  res.setHeader('Content-Type', 'audio/mpeg');
  const ff = spawn(ffmpegPath, ['-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', 'pipe:1']);
  req.pipe(ff.stdin);
  ff.stdout.pipe(res);
  ff.on('error', () => res.status(500).end());
});

app.post('/api/open-recordings', (req, res) => {
  if (process.platform === 'win32') spawn('explorer', [require('os').homedir() + '\\Downloads']);
  res.json({ success: true });
});

wss.on('connection', (ws) => {
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  chatHistory = chatHistory.filter(m => m.ts > cutoff);
  if (chatHistory.length) ws.send(JSON.stringify({ type: 'chat_history', messages: chatHistory }));
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch (e) { return; }
            if (msg.type === 'chat') {
        if (msg.isStudio && msg.pass !== REGIA_PASSWORD) return;
        const entry = { type: 'chat', author: msg.author, text: msg.text, isStudio: !!msg.isStudio, ts: Date.now() };
        const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
        chatHistory = chatHistory.filter(m => m.ts > cutoff).slice(-29);
        chatHistory.push(entry);
        try { fs.writeFileSync(chatHistPath, JSON.stringify(chatHistory)); } catch (e) {}
        wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify(entry)); });
        return;
      }
      if (msg.type === 'start') { if (msg.pass !== REGIA_PASSWORD) { ws.send(JSON.stringify({ type: 'auth_error' })); return; }
        if (liveFfmpeg) { try { liveFfmpeg.stdin.end(); } catch (e) {} liveFfmpeg = null; }
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const recFileName = `puntata_${timestamp}.mp3`;
        const recFilePath = path.join(recDir, recFileName);
        let ffmpegArgs = ['-f', 'webm', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2'];
        if (msg.mode === 'live') {
          stopBgProcess();
          currentSource = 'live';
          currentTrackName = 'Diretta Live Studio';
          ffmpegArgs.push('-f', 'tee', '-map', '0:a', `[f=mp3]pipe:1|[f=mp3]${recFilePath.replace(/\\/g, '/')}`);
        } else {
          ffmpegArgs.push('-f', 'mp3', recFilePath);
        }
        liveFfmpeg = spawn(ffmpegPath, ffmpegArgs);
        liveFfmpeg.stdin.on('error', () => {});
        if (msg.mode === 'live') liveFfmpeg.stdout.on('data', (chunk) => broadcastAudio(chunk));
        liveFfmpeg.on('close', () => {
          liveFfmpeg = null;
          if (msg.mode === 'live') { currentSource = 'idle'; startAutoDjLoop(); }
          ws.send(JSON.stringify({ type: 'stopped' }));
        });
        ws.send(JSON.stringify({ type: 'started', mode: msg.mode, recFile: recFileName }));
      } else if (msg.type === 'stop') {
        if (liveFfmpeg) { try { liveFfmpeg.stdin.end(); } catch (e) {} liveFfmpeg = null; }
      }
    } else {
      if (liveFfmpeg && liveFfmpeg.stdin.writable) liveFfmpeg.stdin.write(data);
    }
  });
  ws.on('close', () => { if (liveFfmpeg) { try { liveFfmpeg.stdin.end(); } catch (e) {} liveFfmpeg = null; } });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('====================================================');
  console.log(`Regia Radio Autonoma avviata su: http://localhost:${PORT}/regia.html`);
  console.log(`App Ascoltatori su:              http://localhost:${PORT}/app.html`);
  console.log('====================================================');
  startAutoDjLoop();
});
































