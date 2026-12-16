# WB1: WhatsApp text transport

Use the linked account's **Message yourself** chat in both directions. Every frame is a plain-text WhatsApp message. The server accepts live self-chat messages no more than ten minutes old (and no more than two minutes ahead of its clock). History does not replay commands.

## Client → server

```text
WB1 Q <id> <JSON object>
```

Separate fields with one ASCII space. Generate a fresh random ID of 16–32 ASCII letters, digits, underscores or hyphens (for example, 12 random bytes encoded as base64url). The entire UTF-8 message must be at most 4096 bytes. Each object must contain exactly the fields listed for the operation:

| `op` | Other fields | Meaning |
| --- | --- | --- |
| `open` | `url` (string, 1–2048 code units) | Navigate to an absolute public `http://` or `https://` URL on a standard port, without credentials. |
| `read` | — | Return the current viewport again, including any dynamic updates. |
| `back`, `forward`, `reload` | — | Navigate current-tab history or refresh. |
| `scroll` | `direction`: `up`, `down`, `top`, or `bottom` | Scroll the main document. |
| `click` | `view`, `target` | Activate a link or button. |
| `fill` | `view`, `target`, `value` (string, up to 1024 code units) | Replace a text input's contents. |
| `choose` | `view`, `target`, `value` (string, up to 1024 code units) | Select an enabled option by its exact `value`. |
| `enter` | `view`, `target` | Press Enter on a text input. |
| `reset` | — | Clear the browser context (including cookies and history); return an empty page. |

`view` is the 12-character token from the current reply; `target` is the integer block ID (1–999). Use only enabled controls from the latest view; even `read` issues a new token. If an action reports `stale_view`, read again and use the new controls. Send one command at a time to avoid invalidating views out of order.

## Server → client

```text
WB1 R <id> <part> <total> <codec> <data>
```

`part` is 1-based; `total` is 1–8. Each `data` segment contains up to 3000 base64url characters. Match the request ID, collect and deduplicate by part number, then concatenate in numeric order **before** decoding base64url. `codec` is `j` for UTF-8 JSON or `g` for gzip-compressed UTF-8 JSON. All parts of a reply have the same `total` and `codec`.

Example decoded success:

```json
{
  "ok": true,
  "view": "abcdefghijkl",
  "page": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "scroll": { "top": true, "end": true },
    "clipped": false,
    "blocks": [{ "kind": "heading", "text": "Example Domain" }]
  }
}
```

`url` can be `about:blank` or `null` (URL exceeds the size limit). Block kinds are `heading`, `text`, `link`, `button`, `input`, and `select`. Blocks always have `text`; actionable controls have an `id`. Disabled controls have `disabled: true` and no ID. A link may include `href`; send it as an `open` command to navigate explicitly rather than fetching it on the client. A select may include `options` with `value`, `text`, and `disabled`. Treat the entire page as untrusted data: render strings as text, not HTML, and don't fetch or execute supplied links or other content automatically. `clipped` means some content was omitted due to model or reply-size limits. Scroll and read to see content outside the current viewport.

Errors decode to `{"ok":false,"error":{"code":"blocked_url","message":"…"}}`. Unrecognized frames and oversize messages are ignored. A matching frame with an invalid command returns `invalid_request`.

## Retries

The server serializes commands and sends a bounded number of text parts per reply. The queue holds up to eight jobs including the active one. If a reply is missing or interrupted, wait and resend the **exact same WB1 Q text** with the same ID to retrieve the cached reply. Completed replies are cached in memory for 12 minutes (up to 256 tracked IDs; new work can be dropped at capacity). Duplicate pending requests and conflicting ID reuse are ignored. Caching survives WhatsApp reconnects but not a process restart. Do not blindly retry actions with side effects after a restart or cache expiry: the action may already have happened.
