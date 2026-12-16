import { randomBytes } from 'node:crypto';
import { webUrl } from './egress.js';
import { pageModel } from './page-model.js';
import { CommandError } from './protocol.js';

const actionKinds = { click: ['link', 'button'], fill: ['input'], choose: ['select'], enter: ['input'] };
const skippedResources = new Set(['image', 'media', 'font']);
const stale = () => new CommandError('stale_view', 'This control is no longer current. Read the page and try again.');
const dispose = async handle => { await handle?.dispose().catch(() => {}); };

async function clearView(session) {
  const view = session.view;
  session.view = null;
  await dispose(view?.elements);
}

export async function startBrowser(chromium, proxyUrl) {
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    proxy: { server: proxyUrl, bypass: '<-loopback>' },
    args: ['--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  });
  let current;

  async function discard() {
    const session = current;
    current = null;
    if (!session) return;
    session.cancelled = true;
    await session.context?.close().catch(() => {});
  }

  async function sessionForCommand() {
    if (current?.page && !current.page.isClosed()) return current;
    await discard();
    const session = { revision: 0, view: null, cancelled: false };
    current = session;
    const context = await browser.newContext({
      viewport: { width: 900, height: 760 }, acceptDownloads: false, serviceWorkers: 'block',
    });
    if (session.cancelled) {
      await context.close();
      throw new Error('Browser session closed');
    }
    session.context = context;
    context.setDefaultTimeout(5000);
    context.setDefaultNavigationTimeout(12_000);
    await context.route('**/*', route => {
      try {
        webUrl(route.request().url());
        if (!skippedResources.has(route.request().resourceType())) return route.continue().catch(() => {});
      } catch { /* Refuse non-web or non-public destinations. */ }
      return route.abort().catch(() => {});
    });
    await context.routeWebSocket('**/*', socket => socket.close().catch(() => {}));
    const page = await context.newPage();
    session.page = page;
    context.on('page', popup => { void popup.close().catch(() => {}); });
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) session.revision++; });
    return session;
  }

  async function snapshot(session) {
    const { page, revision } = session;
    let url = page.url();
    if (url !== 'about:blank') {
      try { url = webUrl(url).href; }
      catch { throw new CommandError('blocked_url', 'That page is not a public HTTP(S) URL.'); }
    }
    // Fetch the serializable model without replacing live DOM references with selectors.
    const handle = await page.evaluateHandle(pageModel);
    let modelHandle, elements;
    try {
      modelHandle = await handle.getProperty('model');
      const model = await modelHandle.jsonValue();
      elements = await handle.getProperty('elements');
      if (revision !== session.revision || session.cancelled) throw stale();
      const view = randomBytes(9).toString('base64url');
      const controls = new Map(model.blocks.filter(block => block.id).map(block => [block.id, block]));
      session.view = { id: view, revision, elements, controls };
      elements = null; // Ownership moved to the current view.
      return { ok: true, view, page: { ...model, url: url.length <= 2048 ? url : null } };
    } finally {
      await Promise.all([dispose(handle), dispose(modelHandle), dispose(elements)]);
    }
  }

  async function act(session, command) {
    const view = session.view;
    if (!view || view.id !== command.view || view.revision !== session.revision) throw stale();
    const control = view.controls.get(command.target);
    if (!actionKinds[command.op].includes(control?.kind)) {
      throw new CommandError('invalid_target', 'This control does not support that action.');
    }
    if (command.op === 'choose' && !control.options.some(option => !option.disabled && option.value === command.value)) {
      throw new CommandError('invalid_target', 'Choose an enabled option from the current view.');
    }
    let handle;
    try {
      handle = await view.elements.getProperty(String(command.target - 1));
      const element = handle.asElement();
      if (!element || view.revision !== session.revision || !await element.evaluate(node => node.isConnected)) throw stale();
      await clearView(session);
      if (command.op === 'click') await element.click();
      if (command.op === 'fill') await element.fill(command.value);
      if (command.op === 'choose') await element.selectOption({ value: command.value });
      if (command.op === 'enter') await element.press('Enter');
    } finally {
      await dispose(handle);
    }
  }

  async function execute(command) {
    let url;
    if (command.op === 'open') {
      try { url = webUrl(command.url).href; }
      catch { throw new CommandError('blocked_url', 'Use an absolute, public HTTP(S) URL without credentials or a custom port.'); }
    }
    if (command.op === 'reset') await discard();
    const session = await sessionForCommand();
    const { page } = session;
    if (Object.hasOwn(actionKinds, command.op)) await act(session, command);
    else {
      await clearView(session);
      const nav = { waitUntil: 'domcontentloaded' };
      if (command.op === 'open') await page.goto(url, nav);
      if (command.op === 'back') await page.goBack(nav);
      if (command.op === 'forward') await page.goForward(nav);
      if (command.op === 'reload') await page.reload(nav);
      if (command.op === 'scroll') await page.evaluate(direction => {
        const step = Math.max(1, innerHeight * 0.8);
        const top = { top: 0, bottom: document.scrollingElement?.scrollHeight ?? 0,
          up: scrollY - step, down: scrollY + step }[direction];
        scrollTo({ top, behavior: 'instant' });
      }, command.direction);
    }
    return snapshot(session);
  }

  return {
    async run(command) {
      let timer;
      try {
        return await Promise.race([
          execute(command),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new CommandError(
            'browser_timeout', 'The page stopped responding; the browser session was cleared.')), 25_000); }),
        ]);
      } catch (error) {
        if (error instanceof CommandError) {
          if (error.code === 'browser_timeout') await discard();
          throw error;
        }
        if (!current?.page || current.page.isClosed()) await discard();
        throw new CommandError('browser_error', 'The browser could not complete the command. Read the page or open a new URL.');
      } finally {
        clearTimeout(timer);
      }
    },
    onDisconnect: listener => browser.on('disconnected', listener),
    close: () => browser.close(),
  };
}
