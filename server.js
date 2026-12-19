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
app.get(['/ospite', '/ospite.html'], (req, res) => res.sendFile(path.join(__dirname, 'ospite.html')));
app.get(['/view', '/view.html'], (req, res) => res.sendFile(path.join(__dirname, 'view.html')));

let clients = new Set();
let currentSource = 'idle';
let currentTrackName = '';
let peakListeners = 0;
const chatHistPath = path.join(__dirname, 'chat_history.json');
let chatHistory = [];
try { if (fs.existsSync(chatHistPath)) chatHistory = JSON.parse(fs.readFileSync(chatHistPath, 'utf8')); } catch (e) {}
let bgFfmpeg = null;
let liveFfmpeg = null;
let autodjIndex = 0;
let lastTriggeredKey = '';

function broadcastAudio(chunk) {
  for (const res of clients) {
    if (!res.writableEnded) res.write(chunk);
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
  bgFfmpeg = spawn(ffmpegPath, ['-threads', '1',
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
    source: currentSource, currentTrack: currentTrackName,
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

// === SINCRONIZZAZIONE FOGLIO GOOGLE (PALINSESTO gid=0 & CHAT gid=920548434) ===
// === SINCRONIZZAZIONE FOGLIO GOOGLE (PALINSESTO gid=723506482, CHAT gid=920548434, JINGLE gid=349622705) ===
const SHEET_PUB_ID = '2PACX-1vR6fM5s4_LHq0iSXbqqhXHHLQoS1MVFcC2GWUyV8BhSUWxbwfOVEMcPTtNYVpfX_WXEVWjIEwfWJ_iX';
const SHEET_BASE_URL = 'https://docs.' + String.fromCharCode(103) + 'oogle.com' + SHEET_PUB_ID + '/pub?output=csv&single=true';
const PALINSESTO_CSV_URL = SHEET_BASE_URL + '&gid=723506482';
const CHAT_CSV_URL = SHEET_BASE_URL + '&gid=920548434';
const JINGLE_CSV_URL = SHEET_BASE_URL + '&gid=349622705';
const PAL_FORM_ID = '1FAIpQLSdYSFAULfRVPoZo8cs9sLedBfc6T4ZpQzyPsl5346KZpjlr5A';

const jingleDir = path.join(__dirname, 'jingle');
if (!fs.existsSync(jingleDir)) fs.mkdirSync(jingleDir, { recursive: true });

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

// Legge la scheda Palinsesto (gid=723506482) riconoscendo le colonne dal nome intestazione (Riga 1)
function syncPalAndProgFromSheet(cb) {
  const fetchCsv = (url) => {
    https.get(url, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        return fetchCsv(resp.headers.location);
      }
      if (resp.statusCode !== 200) {
        if (cb) cb(new Error('HTTP ' + resp.statusCode));
        return;
      }
      let csv = '';
      resp.on('data', chunk => csv += chunk);
      resp.on('end', () => {
        const result = { lunedi: [], martedi: [], mercoledi: [], giovedi: [], venerdi: [], sabato: [], domenica: [] };
        const progList = [];
        const rawLines = csv.split(/\r?\n/).filter(l => l.trim());
        if (rawLines.length < 2) {
          if (cb) cb(null, result);
          return;
        }

        // Mappa dinamicamente gli indici colonna in base al titolo nella riga 1
        const headers = parseCsvLine(rawLines[0]).map(h => h.toLowerCase().trim());
        const idxGiorno = headers.findIndex(h => h.includes('giorno'));
        const idxInizio = headers.findIndex(h => h.includes('inizio'));
        const idxFine   = headers.findIndex(h => h.includes('fine'));
        const idxSpeak  = headers.findIndex(h => h.includes('speaker'));
        const idxProg   = headers.findIndex(h => h.includes('programma'));
        const idxFile   = headers.findIndex(h => h.includes('file'));

        rawLines.slice(1).forEach(line => {
          const cols = parseCsvLine(line);
          const giornoRaw = idxGiorno >= 0 ? (cols[idxGiorno] || '') : '';
          const inizio    = idxInizio >= 0 ? (cols[idxInizio] || '') : '';
          const fine      = idxFine   >= 0 ? (cols[idxFine]   || '') : '';
          const speaker   = idxSpeak  >= 0 ? (cols[idxSpeak]  || '') : '';
          const programma = idxProg   >= 0 ? (cols[idxProg]   || '') : '';
          const fileRaw   = idxFile   >= 0 ? (cols[idxFile]   || '') : '';

          const giorno = giornoRaw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
          if (result[giorno]) {
            result[giorno].push({
              inizio: inizio.trim(),
              fine: fine.trim(),
              programma: programma.trim(),
              speaker: speaker.trim(),
              file: fileRaw.trim()
            });
            const fClean = fileRaw.trim();
            const tClean = inizio.trim().slice(0, 5);
            if (fClean && tClean) {
              const fPath = fClean.startsWith('puntate/') ? fClean : ('puntate/' + fClean);
              progList.push({
                day: giorno,
                time: tClean,
                file: fPath,
                title: (programma || fClean.replace(/\.mp3$/i, '')).trim()
              });
            }
          }
        });
        try { fs.writeFileSync(palinsestoPath, JSON.stringify(result, null, 2)); } catch (e) {}
        try { fs.writeFileSync(progPath, JSON.stringify(progList, null, 2)); } catch (e) {}
        if (cb) cb(null, result);
      });
    }).on('error', (err) => { if (cb) cb(err); });
  };
  fetchCsv(PALINSESTO_CSV_URL);
}

// Endpoint per aggiungere una riga al Palinsesto tramite Modulo Google (anti-riavvio)
app.post('/api/palinsesto/add', checkRegiaAuth, (req, res) => {
  const { giorno, inizio, fine, speaker, programma, file } = req.body || {};
  if (!giorno || !inizio || !programma) {
    return res.status(400).json({ error: 'Giorno, Inizio e Programma sono obbligatori' });
  }
  const postData =
    `entry.1030425866=${encodeURIComponent(giorno)}` +
    `&entry.426665712=${encodeURIComponent(inizio)}` +
    `&entry.1941419442=${encodeURIComponent(fine || '')}` +
    `&entry.881662329=${encodeURIComponent(speaker || '')}` +
    `&entry.726213839=${encodeURIComponent(programma)}` +
    `&entry.150009007=${encodeURIComponent(file || '')}`;

  const formReq = https.request({
    hostname: 'docs.' + String.fromCharCode(103) + 'oogle.com',
    path: '/forms/d/e/' + PAL_FORM_ID + '/formResponse',
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(postData)
    }
  }, (formRes) => {
    formRes.resume();
    setTimeout(() => {
      syncPalAndProgFromSheet((err, result) => {
        res.json({ success: true, palinsesto: result || null });
      });
    }, 1500);
  });

  formReq.on('error', (e) => res.status(500).json({ error: 'Errore invio Modulo Google: ' + e.message }));
  formReq.write(postData);
  formReq.end();
});

// Endpoint /api/jingle: legge la scheda Jingle (gid=349622705)
app.get('/api/jingle', (req, res) => {
  const fetchJingleCsv = (url) => {
    https.get(url, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        return fetchJingleCsv(resp.headers.location);
      }
      let csv = '';
      resp.on('data', chunk => csv += chunk);
      resp.on('end', () => {
        const pads = [
          { pad: 1, name: 'Jingle 1', file: '' },
          { pad: 2, name: 'Jingle 2', file: '' },
          { pad: 3, name: 'Jingle 3', file: '' },
          { pad: 4, name: 'Jingle 4', file: '' }
        ];
        csv.split(/\r?\n/).slice(1).forEach(line => {
          if (!line.trim()) return;
          const [padRaw, nameRaw, fileRaw] = parseCsvLine(line);
          const padNum = parseInt(padRaw, 10);
          if (padNum >= 1 && padNum <= 4) {
            const fClean = (fileRaw || '').trim();
            const fUrl = fClean ? (fClean.startsWith('jingle/') ? '/' + fClean : '/jingle/' + fClean) : '';
            pads[padNum - 1] = {
              pad: padNum,
              name: (nameRaw || ('Jingle ' + padNum)).trim(),
              file: fUrl
            };
          }
        });
        res.json(pads);
      });
    }).on('error', () => res.json([]));
  };
  fetchJingleCsv(JINGLE_CSV_URL);
});

