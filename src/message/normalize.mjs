// 把 OneBot 消息段翻成"人话"，同时把图片单独挑出来留给视觉模块。
//
// 原则：不猜内容，只标注事实。
//   图片 → "[图片]"（有文字摘要就带上），不给模型编造画面。
//   未知表情 → 保留 ID，不瞎解释。
const FACE_NAMES = new Map(
  Object.entries({
    0: '惊讶', 1: '撇嘴', 2: '色', 3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 7: '闭嘴', 8: '睡',
    9: '大哭', 10: '尴尬', 11: '发怒', 12: '调皮', 13: '呲牙', 14: '微笑', 15: '难过', 16: '酷',
    21: '可爱', 24: '饥饿', 25: '困', 28: '憨笑', 29: '悠闲', 30: '奋斗', 31: '咒骂', 32: '疑问',
    33: '嘘', 34: '晕', 36: '衰', 37: '骷髅', 38: '敲打', 39: '再见', 49: '拥抱', 66: '爱心',
    67: '心碎', 74: '太阳', 75: '月亮', 76: '赞', 78: '握手', 85: '飞吻', 96: '冷汗', 97: '擦汗',
    98: '抠鼻', 99: '鼓掌', 104: '哈欠', 105: '鄙视', 106: '委屈', 107: '快哭了', 109: '左亲亲',
    110: '吓', 111: '可怜', 146: '爆筋', 176: '调皮'
  })
);

const clean = (value) =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/[\r\n[\]]/g, ' ').slice(0, 160).trim()
    : '';

// QQ 经常把 summary 填成「图片」「动画表情」这种废话，甚至填成文件名。
// 这种摘要不能当成"已经知道图里是什么"，否则视觉就被跳过了。
const GENERIC_SUMMARY = /^(图片|照片|图像|动画表情|表情|表情包|贴图|文件|视频|截图|图片消息|图片文件|image|picture|photo|sticker)$/i;

export function isUsefulSummary(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (GENERIC_SUMMARY.test(text)) return false;
  if (/\.(jpg|jpeg|png|gif|webp|bmp|heic)$/i.test(text)) return false; // 文件名
  if (/^[0-9a-f]{8,}$/i.test(text)) return false; // 纯 hash
  if (/^[{[]/.test(text)) return false; // JSON / 结构体
  return true;
}

function decodeCQ(text) {
  return text
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

function cardText(value) {
  try {
    if (typeof value === 'string' && value.length > 32000) return '[分享卡片：内容过长，未解析]';
    const card = typeof value === 'string' ? JSON.parse(value) : value;
    const parts = [clean(card?.prompt)];
    for (const item of Object.values(card?.meta ?? {}).slice(0, 4)) {
      if (item && typeof item === 'object') parts.push(clean(item.title), clean(item.desc));
    }
    const summary = [...new Set(parts.filter(Boolean))].join('；').slice(0, 400);
    return `[分享卡片${summary ? `：${summary}` : ''}]`;
  } catch {
    return '[分享卡片：内容无法解析]';
  }
}

// 返回值：{ text, images: [{file,url,summary}] }
function segmentText(segment, ctx) {
  if (!segment || typeof segment !== 'object') return '';
  const d = segment.data && typeof segment.data === 'object' ? segment.data : {};
  const name = clean(d.summary || d.name);

  switch (segment.type) {
    case 'text':
      return typeof d.text === 'string' ? d.text : '';
    case 'face':
      return `[表情：${FACE_NAMES.get(String(d.id)) || name || `未知 ID ${clean(d.id)}`}]`;
    case 'mface':
      return `[表情包${isUsefulSummary(name) ? `：${name}` : ''}]`;
    case 'image': {
      const isSticker = d.file === 'marketface' || Number(d.sub_type) > 0;
      const summary = isUsefulSummary(name) ? name : '';
      ctx.images.push({ file: String(d.file ?? ''), url: String(d.url ?? ''), summary, sticker: isSticker });
      return `[${isSticker ? '表情图片' : '图片'}${summary ? `，文字摘要：${summary}` : ''}]`;
    }
    case 'record':
      return '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return `[文件${name ? `：${name}` : ''}]`;
    case 'reply':
      return '';
    case 'at':
      return `[@${String(d.qq) === String(ctx.selfId) ? '你' : d.qq === 'all' ? '全体' : clean(d.qq)}]`;
    case 'shake':
      return '[窗口抖动]';
    case 'poke':
      return '[戳一戳]';
    case 'dice':
      return `[骰子${/^[1-6]$/.test(String(d.result)) ? `：${d.result}点` : ''}]`;
    case 'rps':
      return `[猜拳${['1', '2', '3'].includes(String(d.result)) ? `：${['石头', '剪刀', '布'][Number(d.result) - 1]}` : ''}]`;
    case 'share':
    case 'music':
    case 'location':
    case 'contact':
      return `[${({ share: '链接', music: '音乐', location: '位置', contact: '名片' })[segment.type]}分享${clean(d.title || d.name || d.content) ? `：${clean(d.title || d.name || d.content)}` : ''}]`;
    case 'json':
      return cardText(d.data);
    case 'xml':
      return '[卡片消息]';
    case 'forward':
    case 'node':
      return '[聊天记录]';
    default:
      return '';
  }
}

export function normalizeMessage(event) {
  const ctx = { selfId: event?.self_id, images: [] };
  const raw = Array.isArray(event?.message) ? event.message : event?.message ?? event?.raw_message;

  let text = '';
  if (Array.isArray(raw)) {
    text = raw.map((s) => segmentText(s, ctx)).join('');
  } else if (typeof raw === 'string') {
    // 先按 CQ 码切，再对普通文本解转义：用户手打的 [CQ:...] 保持原样。
    let offset = 0;
    for (const match of raw.matchAll(/\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/g)) {
      text += decodeCQ(raw.slice(offset, match.index));
      const data = Object.create(null);
      for (const field of match[2].split(',').slice(1)) {
        const pos = field.indexOf('=');
        if (pos > 0) data[field.slice(0, pos)] = decodeCQ(field.slice(pos + 1));
      }
      text += segmentText({ type: match[1], data }, ctx);
      offset = match.index + match[0].length;
    }
    text += decodeCQ(raw.slice(offset));
  }

  return { text: text.trim(), images: ctx.images };
}

// 私聊戳一戳（notice 事件）也当成一条输入
export function privatePokeText(event) {
  if (event?.post_type !== 'notice' || event?.notice_type !== 'notify' || event?.sub_type !== 'poke') return '';
  if (event?.group_id) return '';
  if (String(event?.target_id) !== String(event?.self_id)) return '';
  if (String(event?.user_id) === String(event?.self_id)) return '';
  return '[戳一戳：对方戳了戳你]';
}
