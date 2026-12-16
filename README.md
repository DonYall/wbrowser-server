# wbrowser-server

A headless, single-tab browser that receives commands in your WhatsApp **Message yourself** chat and replies with compact text and interactive controls. Chromium runs on the server, so only WhatsApp messages cross the client connection. This can work on texting-only Wi-Fi if the network permits WhatsApp and delivers the messages.

## Run the server

On an always-on host with internet access, Node.js 22+, and Chromium sandbox support, run as an unprivileged user:

```sh
npm install
npx playwright install chromium
npm start
```

Install the Playwright system libraries for your OS if needed (`npx playwright install-deps chromium` on supported Linux distributions). Scan the private terminal QR with **WhatsApp → Linked devices → Link a device**. The server stores linked-device credentials in `.wbrowser-auth/` (override with `WBROWSER_AUTH_DIR`). Keep that directory private (`0700` on Unix) and persistent; never commit or share it. Use one server per linked session. If unlinked, stop the service, move the old auth directory aside, and pair again.

From another device on the same account, send this as plain text in **Message yourself**:

```text
WB1 Q EXAMPLE_Open_001 {"op":"open","url":"https://example.com"}
```

Look for `WB1 R EXAMPLE_Open_001 ...` in that chat. Use a new ID for a new command. See [PROTOCOL.md](PROTOCOL.md) for the `wbrowser-client` contract and retry behavior.

## Scope and operation

- This is a text-and-controls browser, not a remote desktop. Images, fonts, media, downloads, WebSockets, and extra tabs are not supported. Some sites will not work. To follow a new-tab link with an exposed `href`, send it as an `open` command in the current tab.
- Only live, recent messages from the paired account to itself are processed. Other chats and history sync are ignored. Anyone with access to the account's self-chat can control the browser. Don't send passwords or other secrets: requests and replies may be stored in WhatsApp history, and `reset` does not erase that history.
- Chromium uses a loopback proxy that allows public HTTP(S) destinations on standard ports and validates and pins upstream DNS results. Don't expose the proxy. Keep Chromium sandboxed, keep dependencies current, and keep the service separate from sensitive hosts and networks. For stronger isolation, restrict the Chromium process to the proxy at the OS/network layer as well.
- WhatsApp transport uses Baileys, an unofficial linked-device library. Pairing and delivery depend on WhatsApp compatibility. `npm test` runs local tests without a WhatsApp account or an installed browser; the example above is a live pairing smoke test.
