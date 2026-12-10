import { HttpError } from './http-error.js';

type Job = {
  controller: AbortController;
  steering: string[];
  run: (signal: AbortSignal, steer: () => string[]) => Promise<void>;
  dropped?: () => void;
};

function drop(job: Job) {
  const callback = job.dropped;
  job.dropped = undefined;
  callback?.();
}

export class SessionLane {
  private active = new Map<string, Job>();
  private queues = new Map<string, Job[]>();
  private running = new Set<Promise<void>>();
  private closed = false;
  private closing?: Promise<void>;

  busy(session: string) { return this.active.has(session); }

  enqueue(session: string, run: Job['run'], dropped?: Job['dropped']) {
    if (this.closed) throw new HttpError(503, '会话队列正在关闭');
    const queue = this.queues.get(session) ?? [];
    if (queue.length >= 8) throw new HttpError(429, '会话队列已满');
    queue.push({ controller: new AbortController(), run, steering: [], dropped });
    this.queues.set(session, queue);
    this.next(session);
  }

  private next(session: string) {
    if (this.closed || this.active.has(session)) return;
    const job = this.queues.get(session)?.shift();
    if (!job) {
      this.queues.delete(session);
      return;
    }
    this.active.set(session, job);
    const running = Promise.resolve().then(() => job.run(job.controller.signal, () => job.steering.splice(0))).catch(error => {
      console.error('会话执行异常', session, error);
      drop(job);
    }).finally(() => {
      this.running.delete(running);
      this.active.delete(session);
      this.next(session);
    });
    this.running.add(running);
  }

  cancel(session: string) {
    this.active.get(session)?.controller.abort();
  }

  steer(session: string, text: string) {
    const job = this.active.get(session);
    if (!job) throw new HttpError(409, '当前会话没有运行中的任务');
    if (job.steering.length >= 8) throw new HttpError(429, '补充指令队列已满');
    job.steering.push(text);
  }

  close() {
    return this.closing ??= this.drain();
  }

  private async drain() {
    this.closed = true;
    for (const queue of this.queues.values()) for (const job of queue) drop(job);
    this.queues.clear();
    for (const job of this.active.values()) job.controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.running),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); }),
      ]);
      for (const job of this.active.values()) drop(job);
    } finally { clearTimeout(timer); }
  }
}
