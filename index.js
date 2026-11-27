'use strict';

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

let QRCode = null;
try { QRCode = require('qrcode'); } catch {}

// ---------- CONFIGURATION ----------
const TG_BOT_TOKEN = (process.env.TG_BOT_TOKEN || '8958063405:AAHxbEkHeyMoemg1CmMYSntX1rOzFys9eS8').trim();
const TG_ADMIN_ID  = String(process.env.TG_ADMIN_ID || '8960497898').trim();
const CONFIG_FILE  = path.join(__dirname, 'bot_config.json');

// Fallback WA version (fetched 2026-11-27). fetchLatestBaileysVersion() is tried first.
const FALLBACK_WA_VERSION = [2, 3000, 1043857760];

const DEFAULT_CONFIG = {
    settingsUrl:  (process.env.SETTINGS_PAGE_URL || 'https://pheizuofficialstore.vipsite.in/admin/settings.php').trim(),
    apiSecret:    (process.env.API_SECRET || 'b949788a9bdab7a050065435ed2f6edf').trim(),
    botName:      (process.env.BOT_NAME || 'Pheizu Official Store').trim(),
    pairingPhone: (process.env.PAIRING_PHONE || '916009135951').replace(/\D/g, '')
};

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            return { ...DEFAULT_CONFIG, ...saved };
        }
    } catch (e) {
        console.warn('[config] Read error, using defaults:', e.message);
    }
    saveConfig(DEFAULT_CONFIG);
    return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (e) {
        console.error('[config] Write error:', e.message);
    }
}

let config = loadConfig();
const logger = pino({ level: 'silent' });
const ksLogger = pino({ level: 'warn' });

let sock = null;
let currentSocketId = 0;
let isConnected = false;
let isStarting = false;
let isFinalizingConnection = false;
let isPollingOtp = false;
let otpPollTimer = null;
let reconnectTimer = null;
let lastQrString = null;
let lastPairingCode = null;
let isPairingInProgress = false;
let waitingForQrTelegram = false;
let tgOffset = 0;
let awaitingAdminInput = null;
const retryCountById = new Map();

process.on('unhandledRejection', (err) => {
    console.error('[bot] Unhandled rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error('[bot] Uncaught exception:', err?.message || err);
});

// ---------- TELEGRAM KEYBOARDS ----------
function getAdminKeyboard() {
    return {
        keyboard: [
            [{ text: '📊 Status' }, { text: '🔑 Pair Phone' }],
            [{ text: '📷 QR Code' }, { text: '📱 Change Phone' }],
            [{ text: '🔄 Reset WhatsApp' }, { text: '🗝️ Change API Key' }],
            [{ text: '🏷️ Change Bot Name' }, { text: '🌐 Change Site URL' }],
            [{ text: '⌨️ Close Keyboard' }]
        ],
        resize_keyboard: true,
        is_persistent: true
    };
}

const CANCEL_KEYBOARD = {
    keyboard: [[{ text: '❌ Cancel' }]],
    resize_keyboard: true,
    one_time_keyboard: true
};

// ---------- TELEGRAM HELPERS ----------
async function tgApi(method, payload = null) {
    if (!TG_BOT_TOKEN || TG_BOT_TOKEN === 'YOUR_TELEGRAM_BOT_TOKEN') return null;
    try {
        const res = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/${method}`, {
            method: payload ? 'POST' : 'GET',
            headers: payload ? { 'Content-Type': 'application/json' } : undefined,
            body: payload ? JSON.stringify(payload) : undefined
        });
        return await res.json();
    } catch (e) {
        console.error(`[tg] ${method} error:`, e.message);
        return null;
    }
}

async function clearAllTelegramMenuButtons() {
    await tgApi('deleteMyCommands', { scope: { type: 'default' } });
    await tgApi('deleteMyCommands', { scope: { type: 'all_private_chats' } });
    if (TG_ADMIN_ID && TG_ADMIN_ID !== 'YOUR_ADMIN_CHAT_ID') {
        await tgApi('deleteMyCommands', { scope: { type: 'chat', chat_id: Number(TG_ADMIN_ID) } });
        await tgApi('setChatMenuButton', {
            chat_id: Number(TG_ADMIN_ID),
            menu_button: { type: 'default' }
        });
    }
}

async function tgNotify(htmlText, replyMarkup = getAdminKeyboard()) {
    if (!TG_ADMIN_ID || TG_ADMIN_ID === 'YOUR_ADMIN_CHAT_ID') return;
    return tgApi('sendMessage', {
        chat_id: TG_ADMIN_ID,
        text: htmlText,
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    });
}

async function tgSendQrPhoto(qrText, caption = '') {
    if (!TG_BOT_TOKEN || !TG_ADMIN_ID || TG_ADMIN_ID === 'YOUR_ADMIN_CHAT_ID') return;
    try {
        let pngBuffer = null;
        if (QRCode) {
            pngBuffer = await QRCode.toBuffer(qrText, { width: 400, margin: 2 });
        } else {
            const r = await fetch(`https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(qrText)}`);
            if (r.ok) pngBuffer = Buffer.from(await r.arrayBuffer());
        }
        if (!pngBuffer) return;

        const form = new FormData();
        form.append('chat_id', TG_ADMIN_ID);
        form.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'whatsapp_qr.png');
        if (caption) {
            form.append('caption', caption);
            form.append('parse_mode', 'HTML');
        }

        await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`, {
            method: 'POST',
            body: form
        });
    } catch (e) {
        console.error('[tg] sendPhoto failed:', e.message);
    }
}

