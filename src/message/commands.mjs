// 私聊指令：! 开头的文本在这里被截住，直接回一句，不进模型、不写历史。
export function parseCommand(text) {
  const match = /^[!！]\s*([a-zA-Z]+|\d+)\s*([\s\S]*)$/.exec(String(text ?? '').trim());
  if (!match) return null;
  return { name: match[1].toLowerCase(), args: match[2].trim() };
}

const HELP = [
  '可用指令：',
  '!role  看看有哪些角色，带编号',
  '!1 !2 …  按编号直接切换（最快）',
  '!role <名字/快捷词>  按名字切换',
  '!<快捷词>  直接切换，比如 !lm !sy',
  '!reset  清空你和她的对话记忆',
  '!status  看看现在是谁在值班',
  '!help  这张表',
  '',
  '主人专用：',
  '!takeover on/off  接管/放开（off 时她只看不回）'
].join('\n');

function roleList(store, session) {
  const list = store.data.characters.filter((c) => c.enabled !== false);
  const current = store.character(session.characterId) ?? store.activeCharacter();
  return list
    .map((c, index) => {
      const mark = c.id === current?.id ? '（当前）' : '';
      const key = c.shortcut ? ` · !${c.shortcut}` : '';
      return `${index + 1}. ${c.name}${mark}${key}`;
    })
    .join('\n');
}

async function switchTo(target, ctx) {
  const { store, session } = ctx;
  if (!target) return ctx.reply('没找到这个角色。发 !role 看看列表。');
  if (target.enabled === false) return ctx.reply(`「${target.name}」现在是关闭状态。`);
  session.characterId = target.id;
  store.save();
  return ctx.reply(`好，现在是${target.name}。`);
}

export async function runCommand(cmd, ctx) {
  const { store, session, userId, isOwner } = ctx;
  const reply = (text) => ctx.reply(text);

  // !1 !2 …… 按编号切换
  if (/^\d+$/.test(cmd.name)) {
    const list = store.data.characters.filter((c) => c.enabled !== false);
    const index = Number(cmd.name) - 1;
    if (index < 0 || index >= list.length) return reply(`没有第 ${cmd.name} 个。发 !role 看看列表。`);
    return switchTo(list[index], ctx);
  }

  switch (cmd.name) {
    case 'help':
      return reply(HELP);

    case 'roles':
    case 'role': {
      if (!cmd.args) {
        const list = roleList(store, session);
        return reply(list ? `${list}\n\n发 !1 或 !role 名字 切换` : '还没有角色。去后台建一个吧。');
      }
      return switchTo(store.findCharacter(cmd.args), ctx);
    }

    case 'reset': {
      session.history = [];
      session.awaitingReply = false;
      store.save();
      ctx.queueReset(userId);
      const ch = store.character(session.characterId) ?? store.activeCharacter();
      return reply(ch?.greeting?.trim() || '好，忘掉了。');
    }

    case 'status': {
      const ch = store.character(session.characterId) ?? store.activeCharacter();
      const bot = ctx.getBot();
      const conn = bot?.status.connected ? `已连接（${bot.status.selfId || '?'}）` : '未连接';
      const mode = store.data.takeover ? '接管中（会回消息）' : '观察模式（只看不回）';
      return reply(`角色：${ch?.name ?? '无'}\nSnowLuma：${conn}\n模式：${mode}\n历史：${session.history.length} 条`);
    }

    case 'takeover': {
      if (!isOwner) return reply('这个只有主人能用。');
      const arg = cmd.args.toLowerCase();
      if (!['on', 'off', '1', '0'].includes(arg)) return reply('用法：!takeover on / !takeover off');
      store.data.takeover = ['on', '1'].includes(arg);
      store.save();
      return reply(store.data.takeover ? '接管开了，我会回消息。' : '放开了，我只看着。');
    }

    default: {
      // 快捷词：角色卡里设的 !lm / !sy 之类，落到这里再查一次
      const target = store.findCharacter(cmd.name);
      if (target) return switchTo(target, ctx);
      return reply(`没有这个指令：!${cmd.name}\n发 !help 看看。`);
    }
  }
}
