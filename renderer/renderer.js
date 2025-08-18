
// ----------------------
// renderer.js
// ver1.0.0
// ----------------------

(() => {
    'use strict';

    const $ = (id) => document.getElementById(id);

    function setStatus(kind, message) {
        const el = $('status');
        if (!el) return;
        const cls = kind === 'error' ? 'err' : kind === 'warn' ? 'warn' : 'ok';
        el.innerHTML = `<span class="badge ${cls}">${kind.toUpperCase()}</span>${message}`;
        console.log('[petpon]', kind, message);
    }

    // ----- インジケータ（明示的にクラスを付け外し）
    function setIndicator(monitoring, onair) {
        const mon = $('monDot');
        const on  = $('onDot');
        if (mon) {
            mon.classList.remove('green', 'red');
            if (monitoring) mon.classList.add('green'); // 監視＝緑
        }
        if (on) {
            on.classList.remove('green', 'red');
            if (onair) on.classList.add('red');
        }
    }

    function randomRoomName(len = 28) {
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        let s = '';
        try {
            if (window.crypto?.getRandomValues) {
                const buf = new Uint32Array(len);
                window.crypto.getRandomValues(buf);
                for (let i = 0; i < len; i++) s += chars[buf[i] % chars.length];
                return s;
            }
        } catch {}
        for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
        return s;
    }

    function bridgeReady() {
        return !!(window.petpon
            && typeof window.petpon.getSettings === 'function'
            && typeof window.petpon.saveSettings === 'function'
            && typeof window.petpon.getDerivedUrls === 'function');
    }

    async function refreshQR() {
        if (!bridgeReady()) return;
        const { jitsi, sheetOpen } = await window.petpon.getDerivedUrls();

        const urlJ = $('urlJitsi');   const imgJ = $('qrJitsi');
        const urlS = $('urlSheet');   const imgS = $('qrSheet');

        if (urlJ) urlJ.textContent = jitsi || '?';
        if (urlS) urlS.textContent = sheetOpen || '?';

        const q = (u) => u ? `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(u)}` : '';
        if (imgJ) imgJ.src = q(jitsi);
        if (imgS) imgS.src = q(sheetOpen);
    }

    async function saveSettingsPartial(patch) {
        if (!bridgeReady()) return;
        const base = await window.petpon.getSettings();
        await window.petpon.saveSettings(Object.assign({}, base, patch));
        await refreshQR();
    }

    document.addEventListener('DOMContentLoaded', () => {
        const roomLabel    = $('roomLabel');
        const regenRoom    = $('regenRoom');
        const sheetUrlEl   = $('sheetUrl');
        const pollingEl    = $('pollingSec');
        const saveBtn      = $('saveBtn');
        const startBtn     = $('startBtn');
        const stopBtn      = $('stopBtn');
        const testOpenBtn  = $('testOpen');
        const refreshQRBtn = $('refreshQR');
        const openMeet     = $('openMeet');

        setStatus('info', 'UI ready');
        setIndicator(false, false);

        (async () => {
            if (!bridgeReady()) { setStatus('error','preload が読み込まれていません（window.petpon 未定義）'); return; }
            const s = await window.petpon.getSettings();
            let room = (s.roomName || '').trim();
            if (!room) { room = randomRoomName(28); await window.petpon.saveSettings({ roomName: room }); }
            if (roomLabel) roomLabel.textContent = room;
            if (sheetUrlEl) sheetUrlEl.value = s.sheetUrl || '';
            if (pollingEl)  pollingEl.value  = String(s.pollingSec || 3);

            // メインプロセスからの状態反映
            window.petpon.onStatus?.((p) => setStatus(p.type, p.message));
            window.petpon.onIndicator?.((p) => setIndicator(!!p.monitoring, !!p.onair));

            await refreshQR();
        })().catch(e => setStatus('error', '設定読込エラー: ' + e.message));

        if (regenRoom) {
            regenRoom.addEventListener('click', async () => {
                try {
                    const v = randomRoomName(28);
                    if (roomLabel) roomLabel.textContent = v;
                    await saveSettingsPartial({ roomName: v });
                    setStatus('info', 'ルーム名を再生成しました');
                } catch (e) { setStatus('error', `再生成エラー: ${e.message}`); }
            });
        }

        if (saveBtn) {
            saveBtn.addEventListener('click', async () => {
                if (!bridgeReady()) return setStatus('error','preload未読込');
                await window.petpon.saveSettings({
                    roomName: roomLabel?.textContent || '',
                    sheetUrl: sheetUrlEl?.value || '',
                    pollingSec: Number(pollingEl?.value || 3)
                });
                setStatus('ok', '設定を保存しました');
                await refreshQR();
            });
        }

        if (startBtn) {
            startBtn.addEventListener('click', async () => {
                if (!bridgeReady()) return setStatus('error','preload未読込');
                await window.petpon.saveSettings({
                    roomName: roomLabel?.textContent || '',
                    sheetUrl: sheetUrlEl?.value || '',
                    pollingSec: Number(pollingEl?.value || 3)
                });
                await window.petpon.startMonitoring();
                setStatus('info', '監視開始しました');
                setIndicator(true, false); 
            });
        }

        if (stopBtn) {
            stopBtn.addEventListener('click', async () => {
                if (!bridgeReady()) return setStatus('error','preload未読込');
                await window.petpon.stopMonitoring();
                setStatus('info', '監視停止しました');
                setIndicator(false, false); 
            });
        }

        if (testOpenBtn) {
            testOpenBtn.addEventListener('click', async () => {
                if (!bridgeReady()) return setStatus('error','preload未読込');
                await window.petpon.manualOpenJitsi();
            });
        }
        if (refreshQRBtn) refreshQRBtn.addEventListener('click', refreshQR);
        if (openMeet) {
            openMeet.addEventListener('click', (e) => {
                e.preventDefault();
                if (!bridgeReady()) return setStatus('error','preload未読込');
                window.petpon.openExternal('https://meet.jit.si/');
            });
        }

        window.addEventListener('error', (ev) => setStatus('error', `Renderer error: ${ev.message || ev.error}`));
        window.addEventListener('unhandledrejection', (ev) => setStatus('error', `Unhandled: ${String(ev.reason)}`));
    });
})();
