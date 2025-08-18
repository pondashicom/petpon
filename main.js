// ------------------
// main.js
// ver 1.0.1
// ------------------

const {
    app, BrowserWindow, ipcMain, shell, Notification,
    session, Menu, dialog, powerSaveBlocker, powerMonitor, nativeImage
} = require('electron');
app.disableHardwareAcceleration();

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const path  = require('path');
const https = require('node:https');
const Store = require('electron-store');
const iconv = require('iconv-lite');

const JITSI_PARTITION = 'persist:petpon_jitsi';

const store = new Store({
    name: 'settings',
    defaults: { roomName: '', sheetUrl: '', pollingSec: 3 }
});

// アイコン
const ICON_WIN = path.join(__dirname, 'assets', 'icons', 'pet-pon.ico');       // Windows用
const ICON_PNG = path.join(__dirname, 'assets', 'icons', 'pet-pon_512.png');   // Linux用fallback
function appIcon() {
    const p = process.platform === 'win32' ? ICON_WIN : ICON_PNG;
    return nativeImage.createFromPath(p);
}

// 定義
let mainWindow = null;
let jitsiWindow = null;
let pollingTimer = null;
let prevOn = false;
let isQuitting = false;

// Power blockers
let psbMonitorId = -1;  // 監視中: prevent-app-suspension
let psbOnAirId   = -1;  // 配信中: prevent-display-sleep

// Jitsi ヘルス監視
let jitsiHealthTimer = null;
let jitsiRecoveryAttempts = 0;
let jitsiWaitHostTicks = 0;
let jitsiAuthTicks = 0;

// ヘルパー
function safeSend(channel, payload) {
    try {
        if (!mainWindow) return;
        if (mainWindow.isDestroyed()) return;
        const wc = mainWindow.webContents;
        if (!wc || wc.isDestroyed()) return;
        wc.send(channel, payload);
    } catch {}
}

