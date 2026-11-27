export class Cancelled extends Error {
  constructor() { super('추출을 취소했습니다.'); this.name = 'Cancelled'; }
}
export class OperationTimeout extends Error {
  constructor(label: string, milliseconds: number) {
    super(`${label}: ${Math.round(milliseconds / 1000)}초 동안 응답이 없어 이 작업을 건너뜁니다.`);
    this.name = 'OperationTimeout';
  }
}
export class TransportError extends Error {}

// Figma's native promises cannot be aborted. Stop waiting immediately, clean up
// our timers, and attach rejection handlers so late settlements cannot affect a job.
export class JobControl {
  cancelled = false;
  private pending = new Set<(reason: Error) => void>();
  check(): void { if (this.cancelled) throw new Cancelled(); }
  cancel(): void {
    this.cancelled = true;
    for (const reject of [...this.pending]) reject(new Cancelled());
  }
  async wait<T>(label: string, operation: () => Promise<T>, milliseconds: number): Promise<T> {
    this.check();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.pending.delete(abort);
        if (error) reject(error); else resolve(value as T);
      };
      const abort = (error: Error) => finish(error);
      const timer = setTimeout(() => finish(new OperationTimeout(label, milliseconds)), milliseconds);
      this.pending.add(abort);
      Promise.resolve().then(() => { this.check(); return operation(); }).then(
        value => finish(undefined, value), error => finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }
}
