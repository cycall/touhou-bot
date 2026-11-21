// 长回复切条：优先在句号/问号/感叹号处切，单句过长才硬切。
export function splitReply(text, max = 300) {
  const clean = String(text ?? '').replace(/\r/g, '').trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const out = [];
  let buffer = '';
  for (const piece of clean.split(/(?<=[。！？!?\n])/)) {
    if (buffer && buffer.length + piece.length > max) {
      out.push(buffer.trim());
      buffer = '';
    }
    let rest = piece;
    while (rest.length > max) {
      out.push(rest.slice(0, max).trim());
      rest = rest.slice(max);
    }
    buffer += rest;
  }
  if (buffer.trim()) out.push(buffer.trim());
  return out.filter(Boolean);
}
