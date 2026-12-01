// 每用户串行队列：同一用户的回复按顺序生成、按顺序发；用户之间互不阻塞。
//
// 两个计数器：
//   gen      —— reset（清空历史 / 换角色）时 +1，旧任务整体作废
//   activity —— 用户发来新消息时 +1 并打断进行中的任务，旧回复不再发送
export class UserQueue {
  constructor() {
    this.users = new Map();
  }

  #entry(userId) {
    const key = String(userId);
    if (!this.users.has(key)) {
      this.users.set(key, { gen: 0, activity: 0, tail: Promise.resolve(), controllers: new Set() });
    }
    return this.users.get(key);
  }

  #abortAll(entry) {
    for (const controller of entry.controllers) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
  }

  reset(userId) {
    const entry = this.#entry(userId);
    entry.gen += 1;
    this.#abortAll(entry);
    entry.tail = Promise.resolve();
  }

  // 新消息到达：进行中的回复立刻作废（连发三句只回最后一条）
  touch(userId) {
    const entry = this.#entry(userId);
    entry.activity += 1;
    this.#abortAll(entry);
    return entry;
  }

  // 主动任务（主动搭话 / 戳一戳）用：只要用户有过新消息就放弃
  hasNewActivity(userId, activity) {
    return this.#entry(userId).activity !== activity;
  }

  get pending() {
    return [...this.users.values()].reduce((n, e) => n + e.controllers.size, 0);
  }

  run(userId, fn) {
    const entry = this.#entry(userId);
    const gen = entry.gen;
    const activity = entry.activity;
    const controller = new AbortController();
    entry.controllers.add(controller);
    const ctx = {
      signal: controller.signal,
      activity,
      isCurrent: () =>
        !controller.signal.aborted && entry.gen === gen && entry.activity === activity
    };
    const task = entry.tail.then(() => (ctx.isCurrent() ? fn(ctx) : null));
    entry.tail = task.catch(() => {});
    return task.finally(() => {
      entry.controllers.delete(controller);
    });
  }
}