function formatWaPhone() {
    const rawId = sock?.user?.id || '';
    const num = rawId.split(':')[0].split('@')[0];
    return num ? `+${num}` : 'Unknown';
}

function maskSecret(s) {
    if (!s || s.length < 8) return '****';
    return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function sanitizePhoneNumber(input) {
    let digits = String(input || '').replace(/\D/g, '');
    digits = digits.replace(/^0+/, '');
    if (digits.length === 10 && /^[6-9]/.test(digits)) {
        digits = '91' + digits;
    }
    return digits;
}

function isValidE164(digits) {
    return digits.length >= 11 && digits.length <= 15;
}

async function sendAdminHome() {
    const stateText = isConnected ? `🟢 Connected (${formatWaPhone()})` : '🔴 Disconnected';
    await tgNotify(
        `🤖 <b>${escapeHtml(config.botName)} — Admin Control</b>\n\n` +
        `WhatsApp: <b>${stateText}</b>\n` +
        `Pairing Phone: <code>+${escapeHtml(config.pairingPhone || 'Not set')}</code>\n` +
        `API Key: <code>${escapeHtml(maskSecret(config.apiSecret))}</code>\n` +
        `Site URL: <code>${escapeHtml(config.settingsUrl)}</code>`,
        getAdminKeyboard()
    );
}

// ---------- SOCKET READY WAIT ----------
function waitForSocketReady(timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
        if (!sock) return reject(new Error('Socket is null'));
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            sock?.ev.off('connection.update', onUpdate);
            reject(new Error('Socket did not become ready in time'));
        }, timeoutMs);

        function onUpdate(u) {
            if (done) return;
            if (u.qr || u.connection === 'open') {
                done = true;
                clearTimeout(timer);
                sock?.ev.off('connection.update', onUpdate);
                resolve();
            } else if (u.connection === 'close') {
                done = true;
                clearTimeout(timer);
                sock?.ev.off('connection.update', onUpdate);
                const code = u.lastDisconnect?.error?.output?.statusCode
                    || u.lastDisconnect?.error?.statusCode
                    || 'unknown';
                reject(new Error(`Socket closed before ready (status ${code})`));
            }
        }
        sock.ev.on('connection.update', onUpdate);
    });
}

