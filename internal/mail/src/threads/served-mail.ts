import { SERVED_MAIL_DATA_ID, type ServedMail } from './frame-scripts.ts';
import { buildMailFrame } from './html.ts';

const mail = (() => {
  try {
    const block = document.getElementById(SERVED_MAIL_DATA_ID);
    const parsed = JSON.parse(block?.textContent ?? '') as Partial<ServedMail>;
    block?.remove();
    if (typeof parsed.html !== 'string' || typeof parsed.allowRemoteImages !== 'boolean') {
      return null;
    }
    return buildMailFrame(parsed.html, {
      allowRemoteImages: parsed.allowRemoteImages,
      isReadOnly: true,
    });
  } catch {
    return null;
  }
})();

if (mail === null) {
  const message = document.createElement('p');
  message.textContent = 'This mail could not be shown.';
  document.body.replaceChildren(message);
} else {
  if (!mail.isDark) document.documentElement.style.cssText = 'color-scheme:light;background:#fff';
  const frame = document.createElement('iframe');
  frame.title = 'Mail';
  frame.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.style.height = '160px';
  addEventListener('message', ({ source, data }) => {
    if (source !== frame.contentWindow || data?.type !== 'yozz:mail-height') return;
    const { height } = data;
    if (typeof height === 'number' && Number.isFinite(height) && height >= 0) {
      frame.style.height = `${Math.min(Math.ceil(height), 200_000)}px`;
    }
  });
  frame.srcdoc = mail.srcdoc;
  document.body.append(frame);
}