// メインウインドウ生成
function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 1100,
        height: 760,
        icon: appIcon(),
        minWidth: 900,
        minHeight: 680,
        useContentSize: true,
        backgroundColor: '#292828',
        autoHideMenuBar: false,
        show: true,
        center: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('com.petpon.app');

    // Media permission
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
        const url = wc.getURL();
        if (permission === 'media' && url.startsWith('https://meet.jit.si/')) return cb(true);
        cb(false);
    });
    const jitsiSess = session.fromPartition(JITSI_PARTITION);
    jitsiSess.setPermissionRequestHandler((wc, permission, cb) => {
        const url = wc.getURL();
        if (permission === 'media' && url.startsWith('https://meet.jit.si/')) return cb(true);
        cb(false);
    });
    // Block weird protocols in Jitsi window
    jitsiSess.webRequest.onBeforeRequest(
        { urls: ['*://*/*', 'jitsi-meet:*', 'intent:*', 'chrome-extension://*/*'] },
        (details, cb) => {
            const u = details.url || '';
            if (u.startsWith('jitsi-meet:') || u.startsWith('intent:') || /chrome-extension:\/\//i.test(u)) {
                safeSend('status', { type: 'warn', message: `外部起動をブロック: ${u}` });
                return cb({ cancel: true });
            }
            cb({});
        }
    );

    // Dev menu
    const template = [
        {
            label: '表示',
            submenu: [
                { role: 'reload', label: 'Reload' },
                { role: 'forceReload', label: 'Force Reload' },
                { type: 'separator' },
                { role: 'toggleDevTools', label: 'Toggle DevTools' },
                { type: 'separator' },
                {
                    label: 'キャッシュ削除',
                    click: async () => {
                        try {
                            await session.defaultSession.clearCache();
                            await session.defaultSession.clearStorageData({
                                storages: ['appcache','serviceworkers','caches','localstorage','indexdb','websql','shadercache']
                            });
                            safeSend('status', { type: 'info', message: 'キャッシュ削除→再読み込み' });
                            if (!mainWindow?.isDestroyed()) mainWindow.reload();
                        } catch (e) {
                            dialog.showErrorBox('キャッシュ削除に失敗', e.message);
                        }
                    }
                },
                {
                    label: 'Jitsiセッション初期化',
                    click: async () => {
                        try {
                            const s = session.fromPartition(JITSI_PARTITION);
                            await s.clearCache();
                            await s.clearStorageData(); // Cookie/LocalStorage など
                            safeSend('status', { type: 'info', message: 'Jitsiセッションを初期化しました。もう一度サインインしてください。' });
                        } catch (e) {
                            dialog.showErrorBox('Jitsiセッション初期化に失敗', e.message);
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'アプリ終了',
                    accelerator: 'CmdOrCtrl+Q',
                    click: () => {
                        try { stopMonitoring(); } catch {}
                        try { closeJitsi(); } catch {}
                        isQuitting = true;
                        app.quit();
                    }
                }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));

    // Power events log
    powerMonitor.on('suspend', () => safeSend('status', { type:'warn', message:'OSがサスペンドへ（監視中は抑止中）' }));
    powerMonitor.on('resume',  () => safeSend('status', { type:'info', message:'レジュームしました' }));
    powerMonitor.on('lock-screen',   () => safeSend('status', { type:'warn', message:'画面ロック' }));
    powerMonitor.on('unlock-screen', () => safeSend('status', { type:'info', message:'画面ロック解除' }));

    createMainWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
});

app.on('before-quit', () => {
    isQuitting = true;
    stopAppNoSleep();
    stopDisplayNoSleep();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// URL生成
function jitsiUrl(roomName) {
    if (!roomName) return '';
    const base = `https://meet.jit.si/${encodeURIComponent(roomName)}`;
    const hash = [
        'config.prejoinPageEnabled=false',
        'config.startWithVideoMuted=false',
        'config.startWithAudioMuted=false',
        'config.disableDeepLinking=true',
        'userInfo.displayName=petpon'
    ].join('&');
    return `${base}#${hash}`;
}

// 監視用CSV
function buildCsvUrl(inputUrl) {
    try {
        const u = new URL(inputUrl);
        if (u.pathname.includes('/spreadsheets/d/e/') && u.pathname.includes('/pub')) {
            u.searchParams.set('output', 'csv');
            return u.toString();
        }
        const m = u.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
        if (m) {
            const id  = m[1];
            const gid = u.searchParams.get('gid');
            const base = new URL(`https://docs.google.com/spreadsheets/d/${id}/export`);
            base.searchParams.set('format', 'csv');
            base.searchParams.set('range', 'A2');
            if (gid) base.searchParams.set('gid', gid);
            return base.toString();
        }
        return inputUrl;
    } catch { return inputUrl; }
}

// QR生成（閲覧用URL）
function buildViewUrl(inputUrl) {
    try {
        const u = new URL(inputUrl);
        const m = u.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
        if (m) {
            const id  = m[1];
            const gid = u.searchParams.get('gid');
            const view = new URL(`https://docs.google.com/spreadsheets/d/${id}/edit`);
            if (gid) view.hash = `gid=${gid}`;
            return view.toString();
        }
        if (u.pathname.includes('/spreadsheets/d/e/') && u.pathname.includes('/pub')) return inputUrl;
        return inputUrl;
    } catch { return inputUrl; }
}

// CSVのフェッチ
function decodeBuf(buf) {
    const u8 = buf.toString('utf8');
    let sjis = null;
    try { sjis = iconv.decode(buf, 'Shift_JIS'); } catch {}
    if (!sjis) return u8;
    const score = (s) => {
        const jp  = (s.match(/[\u3040-\u30FF\u4E00-\u9FFF]/g) || []).length;
        const rep = (s.match(/\uFFFD/g) || []).length;
        return jp - rep * 2;
    };
    return score(sjis) > score(u8) ? sjis : u8;
}
async function getCsvText(url) {
    if (typeof fetch === 'function') {
        const res = await fetch(url, {
            cache: 'no-store',
            headers: { 'User-Agent': 'petpon/0.6.2', 'Accept': 'text/csv,text/plain,*/*' },
            redirect: 'follow'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        return decodeBuf(Buffer.from(ab));
    }
    return await new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'petpon/0.6.2', 'Accept': 'text/csv,text/plain,*/*' } }, (res) => {
            if (res.statusCode >= 300 && res.headers.location) {
                const next = new URL(res.headers.location, url).toString();
                return resolve(getCsvText(next));
            }
            if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
            const chunks = [];
            res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => resolve(decodeBuf(Buffer.concat(chunks))));
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    });
}

// ガード
const ALLOWED_HOSTS = [
    'meet.jit.si',
    'web-cdn.jitsi.net',
    'accounts.google.com',
    'apis.google.com',
    'gstatic.com',
    'googleusercontent.com',
    'google.com',
    'github.com',
    'www.facebook.com',
    'facebook.com',
    'appleid.apple.com',
    'login.microsoftonline.com',
    'firebaseapp.com',
    'firebaseio.com'
];
function isAllowedUrl(u) {
    try {
        const x = new URL(u);
        return ALLOWED_HOSTS.some(h => x.hostname === h || x.hostname.endsWith('.' + h));
    } catch { return false; }
}

function attachWebGuards(win) {
    const wc = win.webContents;

    wc.setWindowOpenHandler(({ url }) => {
        // 危険なプロトコルは即キャンセル
        if (url.startsWith('jitsi-meet:') || url.startsWith('intent:') || url.startsWith('chrome-extension://')) {
            safeSend('status', { type: 'warn', message: `外部起動をブロック: ${url}` });
            return { action: 'deny' };
        }

        // Firebase/Google が about:blank 起点のポップアップを使うケースを許可
        if (url === 'about:blank') {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    parent: win,
                    modal: true,
                    width: 720,
                    height: 760,
                    autoHideMenuBar: true,
                    backgroundColor: '#111',
                    webPreferences: {
                        partition: JITSI_PARTITION,
                        contextIsolation: true,
                        nodeIntegration: false,
                        sandbox: false
                    }
                }
            };
        }

        // 認証系はポップアップを許可（同じ partition で Cookie/認証を共有）
        let host = '';
        try { host = new URL(url).hostname; } catch {}
        const isAuth =
            /(^|\.)accounts\.google\.com$/.test(host) ||
            /(^|\.)google\.com$/.test(host) ||
            /(^|\.)login\.microsoftonline\.com$/.test(host) ||
            /(^|\.)appleid\.apple\.com$/.test(host) ||
            /(^|\.)github\.com$/.test(host) ||
            /(^|\.)facebook\.com$/.test(host) ||
            /(^|\.)firebaseapp\.com$/.test(host) ||
            /(^|\.)firebaseio\.com$/.test(host);

        if (isAuth) {
            safeSend('status', { type: 'info', message: `認証ポップアップを許可: ${url}` });
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    parent: win,
                    modal: true,
                    width: 720,
                    height: 760,
                    autoHideMenuBar: true,
                    backgroundColor: '#111',
                    webPreferences: {
                        partition: JITSI_PARTITION,
                        contextIsolation: true,
                        nodeIntegration: false,
                        sandbox: false
                    }
                }
            };
        }

        // それ以外の許可ドメインは同一ウィンドウへ遷移
        if (isAllowedUrl(url)) {
            safeSend('status', { type: 'info', message: `同一ウィンドウ遷移: ${url}` });
            win.loadURL(url).catch(() => {});
            return { action: 'deny' };
        }

        // 不明ドメインは拒否
        safeSend('status', { type: 'warn', message: `外部遷移をブロック: ${url}` });
        return { action: 'deny' };
    });

    wc.on('will-navigate', (e, url) => {
        if (!isAllowedUrl(url)) {
            e.preventDefault();
            safeSend('status', { type: 'warn', message: `外部遷移をブロック: ${url}` });
        }
    });
}

