// 存储：一个 JSON 文件，内存里改，防抖落盘。角色、会话、接管态都在这里。
import { readJSON, writeJSON } from './config.mjs';

const EMPTY = {
  version: 1,
  characters: [],
  activeCharacterId: '',
  takeover: false,
  sessions: {},
  people: {},
  qzone: { dayKey: '', count: 0, lastAt: 0, lastTid: '', lastContent: '' }
};

function normalizeDb(raw) {
  const db = { ...EMPTY, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!Array.isArray(db.characters)) db.characters = [];
  if (!db.sessions || typeof db.sessions !== 'object') db.sessions = {};
  if (!db.people || typeof db.people !== 'object' || Array.isArray(db.people)) db.people = {};
  if (!db.qzone || typeof db.qzone !== 'object') db.qzone = { ...EMPTY.qzone };
  if (typeof db.takeover !== 'boolean') db.takeover = false;
  return db;
}

export function newSession(userId) {
  return {
    userId: String(userId),
    nickname: '',
    characterId: '',
    history: [],
    lastUserAt: 0,
    lastBotAt: 0,
    lastProactiveAt: 0,
    lastPokeAt: 0,
    awaitingReply: false,
    dayKey: '',
    dayCount: 0,
    pokeCount: 0
  };
}

export class Store {
  constructor(file) {
    this.file = file;
    this.data = normalizeDb(readJSON(file, null));
    this.timer = null;
    this.closed = false;
  }

  save() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saveNow();
    }, 150);
  }

  saveNow() {
    try {
      writeJSON(this.file, this.data);
    } catch (error) {
      console.error('[store] 写入失败：', error.message);
    }
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.saveNow();
  }

  // ---- 角色 ----
  character(id) {
    return this.data.characters.find((c) => c.id === id) ?? null;
  }

  activeCharacter() {
    return this.character(this.data.activeCharacterId) ?? this.data.characters[0] ?? null;
  }

  // 支持用 id / 名字 / 别名 / 快捷词 查找，方便 !role 紫 或 !lm
  findCharacter(text) {
    if (!text) return null;
    const key = String(text).trim().toLowerCase();
    return (
      this.data.characters.find((c) => String(c.id).toLowerCase() === key) ??
      this.data.characters.find((c) => String(c.name).toLowerCase() === key) ??
      this.data.characters.find((c) => (c.aliases ?? []).some((a) => String(a).toLowerCase() === key)) ??
      this.data.characters.find((c) => c.shortcut && String(c.shortcut).toLowerCase() === key) ??
      null
    );
  }

  upsertCharacter(draft) {
    const ch = normalizeCharacter(draft);
    const index = this.data.characters.findIndex((c) => c.id === ch.id);
    if (index >= 0) this.data.characters[index] = { ...this.data.characters[index], ...ch };
    else this.data.characters.push(ch);
    if (!this.data.activeCharacterId) this.data.activeCharacterId = ch.id;
    this.save();
    return this.character(ch.id);
  }

  removeCharacter(id) {
    this.data.characters = this.data.characters.filter((c) => c.id !== id);
    if (this.data.activeCharacterId === id) {
      this.data.activeCharacterId = this.data.characters[0]?.id ?? '';
    }
    this.save();
  }

  setActiveCharacter(id) {
    if (!this.character(id)) return false;
    this.data.activeCharacterId = id;
    this.save();
    return true;
  }

  // ---- 会话 ----
  session(userId) {
    const key = String(userId);
    if (!this.data.sessions[key]) {
      this.data.sessions[key] = newSession(key);
      this.save();
    }
    return this.data.sessions[key];
  }

  peekSession(userId) {
    return this.data.sessions[String(userId)] ?? null;
  }

  listSessions() {
    return Object.values(this.data.sessions).sort((a, b) => (b.lastUserAt || 0) - (a.lastUserAt || 0));
  }

  // ---- 人物档案（按 QQ 号）：她把你当成谁 ----
  person(qq) {
    return this.data.people[String(qq)] ?? null;
  }

  listPeople() {
    return Object.values(this.data.people).sort((a, b) => (a.qq > b.qq ? 1 : -1));
  }

  upsertPerson(input) {
    const qq = String(input?.qq ?? '').replace(/\D/g, '');
    if (!qq) throw new Error('QQ 号不能空');
    const previous = this.data.people[qq] ?? {};
    const person = {
      qq,
      name: String(input?.name ?? previous.name ?? '').trim(),
      identity: String(input?.identity ?? previous.identity ?? '').trim(),
      attitude: String(input?.attitude ?? previous.attitude ?? '').trim(),
      note: String(input?.note ?? previous.note ?? '').trim(),
      updatedAt: Date.now()
    };
    this.data.people[qq] = person;
    this.save();
    return person;
  }

  removePerson(qq) {
    delete this.data.people[String(qq)];
    this.save();
  }
}

