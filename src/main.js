import { mkdir, stat } from 'node:fs/promises';
import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';
import { chromium } from 'playwright';
import qr from 'qrcode-terminal';
import { startBrowser } from './browser.js';
import { startEgress } from './egress.js';
import { incomingSelfText } from './self-chat.js';
import { createService } from './service.js';

// Baileys 6 can expose its default through CommonJS interop.
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } =
  typeof baileys.default === 'function' ? baileys : baileys.default;
const logger = pino({ level: 'silent' });

async function start() {
  process.umask(0o077);
  const authDir = process.env.WBROWSER_AUTH_DIR || '.wbrowser-auth';
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  if ((await stat(authDir)).mode & 0o077) throw new Error('The WhatsApp auth directory must be private (chmod 700).');
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const proxy = await startEgress();
  let browser;
  try { browser = await startBrowser(chromium, proxy.url); }
  catch {
    await proxy.close();
    throw new Error('Could not start sandboxed Chromium. Install Playwright Chromium and check sandbox support.');
  }

  const service = createService(command => browser.run(command));
  const terminal = new Set([DisconnectReason.loggedOut, DisconnectReason.badSession,
    DisconnectReason.forbidden, DisconnectReason.multideviceMismatch, DisconnectReason.connectionReplaced]);
  let socket, retry, stopping = false, retryDelay = 1000;
  let saves = Promise.resolve();

  async function stop(code = 0, message) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    if (message) console.error(message);
    clearTimeout(retry);
    const active = socket;
    socket = null;
    const forced = setTimeout(() => process.exit(code), 5000);
    forced.unref();
    try { active?.end(undefined); } catch { /* Already disconnected. */ }
    await Promise.allSettled([saves, browser.close(), proxy.close()]);
    clearTimeout(forced);
  }

  function scheduleReconnect(quick = false) {
    if (stopping) return;
    retry = setTimeout(connect, quick ? 50 : retryDelay);
    if (!quick) retryDelay = Math.min(retryDelay * 2, 30_000);
  }

  function connect() {
    if (stopping) return;
    let sock;
    try {
      sock = makeWASocket({
        auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false,
        shouldSyncHistoryMessage: () => false, getMessage: async () => undefined,
        connectTimeoutMs: 15_000, defaultQueryTimeoutMs: 15_000,
      });
    } catch {
      console.error('Could not connect to WhatsApp; retrying.');
      scheduleReconnect();
      return;
    }
    socket = sock;
    let connected = false;
    const online = () => !stopping && connected && socket === sock;

    sock.ev.on('creds.update', () => {
      if (socket !== sock) return;
      saves = saves.then(saveCreds).catch(() => {
        void stop(1, 'Could not save WhatsApp credentials; check the auth directory.');
      });
    });
    sock.ev.on('connection.update', ({ qr: pairingCode, connection, lastDisconnect }) => {
      if (stopping || socket !== sock) return;
      if (pairingCode) {
        console.log('Scan with WhatsApp → Linked devices → Link a device. Keep this QR private.');
        qr.generate(pairingCode, { small: true });
      }
      if (connection === 'open') {
        connected = true;
        retryDelay = 1000;
        console.log('WhatsApp connected; listening for WB1 requests in Message yourself.');
      }
      if (connection === 'close') {
        connected = false;
        socket = null;
        const status = lastDisconnect?.error?.output?.statusCode;
        if (terminal.has(status)) {
          void stop(1, 'WhatsApp pairing ended or was rejected. Check Linked devices before restarting or re-pairing.');
        } else {
          const restart = status === DisconnectReason.restartRequired;
          if (!restart) console.error('WhatsApp disconnected; reconnecting.');
          scheduleReconnect(restart);
        }
      }
    });
    sock.ev.on('messages.upsert', update => {
      if (!online()) return;
      const identities = [sock.user?.id, sock.user?.lid, state.creds.me?.id, state.creds.me?.lid];
      for (const { jid, text } of incomingSelfText(update, identities)) {
        service.submit(text, { online, send: frame => sock.sendMessage(jid, { text: frame }) });
      }
    });
  }

  process.once('SIGINT', () => { void stop(); });
  process.once('SIGTERM', () => { void stop(); });
  browser.onDisconnect(() => { void stop(1, 'Chromium disconnected. Restart the server to continue.'); });
  connect();
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
