// 每用户串行队列：同一用户的回复按顺序生成、按顺序发；用户之间互不阻塞。
//
// 两个计数器解决"用户连发消息时旧回复不该再出现"：
//   gen  —— reset（清空历史 / 换角色）时 +1，旧任务整体作废
//   active —— 新消息进来时 +1，后台任务（比如主动搭话）发现活动就放弃
export class UserQueue {
  constructor() {
    this.users = new Map();
  }

  #entry(userId) {
    const key = String(userId);
    if (!this.users.has(key)) {
      this.users.set(key, { gen: 0, tail: Promise.resolve(), controllers: new Set() });
    }
    return this.users.get(key);
  }

  reset(userId) {
    const entry = this.#entry(userId);
    entry.gen += 1;
    for (const controller of entry.controllers) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    entry.tail = Promise.resolve();
  }

  get pending() {
    return [...this.users.values()].reduce((n, e) => n + e.controllers.size, 0);
  }

  run(userId, fn) {
    const entry = this.#entry(userId);
    const gen = entry.gen;
    const controller = new AbortController();
    entry.controllers.add(controller);
    const ctx = {
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted && entry.gen === gen
    };
    const task = entry.tail.then(() => (ctx.isCurrent() ? fn(ctx) : null));
    entry.tail = task.catch(() => {});
    return task.finally(() => {
      entry.controllers.delete(controller);
    });
  }
}
