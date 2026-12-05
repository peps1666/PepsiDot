type Job = {
  controller: AbortController;
  steering: string[];
  run: (signal: AbortSignal, steer: () => string[]) => Promise<void>;
  dropped?: () => void;
};

export class SessionLane {
  private active = new Map<string, Job>();
  private queues = new Map<string, Job[]>();

  busy(session: string) { return this.active.has(session); }

  enqueue(session: string, run: Job['run'], dropped?: Job['dropped']) {
    const queue = this.queues.get(session) ?? [];
    if (queue.length >= 8) throw new Error('会话队列已满');
    queue.push({ controller: new AbortController(), run, steering: [], dropped });
    this.queues.set(session, queue);
    this.next(session);
  }

  private next(session: string) {
    if (this.active.has(session)) return;
    const job = this.queues.get(session)?.shift();
    if (!job) {
      this.queues.delete(session);
      return;
    }
    this.active.set(session, job);
    void job.run(job.controller.signal, () => job.steering.splice(0)).catch(() => {
      console.error('会话执行异常');
    }).finally(() => {
      this.active.delete(session);
      this.next(session);
    });
  }

  cancel(session: string) {
    this.active.get(session)?.controller.abort();
  }

  steer(session: string, text: string) {
    const job = this.active.get(session);
    if (!job) throw new Error('当前会话没有运行中的任务');
    if (job.steering.length >= 8) throw new Error('补充指令队列已满');
    job.steering.push(text);
  }

  async close() {
    for (const queue of this.queues.values()) for (const job of queue) job.dropped?.();
    this.queues.clear();
    for (const job of this.active.values()) job.controller.abort();
    while (this.active.size) await new Promise(resolve => setTimeout(resolve, 10));
  }
}