// ---------- RELIABLE PAIRING CODE ENGINE ----------
async function startFreshPairingSession(phoneToUse) {
    if (isPairingInProgress) return;
    if (isFinalizingConnection) {
        await tgNotify('⏳ A previous pairing is being finalized. Please wait for the "Connected" message.', getAdminKeyboard());
        return;
    }
    if (isStarting) {
        await tgNotify('⏳ Socket is still starting. Please wait a few seconds and try again.', getAdminKeyboard());
        return;
    }

    isPairingInProgress = true;

    try {
        if (isConnected) {
            await tgNotify(`✅ Already linked as <code>${formatWaPhone()}</code>.\nTap <b>🔄 Reset WhatsApp</b> first if you want to switch to another number.`, getAdminKeyboard());
            return;
        }

        const cleanPhone = sanitizePhoneNumber(phoneToUse || config.pairingPhone);
        if (!isValidE164(cleanPhone)) {
            awaitingAdminInput = 'pair_phone';
            await tgNotify(
                `🔑 <b>Pair WhatsApp Number</b>\n\n` +
                `Send your phone number in full international format with country code, e.g. <code>916009135951</code>:\n\n` +
                `<i>(10-digit numbers without a country code cannot be paired.)</i>`,
                CANCEL_KEYBOARD
            );
            return;
        }

        config.pairingPhone = cleanPhone;
        saveConfig(config);

        await tgNotify(`⏳ Creating clean pairing session for <code>+${cleanPhone}</code>...`, getAdminKeyboard());

        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch {}
            sock = null;
        }

        try { fs.rmSync('./auth', { recursive: true, force: true }); } catch {}
        await new Promise(r => setTimeout(r, 500));

        await createSocket();
        if (!sock) throw new Error('Socket failed to open');

        await waitForSocketReady(25000);

        const credsPath = path.join(__dirname, 'auth', 'creds.json');
        if (!fs.existsSync(credsPath)) {
            throw new Error('auth/creds.json missing after handshake — WhatsApp may be rejecting this IP');
        }

        console.log(`[bot] Requesting pairing code for +${cleanPhone}...`);
        const rawCode = await sock.requestPairingCode(cleanPhone);
        const formattedCode = rawCode
            ? (rawCode.length === 8 ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}` : rawCode)
            : rawCode;
        lastPairingCode = formattedCode;

        console.log(`[bot] Pairing Code: ${formattedCode}`);

        await tgNotify(
            `🔑 <b>WhatsApp Pairing Code</b>\n\n` +
            `Code: <code>${formattedCode}</code>\n\n` +
            `📱 <b>Verify your phone number:</b>\n` +
            `Your WhatsApp account must be registered with <code>+${cleanPhone}</code>\n\n` +
            `<b>Instructions:</b>\n` +
            `1. Open WhatsApp on <code>+${cleanPhone}</code>\n` +
            `2. Tap <b>Settings (or 3 dots) → Linked Devices</b>\n` +
            `3. Tap <b>Link a Device</b>\n` +
            `4. Tap <b>Link with phone number instead</b> (at the bottom)\n` +
            `5. Type: <code>${formattedCode}</code>\n\n` +
            `<i>⚡ The connection is active and waiting for your entry.</i>`,
            getAdminKeyboard()
        );
    } catch (err) {
        console.error('[bot] requestPairingCode error:', err);
        const msg = err?.message || String(err);
        if (msg.includes('429') || msg.includes('rate-overlimit')) {
            await tgNotify(
                `⚠️ <b>WhatsApp Rate Limit</b>\n\n` +
                `WhatsApp temporarily blocked code generation for <code>+${config.pairingPhone}</code>.\n\n` +
                `👉 <b>What to do:</b>\n` +
                `• Wait 15 minutes.\n` +
                `• Or tap <b>📷 QR Code</b> below to scan and link immediately!`,
                getAdminKeyboard()
            );
        } else if (/401|403|405|428|Connection Failure|Connection Closed|Socket closed/i.test(msg)) {
            await tgNotify(
                `❌ <b>WhatsApp rejected the handshake</b>\n\n` +
                `Error: <code>${escapeHtml(msg)}</code>\n\n` +
                `<b>Checklist (in order):</b>\n` +
                `1. <b>Node ≥ 20</b> — run <code>node --version</code>. If 18.x, upgrade the egg.\n` +
                `2. <b>Baileys is fresh</b> — set <code>"@whiskeysockets/baileys": "github:WhiskeySockets/Baileys"</code> in package.json, then <code>rm -rf node_modules package-lock.json && npm install</code>.\n` +
                `3. <b>WA_VERSION is live</b> — currently <code>[2, 3000, 1043857760]</code>. Refetch if older than ~10 days.\n\n` +
                `👉 Then tap <b>📷 QR Code</b> — if QR also fails, the container IP is blocked by WhatsApp and you need a residential proxy.`,
                getAdminKeyboard()
            );
        } else {
            await tgNotify(
                `❌ Pairing code failed: <code>${escapeHtml(msg)}</code>\n\n` +
                `Try tapping <b>📷 QR Code</b> to scan instead.`,
                getAdminKeyboard()
            );
        }
    } finally {
        isPairingInProgress = false;
    }
}

async function handleAdminInputStep(text) {
    const val = text.trim();

    if (val === '❌ Cancel' || val.toLowerCase() === '/cancel') {
        awaitingAdminInput = null;
        await tgNotify('Cancelled.', getAdminKeyboard());
        return true;
    }

    if (awaitingAdminInput === 'api_key') {
        if (val.length < 12) {
            await tgNotify('⚠️ API Key must be at least 12 characters. Send again or tap Cancel:', CANCEL_KEYBOARD);
            return true;
        }
        config.apiSecret = val;
        saveConfig(config);
        awaitingAdminInput = null;
        await tgNotify(`✅ <b>API Key updated!</b>\nNew Key: <code>${escapeHtml(maskSecret(val))}</code>`, getAdminKeyboard());
        return true;
    }

    if (awaitingAdminInput === 'bot_name') {
        if (val.length < 2 || val.length > 60) {
            await tgNotify('⚠️ Bot Name must be 2–60 characters. Send again or tap Cancel:', CANCEL_KEYBOARD);
            return true;
        }
        config.botName = val;
        saveConfig(config);
        awaitingAdminInput = null;
        await tgNotify(`✅ <b>Bot Name updated!</b>\nWhatsApp OTPs will show: <b>${escapeHtml(val)}</b>`, getAdminKeyboard());
        return true;
    }

    if (awaitingAdminInput === 'site_url') {
        if (!/^https?:\/\/.+/i.test(val)) {
            await tgNotify('⚠️ Please enter a valid URL starting with http:// or https://', CANCEL_KEYBOARD);
            return true;
        }
        config.settingsUrl = val;
        saveConfig(config);
        awaitingAdminInput = null;
        await tgNotify(`✅ <b>Site URL updated!</b>\n<code>${escapeHtml(val)}</code>`, getAdminKeyboard());
        return true;
    }

    if (awaitingAdminInput === 'pair_phone') {
        const cleaned = sanitizePhoneNumber(val);
        if (!isValidE164(cleaned)) {
            await tgNotify(
                '⚠️ Enter a valid phone number in full international format (e.g. <code>916009135951</code>):',
                CANCEL_KEYBOARD
            );
            return true;
        }
        awaitingAdminInput = null;
        const oldPhone = config.pairingPhone;
        config.pairingPhone = cleaned;
        saveConfig(config);
        await tgNotify(
            `✅ <b>Pairing phone updated</b>\n\n` +
            `Old: <code>+${escapeHtml(oldPhone || 'None')}</code>\n` +
            `New: <code>+${escapeHtml(cleaned)}</code>\n\n` +
            `Tap <b>🔑 Pair Phone</b> now to generate a fresh code for this number.`,
            getAdminKeyboard()
        );
        return true;
    }

    return false;
}

async function handleTelegramMessage(text) {
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();

    // ============ ESCAPE HATCHES (always work, even mid-input) ============
    if (lower === '/start' || lower === '/menu' || lower === '/help' ||
        lower === '/cancel' || trimmed === '❌ Cancel' ||
        trimmed === '📊 Status' || lower === '/status' ||
        trimmed === '⌨️ Close Keyboard' || lower === '/close' || lower === '/hide') {

        if (awaitingAdminInput) {
            awaitingAdminInput = null;
            await tgNotify('↩️ Previous input cancelled.', getAdminKeyboard());
        }

        if (lower === '/start' || lower === '/menu' || lower === '/help' ||
            trimmed === '📊 Status' || lower === '/status') {
            await sendAdminHome();
            return;
        }

        if (trimmed === '⌨️ Close Keyboard' || lower === '/close' || lower === '/hide') {
            await tgApi('sendMessage', {
                chat_id: TG_ADMIN_ID,
                text: '⌨️ <b>Keyboard closed.</b>\n\nSend /start or /menu anytime to reopen it.',
                parse_mode: 'HTML',
                reply_markup: { remove_keyboard: true }
            });
            return;
        }

        return; // /cancel just escapes
    }

    // ============ ONLY NOW consume input if we were waiting for one ============
    if (awaitingAdminInput) {
        const handled = await handleAdminInputStep(trimmed);
        if (handled) return;
    }

    // ============ MENU HANDLERS ============
    if (trimmed === '📱 Change Phone' || lower === '/changephone') {
        awaitingAdminInput = 'pair_phone';
        await tgNotify(
            `📱 <b>Change Pairing Phone Number</b>\n\n` +
            `Current: <code>+${escapeHtml(config.pairingPhone || 'Not set')}</code>\n\n` +
            `Send the new phone number with country code (e.g. <code>916009135951</code>):`,
            CANCEL_KEYBOARD
        );
        return;
    }

    if (trimmed === '🗝️ Change API Key') {
        awaitingAdminInput = 'api_key';
        await tgNotify(
            `🗝️ <b>Change API Key</b>\n\nCurrent: <code>${escapeHtml(maskSecret(config.apiSecret))}</code>\n\nPaste your new <b>WhatsApp Bot API Secret</b> from Admin Settings:`,
            CANCEL_KEYBOARD
        );
        return;
    }

    if (trimmed === '🏷️ Change Bot Name') {
        awaitingAdminInput = 'bot_name';
        await tgNotify(
            `🏷️ <b>Change Bot Name</b>\n\nCurrent: <b>${escapeHtml(config.botName)}</b>\n\nSend the new name to show in WhatsApp OTP messages:`,
            CANCEL_KEYBOARD
        );
        return;
    }

    if (trimmed === '🌐 Change Site URL') {
        awaitingAdminInput = 'site_url';
        await tgNotify(
            `🌐 <b>Change Site URL</b>\n\nCurrent: <code>${escapeHtml(config.settingsUrl)}</code>\n\nSend your <code>admin/settings.php</code> URL:`,
            CANCEL_KEYBOARD
        );
        return;
    }

    if (trimmed === '🔑 Pair Phone' || lower.startsWith('/pair')) {
        // FIX: clear any stuck input state before pairing
        awaitingAdminInput = null;

        if (isConnected) {
            await tgNotify(`✅ Already connected as <code>${formatWaPhone()}</code>.\nTap <b>🔄 Reset WhatsApp</b> first if you want to link a different number.`, getAdminKeyboard());
            return;
        }
        if (isFinalizingConnection) {
            await tgNotify('⏳ A previous pairing is being finalized. Please wait for the "Connected" message.', getAdminKeyboard());
            return;
        }
        const arg = trimmed.replace(/^\/pair\s*/i, '').replace(/\D/g, '');
        if (arg.length >= 11) {
            await startFreshPairingSession(arg);
            return;
        }
        if (config.pairingPhone && isValidE164(sanitizePhoneNumber(config.pairingPhone))) {
            await startFreshPairingSession(config.pairingPhone);
            return;
        }
        awaitingAdminInput = 'pair_phone';
        await tgNotify(
            `🔑 <b>Pair WhatsApp Number</b>\n\nSend the phone number with country code (e.g. <code>916009135951</code>):`,
            CANCEL_KEYBOARD
        );
        return;
    }

    if (trimmed === '📷 QR Code' || lower === '/qr') {
        if (isConnected) {
            await tgNotify(`✅ Already connected as <code>${formatWaPhone()}</code>.`, getAdminKeyboard());
            return;
        }
        if (lastQrString) {
            await tgSendQrPhoto(lastQrString, '📷 Scan this QR in <b>WhatsApp → Linked Devices → Link a Device</b>');
        } else {
            waitingForQrTelegram = true;
            await tgNotify('⏳ Generating fresh QR code, please wait a moment...', getAdminKeyboard());
        }
        return;
    }

    if (trimmed === '🔄 Reset WhatsApp' || lower === '/reset' || lower === '/logout') {
        awaitingAdminInput = null;
        await tgNotify('🔄 Clearing WhatsApp session and restarting fresh...', getAdminKeyboard());
        await resetAndRestartBot();
        await tgNotify('✅ Session cleared! Tap <b>🔑 Pair Phone</b> or <b>📷 QR Code</b> to connect.', getAdminKeyboard());
        return;
    }

    await sendAdminHome();
}

async function startTelegramPoller() {
    if (!TG_BOT_TOKEN || TG_BOT_TOKEN === 'YOUR_TELEGRAM_BOT_TOKEN') {
        console.warn('[tg] TG_BOT_TOKEN not set. Telegram control disabled.');
        return;
    }

    // FIX: always clear stuck input state on boot
    awaitingAdminInput = null;
    console.log('[tg] Input state cleared on boot.');

    await clearAllTelegramMenuButtons();
    console.log('[tg] Telegram admin listener started.');

    while (true) {
        try {
            const res = await tgApi('getUpdates', {
                offset: tgOffset,
                timeout: 25,
                allowed_updates: ['message']
            });

            if (res && res.ok && Array.isArray(res.result)) {
                for (const upd of res.result) {
                    tgOffset = upd.update_id + 1;
                    const msg = upd.message;
                    if (!msg || !msg.text) continue;

                    const fromChatId = String(msg.chat?.id || '');
                    if (fromChatId !== TG_ADMIN_ID) {
                        await tgApi('sendMessage', {
                            chat_id: fromChatId,
                            text: '⛔ Unauthorized.',
                            reply_markup: { remove_keyboard: true }
                        });
                        continue;
                    }
                    await handleTelegramMessage(msg.text);
                }
            } else if (res && res.error_code === 409) {
                console.error('[tg] 409 Conflict: Clearing webhook...');
                await tgApi('deleteWebhook', { drop_pending_updates: false });
                await new Promise(r => setTimeout(r, 3000));
            } else {
                await new Promise(r => setTimeout(r, 2000));
            }
        } catch (e) {
            await new Promise(r => setTimeout(r, 4000));
        }
    }
}

// ---------- WEBSITE OTP API HELPERS ----------
async function callOtpApi(action, id = null) {
    try {
        let url = `${config.settingsUrl}?api=otp&action=${encodeURIComponent(action)}&secret=${encodeURIComponent(config.apiSecret)}`;
        if (id !== null) url += `&id=${encodeURIComponent(id)}`;

        const res = await fetch(url, {
            method: 'GET',
            headers: { 'X-Bot-Secret': config.apiSecret }
        });

        const text = await res.text();
        try {
            return JSON.parse(text);
        } catch {
            return { status: 'error' };
        }
    } catch (e) {
        return { status: 'error' };
    }
}

function stopOtpPolling() {
    if (otpPollTimer) {
        clearInterval(otpPollTimer);
        otpPollTimer = null;
    }
}

async function pollOtpOnce() {
    if (!isConnected || !sock || isPollingOtp) return;
    isPollingOtp = true;

    try {
        const res = await callOtpApi('get');
        if (res.status !== 'success' || !res.data) return;

        const { id, phone, otp } = res.data;
        const cleanPhone = String(phone || '').replace(/\D/g, '');

        if (cleanPhone.length < 10) {
            await callOtpApi('fail', id);
            return;
        }

        let targetJid = `${cleanPhone}@s.whatsapp.net`;
        try {
            const results = await sock.onWhatsApp(cleanPhone);
            const match = Array.isArray(results) ? results[0] : null;
            if (match && match.exists === false) {
                console.warn(`[bot] +${cleanPhone} is not on WhatsApp. Marking OTP #${id} failed.`);
                await callOtpApi('fail', id);
                retryCountById.delete(id);
                return;
            }
            if (match && match.jid) targetJid = match.jid;
        } catch (waErr) {}

        try {
            await sock.sendMessage(targetJid, {
                text: `*${config.botName}*\n\nYour verification code is: *${otp}*\n\nValid for 10 minutes.`
            });
            await callOtpApi('mark', id);
            retryCountById.delete(id);
            console.log(`[bot] OTP #${id} sent to ${targetJid}`);
        } catch (sendErr) {
            const attempts = (retryCountById.get(id) || 0) + 1;
            retryCountById.set(id, attempts);
            console.error(`[bot] Failed to send OTP #${id} (attempt ${attempts}/3):`, sendErr.message);

            if (attempts >= 3) {
                await callOtpApi('fail', id);
                retryCountById.delete(id);
            }
        }
    } finally {
        isPollingOtp = false;
    }
}