// Endpoint /api/lista-file: restituisce gli MP3 permanenti in puntate/ e jingle/
app.get('/api/lista-file', (req, res) => {
  const listMp3 = (dir) => {
    try { return fs.readdirSync(dir).filter(f => /\.mp3$/i.test(f)).sort(); }
    catch (e) { return []; }
  };
  res.json({ puntate: listMp3(puntateDir), jingle: listMp3(jingleDir) });
});

app.get('/api/palinsesto', (req, res) => {
  syncPalAndProgFromSheet((err, result) => {
    if (!err && result) return res.json(result);
    try { res.json(JSON.parse(fs.readFileSync(palinsestoPath, 'utf8'))); }
    catch (e) { res.status(500).json({ error: 'Errore lettura palinsesto' }); }
  });
});

syncPalAndProgFromSheet();
setInterval(() => syncPalAndProgFromSheet(), 60000);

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

app.post('/api/restart-autodj', checkRegiaAuth, (req, res) => { if (currentSource !== 'live') { startAutoDjLoop(); } res.json({ success: true }); });

app.post('/api/convert-mp3', checkRegiaAuth, (req, res) => {
  res.setHeader('Content-Type', 'audio/mpeg');
  const ff = spawn(ffmpegPath, ['-threads', '1','-i', 'pipe:0', '-f', 'mp3', '-ab', '128k', 'pipe:1']);
  req.pipe(ff.stdin);
  ff.stdout.pipe(res);
  ff.on('error', () => res.status(500).end());
});

