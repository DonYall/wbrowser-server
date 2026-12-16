// Playwright serializes this function into the page. The reply contains no executable HTML.
export function pageModel() {
  const blocks = [];
  const elements = [];
  const skipped = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'SVG', 'VIDEO', 'AUDIO', 'CANVAS']);
  const textInputs = /^(text|search|email|tel|url|number)$/;
  const clickableInputs = /^(button|submit|reset|checkbox|radio)$/;
  const tidy = (text, max) => (text ?? '').slice(0, max * 2).replace(/\s+/gu, ' ').trim().slice(0, max);
  const visible = r => r.bottom > -8 && r.top < innerHeight + 8 && r.width > 0 && r.height > 0;
  const range = document.createRange();
  const stack = document.body ? [[document.body, document.body]] : [];
  let clipped = false;
  let seen = 0;
  let size = 0;
  let group;
  let paragraph;

  function add(block) {
    blocks.push(block);
    size += block.text.length;
  }

  function control(node, kind) {
    if (!visible(node.getBoundingClientRect())) return;
    paragraph = null;
    const disabled = node.matches(':disabled,[aria-disabled="true"]') || (kind === 'input' && node.readOnly);
    const caption = node.getAttribute('aria-label') || node.labels?.[0]?.textContent || node.innerText ||
      node.getAttribute('placeholder') || node.getAttribute('title') || node.querySelector('img[alt]')?.alt ||
      (node.tagName === 'INPUT' && /^(button|submit|reset)$/.test(node.type) ? node.value : '');
    const block = { kind, text: tidy(caption, 160) || kind };
    if (disabled) block.disabled = true;
    else block.id = elements.push(node);
    if (kind === 'select' && !disabled) {
      const options = Array.prototype.slice.call(node.options, 0, 20);
      block.options = options.filter(option => option.value.length <= 1024).map(option => ({
        value: option.value, text: tidy(option.label, 80), disabled: option.matches(':disabled'),
      }));
      if (node.options.length > block.options.length) clipped = true;
    }
    if (kind === 'link' && node.href.length <= 1024 && /^https?:\/\//i.test(node.href)) {
      try {
        const url = new URL(node.href);
        if (!url.username && !url.password) block.href = url.href;
      } catch { /* No portable link URL. */ }
    }
    add(block);
  }

  while (stack.length) {
    if (++seen > 20_000 || blocks.length >= 130 || size >= 18_000) { clipped = true; break; }
    const [node, container] = stack.pop();
    if (node !== document.body && node.nextSibling) stack.push([node.nextSibling, container]);
    if (node.nodeType === 3) {
      const text = tidy(node.data, 700);
      if (!text) continue;
      range.selectNodeContents(node);
      if (!visible(range.getBoundingClientRect())) continue;
      if (node.data.length > 700) clipped = true;
      if (paragraph && group === container && paragraph.text.length + text.length < 700) {
        paragraph.text += ` ${text}`;
        size += text.length + 1;
      } else {
        group = container;
        paragraph = { kind: /^H[1-6]$/.test(container.tagName) ? 'heading' : 'text', text };
        add(paragraph);
      }
      continue;
    }
    if (node.nodeType !== 1 || skipped.has(node.tagName)) continue;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') continue;
    const tag = node.tagName;
    if (tag === 'A' && node.hasAttribute('href')) control(node, 'link');
    else if (tag === 'SELECT') { if (!node.multiple) control(node, 'select'); }
    else if (tag === 'TEXTAREA') control(node, 'input');
    else if (tag === 'INPUT') {
      if (textInputs.test(node.type)) control(node, 'input');
      else if (clickableInputs.test(node.type)) control(node, 'button');
    } else if (tag === 'BUTTON' || tag === 'SUMMARY' || /^(button|link|tab)$/.test(node.getAttribute('role'))) {
      control(node, 'button');
    } else {
      if (tag === 'BR') paragraph = null;
      if (tag === 'IMG' && node.alt && visible(node.getBoundingClientRect())) {
        paragraph = null;
        add({ kind: 'text', text: tidy(node.alt, 160) });
      }
      const next = /^(inline|inline-block|contents)$/.test(style.display) ? container : node;
      if (node.firstChild) stack.push([node.firstChild, next]);
    }
  }

  return { elements, model: {
    title: tidy(document.title, 180), blocks, clipped,
    scroll: { top: scrollY <= 2, end: scrollY + innerHeight >= (document.scrollingElement?.scrollHeight ?? 0) - 2 },
  } };
}