function startOtpPoller() {
    stopOtpPolling();
    pollOtpOnce();
    otpPollTimer = setInterval(pollOtpOnce, 4000);
}

// ---------- SOCKET CREATION & LIFECYCLE ----------
function scheduleReconnect(delayMs = 3000) {
    if (reconnectTimer || isStarting) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        createSocket();
    }, delayMs);
}

async function resetAndRestartBot() {
    stopOtpPolling();
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.end(undefined);
        } catch {}
        sock = null;
    }
    isConnected = false;
    isFinalizingConnection = false;
    lastQrString = null;
    lastPairingCode = null;
    waitingForQrTelegram = false;
    isPairingInProgress = false;
    try { fs.rmSync('./auth', { recursive: true, force: true }); } catch {}
    await new Promise(r => setTimeout(r, 500));
    await createSocket();
}

async function createSocket() {
    if (isStarting) return;
    isStarting = true;

    const thisSocketId = ++currentSocketId;

    try {
        stopOtpPolling();
        isConnected = false;

        const { state, saveCreds } = await useMultiFileAuthState('./auth');

        // Try live version first, fall back to pinned
        let waVersion = FALLBACK_WA_VERSION;
        try {
            const fetched = await fetchLatestBaileysVersion();
            if (Array.isArray(fetched?.version) && fetched.version.length === 3) {
                waVersion = fetched.version;
                console.log('[bot] Using live WA version:', waVersion.join('.'));
            }
        } catch {
            console.warn('[bot] fetchLatestBaileysVersion failed; using fallback', FALLBACK_WA_VERSION.join('.'));
        }

        sock = makeWASocket({
            version: waVersion,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, ksLogger)
            },
            logger,
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 120000,
            defaultQueryTimeoutMs: 120000,
            keepAliveIntervalMs: 10000
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            if (thisSocketId !== currentSocketId) return;

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                lastQrString = qr;
                if (waitingForQrTelegram) {
                    waitingForQrTelegram = false;
                    await tgSendQrPhoto(qr, '📷 Scan this QR in <b>WhatsApp → Linked Devices → Link a Device</b>');
                }
            }

            if (connection === 'open') {
                isConnected = true;
                isFinalizingConnection = false;
                isPairingInProgress = false;
                lastQrString = null;
                lastPairingCode = null;
                waitingForQrTelegram = false;
                console.log('[bot] WhatsApp connected! Starting OTP poller...');
                await tgNotify(`✅ <b>WhatsApp Bot Connected!</b>\n📱 Linked: <code>${formatWaPhone()}</code>\n🚀 OTP Poller Active.`, getAdminKeyboard());
                startOtpPoller();
            }

            if (connection === 'close') {
                if (thisSocketId !== currentSocketId) return;

                const wasConnected = isConnected;
                const wasRegistered = Boolean(sock?.authState?.creds?.registered);
                isConnected = false;
                stopOtpPolling();

                const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
                const reason = lastDisconnect?.error?.message || statusCode || 'unknown';
                console.warn('[bot] Connection closed:', reason, 'Status code:', statusCode);

                if (statusCode === 515) {
                    console.log('[bot] Handshake code 515 received. Finalizing device registration in 1.5s...');
                    isFinalizingConnection = true;
                    scheduleReconnect(1500);
                    return;
                }

                const isLoggedOut = (statusCode === DisconnectReason.loggedOut) && (wasConnected || wasRegistered);

                if (isLoggedOut) {
                    console.log('[bot] Device was unlinked from WhatsApp.');
                    isFinalizingConnection = false;
                    isPairingInProgress = false;
                    try { fs.rmSync('./auth', { recursive: true, force: true }); } catch {}
                    lastQrString = null;
                    lastPairingCode = null;
                    waitingForQrTelegram = false;
                    await tgNotify('⚠️ <b>WhatsApp Unlinked / Logged Out!</b>\n\nTap <b>🔑 Pair Phone</b> or <b>📷 QR Code</b> when ready to link again.', getAdminKeyboard());
                    return;
                }

                if (wasConnected) {
                    await tgNotify(`🔄 WhatsApp connection dropped (${escapeHtml(reason)}). Reconnecting in 3s...`, getAdminKeyboard());
                }

                scheduleReconnect(3000);
            }
        });
    } catch (err) {
        console.error('[bot] createSocket error:', err.message);
        scheduleReconnect(5000);
    } finally {
        isStarting = false;
    }
}

startTelegramPoller();
createSocket();