app.post('/api/open-recordings', (req, res) => {
  if (process.platform === 'win32') spawn('explorer', [require('os').homedir() + '\\Downloads']);
  res.json({ success: true });
});

wss.on('connection', (ws) => {
  ws.on('close', () => {
    if (ws.studioRole === 'ospite' && ws.studioSlot) {
      wss.clients.forEach(c => {
        if (c.readyState === WebSocket.OPEN && (c.studioRole === 'regia' || c.studioRole === 'obs')) {
          c.send(JSON.stringify({ type: 'studio-peer-left', role: 'ospite', slot: ws.studioSlot }));
        }
      });
    } else if (ws.studioRole === 'regia') {
      wss.clients.forEach(c => {
        if (c.readyState === WebSocket.OPEN && (c.studioRole === 'ospite' || c.studioRole === 'obs')) {
          c.send(JSON.stringify({ type: 'studio-peer-left', role: 'regia', slot: 0 }));
        }
      });
    }
  });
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
        try {
          const cBody = `entry.1410002556=${encodeURIComponent(entry.author)}&entry.1297438538=${encodeURIComponent(entry.text)}&entry.585197920=${entry.isStudio ? 'Studio' : 'Ascoltatore'}`;
          const cReq = https.request({
            hostname: 'docs.' + String.fromCharCode(103) + 'oogle.com',
            path: '/forms/d/e/1FAIpQLSc6DAVDyguBtu_rCg69wrvv1cSn72XKsDRmG6cUWdREIqcuOA' + '/formResponse',
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(cBody) }
          }, () => {});
          cReq.on('error', () => {});
          cReq.write(cBody);
          cReq.end();
        } catch (e) {}
        try { fs.writeFileSync(chatHistPath, JSON.stringify(chatHistory)); } catch (e) {}
        wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify(entry)); });
        return;
      }
      // === REGIA SNELLA (STUDIO): ROUTING MIRATO WEBRTC ===
      if (msg && typeof msg.type === 'string' && msg.type.startsWith('studio-')) {
        if (msg.type === 'studio-register') {
          if (msg.role === 'regia') {
            if (msg.pass !== REGIA_PASSWORD) {
              ws.send(JSON.stringify({ type: 'studio-auth-error' }));
              return;
            }
            ws.studioRole = 'regia';
            ws.studioSlot = 0;
            ws.send(JSON.stringify({ type: 'studio-auth-ok' }));
          } else if (msg.role === 'ospite') {
            const slot = parseInt(msg.slot, 10);
            if (slot >= 1 && slot <= 3) {
              ws.studioRole = 'ospite';
              ws.studioSlot = slot;
              ws.studioName = String(msg.name || ('Ospite ' + slot)).slice(0, 30);
            }
          } else if (msg.role === 'obs') {
            ws.studioRole = 'obs';
            ws.studioSlot = parseInt(msg.slot, 10) || 0;
          }
          // Inoltra registrazione alla regia se presente
          wss.clients.forEach(c => {
            if (c !== ws && c.readyState === WebSocket.OPEN && c.studioRole === 'regia') {
              c.send(JSON.stringify(msg));
            }
          });
          return;
        }
        // Inoltro mirato tra Regia, Ospiti e OBS
        wss.clients.forEach(c => {
          if (c === ws || c.readyState !== WebSocket.OPEN || !c.studioRole) return;
          if (msg.targetRole && c.studioRole !== msg.targetRole) return;
          if (typeof msg.targetSlot === 'number' && c.studioSlot !== msg.targetSlot) return;
          c.send(JSON.stringify(msg));
        });
        return;
      }
      if (msg && typeof msg.type === 'string' && msg.type.startsWith('rtc-')) {
        wss.clients.forEach(c => {
          if (c !== ws && c.readyState === WebSocket.OPEN) c.send(JSON.stringify(msg));
        });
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

// === INGRESSO DIRETTA DA OBS STUDIO (HTTP POST / FFmpeg Custom Output) ===
app.post('/obs-live', (req, res) => {
  if (req.query.pass !== REGIA_PASSWORD) {
    return res.status(401).send('Password Regia errata');
  }
  if (liveFfmpeg) {
    try { liveFfmpeg.stdin.end(); } catch (e) {}
    liveFfmpeg = null;
  }
  stopBgProcess();
  currentSource = 'live';
  currentTrackName = 'Diretta Live OBS Studio';

  const obsFf = spawn(ffmpegPath, [
    '-threads', '1',
    '-i', 'pipe:0',
    '-vn',
    '-c:a', 'libmp3lame',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-f', 'mp3',
    'pipe:1'
  ]);
  liveFfmpeg = obsFf;

  obsFf.stdin.on('error', () => {});
  obsFf.stdout.on('data', (chunk) => broadcastAudio(chunk));

  req.on('data', (chunk) => {
    if (obsFf && obsFf.stdin.writable) obsFf.stdin.write(chunk);
  });

  const endObs = () => {
    if (liveFfmpeg === obsFf) {
      try { obsFf.stdin.end(); } catch (e) {}
      liveFfmpeg = null;
      currentSource = 'idle';
      startAutoDjLoop();
    }
    if (!res.headersSent) res.status(200).end();
  };

  req.on('end', endObs);
  req.on('close', endObs);
  obsFf.on('close', () => {
    if (liveFfmpeg === obsFf) {
      liveFfmpeg = null;
      currentSource = 'idle';
      startAutoDjLoop();
    }
  });
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('====================================================');
  console.log(`Regia Radio Autonoma avviata su: http://localhost:${PORT}/regia.html`);
  console.log(`App Ascoltatori su:              http://localhost:${PORT}/app.html`);
  console.log('====================================================');
  startAutoDjLoop();
});








































try {
  const bootBody = 'entry.234649683=0&entry.1585893179=0&entry.813396366=Sistema&entry.1085517464=RIAVVIO%20SERVER';
  const bReq = https.request({
    hostname: 'docs.' + String.fromCharCode(103) + 'oogle.com',
    path: '/forms/d/e/1FAIpQLSelOjFpRzT5ttBoHTC7bDFDPOHXcELxYJl4ddtm4UWFcmFsaw/formResponse',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(bootBody) }
  }, (res) => console.log('[GOOGLE BOOT]', res.statusCode));
  bReq.on('error', () => {});
  bReq.write(bootBody);
  bReq.end();
} catch (e) {}





