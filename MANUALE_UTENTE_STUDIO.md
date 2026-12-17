
## 4. Andare in Diretta Radio direttamente da OBS Studio
1. In OBS apri **Impostazioni -> Uscita -> Modalita di uscita: Avanzata -> Scheda Registrazione**.
2. Imposta **Tipo**: `Uscita personalizzata (FFmpeg)` e **Tipo di uscita FFmpeg**: `Uscita su URL`.
3. Nel campo **Percorso file o URL** inserisci:
   `https://<tuo-dominio>/view-studio.html?slot=mix`
4. Imposta **Formato contenitore**: `mp3`, **Codificatore audio**: `libmp3lame`, **Bitrate audio**: `128 Kbps` (lascia il video disattivato).
5. Premi **Avvia Registrazione** in OBS per entrare subito in onda su `/live-stream` (l'AutoDJ si ferma da solo e riparte quando premi Stop).

## 5. Flusso Consigliato: Diretta da Studio + Backup MP3 Solo Audio su OBS
1. **In Regia (studio.html)**: clicca **📡 Vai in Diretta** per andare subito in onda sulla radio e **⏺ Avvia REC** per salvare le 2 tracce WAV separate per Audacity 4.
2. **Su OBS Studio (Backup MP3 Solo Audio)**:
   - Aggiungi una sola fonte **Browser** con URL: `https://<tuo-dominio>/view-studio.html?slot=mix`
   - Spunta **Controlla audio tramite OBS**.
   - In **Impostazioni -> Uscita -> Registrazione**, imposta formato **MP3** (128 o 192 kbps) e premi **Avvia Registrazione** in OBS per avere subito un file MP3 unico di sicurezza pronto senza conversioni.

