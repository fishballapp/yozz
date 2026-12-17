/** RFC 3501 §5.1.3 modified UTF-7: UTF-16BE base64 with `,` for `/`, no padding, between `&` and `-`. */
export const encodeModifiedUtf7 = (str: string): string => {
  if (!/[^\x20-\x25\x27-\x7e]/.test(str)) return str;
  let out = '';
  const units: number[] = [];
  const flush = () => {
    if (units.length === 0) return;
    const bytes = new Uint8Array(units.length * 2);
    for (let i = 0; i < units.length; i++) {
      const cu = units[i] ?? 0;
      bytes[i * 2] = (cu >> 8) & 0xff;
      bytes[i * 2 + 1] = cu & 0xff;
    }
    out += `&${bytes.toBase64({ omitPadding: true }).replaceAll('/', ',')}-`;
    units.length = 0;
  };
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x26 || (code >= 0x20 && code <= 0x7e)) {
      flush();
      out += code === 0x26 ? '&-' : (str[i] ?? '');
    } else {
      units.push(code);
    }
  }
  flush();
  return out;
};

export const decodeModifiedUtf7 = (str: string): string =>
  !str.includes('&')
    ? str
    : str.replace(/&([^-]*)-/g, (raw, body: string) => {
        if (body === '') return '&';
        try {
          const bytes = Uint8Array.fromBase64(body.replaceAll(',', '/'));
          let decoded = '';
          for (let j = 0; j + 1 < bytes.length; j += 2) {
            decoded += String.fromCharCode(((bytes[j] ?? 0) << 8) | (bytes[j + 1] ?? 0));
          }
          return decoded;
        } catch {
          return raw;
        }
      });