// パワーセーバーやスクリーンセーバーの抑止
function startAppNoSleep() {
    if (psbMonitorId === -1) {
        psbMonitorId = powerSaveBlocker.start('prevent-app-suspension');
        if (!isQuitting) safeSend('status', { type: 'info', message: '監視中: スリープ抑止を開始' });
    }
}
function stopAppNoSleep() {
    if (psbMonitorId !== -1) {
        try { powerSaveBlocker.stop(psbMonitorId); } catch {}
        psbMonitorId = -1;
        if (!isQuitting) safeSend('status', { type: 'info', message: '監視停止: スリープ抑止を解除' });
    }
}
function startDisplayNoSleep() {
    if (psbOnAirId === -1) {
        psbOnAirId = powerSaveBlocker.start('prevent-display-sleep');
        if (!isQuitting) safeSend('status', { type: 'info', message: '配信中: 画面オフ抑止を開始' });
    }
}
function stopDisplayNoSleep() {
    if (psbOnAirId !== -1) {
        try { powerSaveBlocker.stop(psbOnAirId); } catch {}
        psbOnAirId = -1;
        if (!isQuitting) safeSend('status', { type: 'info', message: '配信終了: 画面オフ抑止を解除' });
    }
}

// jitsi ウォッチドッグ
function startJitsiWatchdog() {
    clearInterval(jitsiHealthTimer);
    jitsiRecoveryAttempts = 0;
    jitsiWaitHostTicks = 0;
    jitsiAuthTicks = 0;

    if (!jitsiWindow || jitsiWindow.isDestroyed()) return;

    jitsiHealthTimer = setInterval(async () => {
        try {
            if (!jitsiWindow || jitsiWindow.isDestroyed()) return;

            const res = await jitsiWindow.webContents.executeJavaScript(`
                (function(){
                    const norm = s => (s||'').toString().replace(/\\s+/g,'').toLowerCase();
                    const state = (window.APP && APP.conference && APP.conference.getConnectionState)
                        ? (APP.conference.getConnectionState() || '')
                        : '';
                    const body = norm(document.body.innerText || '');
                    const waiting = body.includes('参加を依頼中') || body.includes('waitformoderator') || body.includes('waitingforhost');
                    const ended = body.includes('callended') || body.includes('通話が終了') || body.includes('disconnected');
                    const auth = /auth|firebase/.test(location.href) || body.includes('signinwithgoogle');
                    return { state, waiting, ended, href: location.href };
                })();
            `, true);

            // 認証で止まっている
            if (res?.auth) {
                jitsiAuthTicks++;
                if (jitsiAuthTicks === 6) {
                    safeSend('status', { type: 'warn', message: 'ホスト認証で停止中。サインインを完了してください。' });
                    notify('petpon', 'ホスト認証で待機中。サインインを完了してください。');
                }
                return;
            } else {
                jitsiAuthTicks = 0;
            }

            // 「ホスト待ち」
            if (res?.waiting) {
                jitsiWaitHostTicks++;
                if (jitsiWaitHostTicks % 3 === 0) {
                    await jitsiWindow.webContents.executeJavaScript(`
                        (function(){
                            const norm = s => (s||'').toString().replace(/\\s+/g,'').toLowerCase();
                            const hit = Array.from(document.querySelectorAll('button,[role="button"],a'))
                                .find(el => {
                                    const t = norm(el.innerText||el.textContent||'');
                                    return ['iamthehost','私はホストです','私がホストです','ホスト'].some(k => t.includes(norm(k)));
                                });
                            try { hit && hit.click(); } catch(_){}
                        })();
                    `, true);
                }
                return;
            } else {
                jitsiWaitHostTicks = 0;
            }

            // 切断/終了を検知
            const state = (res?.state || '').toLowerCase();
            const disconnected = state === 'disconnected' || res?.ended;

            if (disconnected) {
                if (jitsiRecoveryAttempts < 2) {
                    const delay = (jitsiRecoveryAttempts === 0 ? 1000 : 4000);
                    jitsiRecoveryAttempts++;
                    safeSend('status', { type: 'warn', message: `切断を検知。自動再接続(${jitsiRecoveryAttempts}/2)…` });
                    setTimeout(() => {
                        const rn = (store.get('roomName') || '').trim();
                        const url = jitsiUrl(rn);
                        if (jitsiWindow && !jitsiWindow.isDestroyed()) {
                            jitsiWindow.loadURL(url).catch(()=>{});
                        }
                    }, delay);
                } else {
                    safeSend('status', { type: 'error', message: '再接続に失敗。配信を終了します。' });
                    notify('petpon', '配信が切断されました。必要なら A2 を入れ直すか「今すぐ起動」で再開してください。');
                    closeJitsi();
                }
            }
        } catch {}
    }, 10000);
}
function stopJitsiWatchdog() {
    clearInterval(jitsiHealthTimer);
    jitsiHealthTimer = null;
    jitsiRecoveryAttempts = 0;
    jitsiWaitHostTicks = 0;
    jitsiAuthTicks = 0;
}

