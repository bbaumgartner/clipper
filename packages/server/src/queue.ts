/** Bounded ffmpeg job queue. Two slots let a preview encode start while
 * thumbs or a filmstrip run, without flooding the disk with one process per source. */
export class JobQueue {
  private active = 0;
  private readonly limit: number;
  private readonly ready: Array<() => void> = [];

  constructor(concurrency = 2) {
    this.limit = Math.max(1, concurrency);
  }

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.takeSlot().then(fn);
    void run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.freeSlot();
    });
    return run;
  }

  private takeSlot(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.ready.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private freeSlot(): void {
    this.active -= 1;
    const next = this.ready.shift();
    if (next) next();
  }
}