export function normalizeCharacter(input) {
  const src = input && typeof input === 'object' ? input : {};
  const name = String(src.name ?? '').trim() || '无名';
  const id =
    String(src.id ?? '').trim() ||
    name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '') ||
    `char-${Date.now()}`;
  const aliases = Array.isArray(src.aliases)
    ? src.aliases.map((a) => String(a).trim()).filter(Boolean)
    : String(src.aliases ?? '').split(/[,，\s]+/).map((a) => a.trim()).filter(Boolean);
  const examples = (Array.isArray(src.examples) ? src.examples : [])
    .map((e) => ({ user: String(e?.user ?? '').trim(), assistant: String(e?.assistant ?? '').trim() }))
    .filter((e) => e.user && e.assistant);
  const relations = (Array.isArray(src.relations) ? src.relations : [])
    .map((r) => ({ target: String(r?.target ?? '').trim(), attitude: String(r?.attitude ?? '').trim() }))
    .filter((r) => r.target && r.attitude);
  const taboos = Array.isArray(src.style?.taboos)
    ? src.style.taboos.map((t) => String(t).trim()).filter(Boolean)
    : String(src.style?.taboos ?? '').split(/\n+/).map((t) => t.trim()).filter(Boolean);
  const topics = Array.isArray(src.proactive?.topics)
    ? src.proactive.topics.map((t) => String(t).trim()).filter(Boolean)
    : String(src.proactive?.topics ?? '').split(/\n+/).map((t) => t.trim()).filter(Boolean);

  return {
    id,
    name,
    aliases,
    shortcut: String(src.shortcut ?? '').trim(),
    // 默认把对面当成谁（没有单人档案时用这句）
    peerDefault: String(src.peerDefault ?? ''),
    avatar: String(src.avatar ?? ''),
    enabled: src.enabled !== false,
    greeting: String(src.greeting ?? ''),
    persona: String(src.persona ?? ''),
    style: {
      maxSentences: Math.max(1, Math.min(10, Number(src.style?.maxSentences) || 2)),
      emoji: ['none', 'sparse', 'normal'].includes(src.style?.emoji) ? src.style.emoji : 'sparse',
      taboos
    },
    relations,
    examples,
    proactive: {
      enabled: src.proactive?.enabled === true,
      windowStart: String(src.proactive?.windowStart ?? '10:00'),
      windowEnd: String(src.proactive?.windowEnd ?? '22:00'),
      perDay: Math.max(0, Math.min(10, Number(src.proactive?.perDay) || 2)),
      minIdleMinutes: Math.max(1, Number(src.proactive?.minIdleMinutes) || 90),
      topics
    },
    params: {
      temperature: Number(src.params?.temperature) || 1.1,
      maxTokens: Math.max(64, Math.min(4000, Number(src.params?.maxTokens) || 600))
    },
    updatedAt: Date.now()
  };
}