// Jitsi ウインドウ生成
function openJitsi(manual = false) {
    const roomName = (store.get('roomName') || '').trim();
    const url = jitsiUrl(roomName);
    if (!url) { safeSend('status', { type: 'error', message: 'ルーム名が未設定です。' }); return; }

    if (!jitsiWindow || jitsiWindow.isDestroyed()) {
        jitsiWindow = new BrowserWindow({
            width: 1040,
            height: 680,
            icon: appIcon(),
            minWidth: 880,
            minHeight: 600,
            useContentSize: true,
            backgroundColor: '#000000',
            autoHideMenuBar: false,
            show: true,
            center: true,
            webPreferences: {
                partition: JITSI_PARTITION,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: false
            }
        });

        // メインJitsiにも UA
        jitsiWindow.webContents.setUserAgent(CHROME_UA);
        attachWebGuards(jitsiWindow);

        // 認証ポップアップ等で生成される**子ウィンドウ**にも UA とガードを付与
        jitsiWindow.webContents.on('did-create-window', (child) => {
            try {
                child.webContents.setUserAgent(CHROME_UA);
                attachWebGuards(child);
            } catch {}
        });

        const autoClickHost = async () => {
            const code = `
                (function(){
                    const norm = s => (s || '').toString().replace(/\\s+/g,'').toLowerCase();
                    const match = t => {
                        const txt = norm(t);
                        const pats = [
                            'iamthehost','i am the host','host','moderator',
                            '私はホストです','私がホストです','私はホスト','ホストです','ホスト'
                        ];
                        return pats.some(p => txt.includes(norm(p)));
                    };
                    let tries = 0, max = 40;
                    const tick = () => {
                        tries++;
                        const nodes = Array.from(document.querySelectorAll('button,[role="button"],a'));
                        for (const el of nodes) {
                            const t = (el.innerText || el.textContent || '');
                            if (match(t)) { try { el.click(); return; } catch(_){} }
                        }
                        const bodyTxt = norm(document.body.innerText || '');
                        if (tries < max && (bodyTxt.includes('参加を依頼中') || bodyTxt.includes('waitformoderator') || bodyTxt.includes('waitingforhost'))) {
                            setTimeout(tick, 700);
                        }
                    };
                    tick();
                })();
            `;
            try { await jitsiWindow.webContents.executeJavaScript(code, true); } catch {}
        };
        const forceAvOn = async () => {
            const code = `
                (function(){
                    let tries = 0, max = 16;
                    const step = () => {
                        tries++;
                        if (window.APP && APP.conference) {
                            try { if (APP.conference.isLocalAudioMuted && APP.conference.isLocalAudioMuted()) APP.conference.muteAudio(false); } catch(e){}
                            try { if (APP.conference.isLocalVideoMuted && APP.conference.isLocalVideoMuted()) APP.conference.muteVideo(false); } catch(e){}
                        }
                        const micBtn = document.querySelector('[data-testid="toolbar.button.mute"], button[aria-label*="mute" i], button[aria-label*="ミュート" i]');
                        const camBtn = document.querySelector('[data-testid="toolbar.button.camera"], button[aria-label*="camera" i], button[aria-label*="カメラ" i]');
                        const micOn = micBtn && micBtn.getAttribute('aria-pressed') === 'true';
                        const camOn = camBtn && camBtn.getAttribute('aria-pressed') === 'true';
                        if (micBtn && micOn) micBtn.click();
                        if (camBtn && camOn) camBtn.click();
                        if (tries < max) setTimeout(step, 800);
                    };
                    step();
                })();
            `;
            try { await jitsiWindow.webContents.executeJavaScript(code, true); } catch {}
        };

        jitsiWindow.webContents.on('did-finish-load', () => { autoClickHost(); forceAvOn(); });
        jitsiWindow.webContents.on('did-navigate', (_e, nav) => {
            if (/meet\.jit\.si\//.test(nav) || /web-cdn\.jitsi\.net\/auth-static/.test(nav)) {
                autoClickHost(); forceAvOn();
            }
            if (/auth|firebase/i.test(nav)) {
                safeSend('status', { type: 'info', message: 'ホスト認証ページへ遷移中…' });
            }
        });
        jitsiWindow.on('closed', () => {
            jitsiWindow = null;
            stopDisplayNoSleep();
            stopJitsiWatchdog();
            safeSend('indicator', { monitoring: !!pollingTimer, onair: false });
        });
    }

    // 抑止系
    startDisplayNoSleep();
    startAppNoSleep();

    safeSend('status', { type: 'info', message: `Jitsi起動（内蔵）: ${url}${manual ? '（手動）' : ''}` });
    jitsiWindow.loadURL(url).catch(e => {
        safeSend('status', { type: 'error', message: `Jitsiロード失敗: ${e.message}` });
    });

    // ヘルス監視開始
    startJitsiWatchdog();
}