// Ricarica gli ultimi 50 messaggi dalla scheda Chat (gid=920548434) all'avvio del server
function loadChatFromGoogleSheet() {
  const fetchChatCsv = (url) => {
    https.get(url, (resp) => {
      if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
        return fetchChatCsv(resp.headers.location);
      }
      if (resp.statusCode !== 200) return;
      let csv = '';
      resp.on('data', chunk => csv += chunk);
      resp.on('end', () => {
        const loaded = [];
        csv.split(/\r?\n/).slice(1).forEach(line => {
          if (!line.trim()) return;
          const cols = parseCsvLine(line);
          const author = (cols[1] || '').trim();
          const text = (cols[2] || '').trim();
          const isStudio = /studio/i.test(cols[3] || '');
          if (author && text) loaded.push({ type: 'chat', author, text, isStudio, ts: Date.now() });
        });
        if (loaded.length > 0) {
          chatHistory = loaded.slice(-50);
          try { fs.writeFileSync(chatHistPath, JSON.stringify(chatHistory)); } catch (e) {}
          console.log('[CHAT SYNC] Ripristinati', chatHistory.length, 'messaggi dalla scheda Chat (gid=920548434)');
        }
      });
    }).on('error', () => {});
  };
  fetchChatCsv(CHAT_CSV_URL);
}
loadChatFromGoogleSheet();