function closeJitsi() {
    if (jitsiWindow && !jitsiWindow.isDestroyed()) {
        jitsiWindow.close();
        jitsiWindow = null;
    }
    stopDisplayNoSleep();
    stopJitsiWatchdog();
}

// 監視
async function tickOnce() {
    const sheetUrl = store.get('sheetUrl');
    const roomName = store.get('roomName');
    if (!roomName) { safeSend('status', { type: 'error', message: 'ルーム名を設定してください。' }); return; }
    if (!sheetUrl) { safeSend('status', { type: 'error', message: 'スプレッドシートURLを設定してください。' }); return; }

    const csvUrl = buildCsvUrl(sheetUrl);
    try {
        const text = await getCsvText(csvUrl);
        const cleaned = String(text || '').replace(/^\uFEFF/, '');
        const firstLine = cleaned.split(/\r?\n/)[0] ?? '';
        let a2 = (firstLine.split(',')[0] ?? '').trim();
        if (/^".*"$/.test(a2)) a2 = a2.slice(1, -1);

        const isOn = a2.length > 0;
        safeSend('status', { type: 'info', message: `A2="${a2}" → ${isOn ? 'ON' : 'OFF'}` });

        if (isOn && !prevOn) {
            shell.beep();
            openJitsi();
            notify('petpon', '配信を開始しました。');
        } else if (!isOn && prevOn) {
            closeJitsi();
            notify('petpon', '配信を終了しました。');
        }

        prevOn = isOn;
        safeSend('indicator', { monitoring: true, onair: isOn });
    } catch (e) {
        safeSend('status', { type: 'warn', message: `A2取得失敗: ${e.message}` });
        safeSend('indicator', { monitoring: true, onair: prevOn });
    }
}

function startMonitoring() {
    const sec = Number(store.get('pollingSec')) || 3;
    if (pollingTimer) clearInterval(pollingTimer);
    prevOn = false;
    startAppNoSleep(); // 監視開始時にスリープ抑止
    safeSend('status', { type: 'info', message: `監視開始（${sec}s）` });
    safeSend('indicator', { monitoring: true, onair: false });
    tickOnce().catch(() => {});
    pollingTimer = setInterval(() => tickOnce().catch(() => {}), sec * 1000);
}

function stopMonitoring() {
    if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
    stopAppNoSleep();
    closeJitsi();
    safeSend('indicator', { monitoring: false, onair: false });
    safeSend('status', { type: 'info', message: '監視停止' });
}

function notify(title, body) { try { new Notification({ title, body }).show(); } catch {} }

// IPC
ipcMain.handle('getSettings', () => ({
    roomName: store.get('roomName'),
    sheetUrl: store.get('sheetUrl'),
    pollingSec: store.get('pollingSec')
}));
ipcMain.handle('saveSettings', (_e, data) => {
    if (typeof data.roomName === 'string') store.set('roomName', data.roomName.trim());
    if (typeof data.sheetUrl === 'string') store.set('sheetUrl', data.sheetUrl.trim());
    if (data.pollingSec) store.set('pollingSec', Number(data.pollingSec));
    return true;
});
ipcMain.handle('startMonitoring', () => { startMonitoring(); return true; });
ipcMain.handle('stopMonitoring',  () => { stopMonitoring();  return true; });
ipcMain.handle('getDerivedUrls', () => {
    const roomName = store.get('roomName') || '';
    const sheetUrl = store.get('sheetUrl') || '';
    return {
        jitsi: roomName ? jitsiUrl(roomName) : '',
        sheetCsv: sheetUrl ? buildCsvUrl(sheetUrl) : '',
        sheetOpen: sheetUrl ? buildViewUrl(sheetUrl) : ''
    };
});
ipcMain.handle('manualOpenJitsi', () => { openJitsi(true); return true; });
ipcMain.handle('openExternal', (_e, url) => { shell.openExternal(url); return true; });
