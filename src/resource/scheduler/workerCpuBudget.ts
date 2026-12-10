/** Fair CPU budget lanes inside Resource Worker: 0 detail decode/gzip, 1 root prep, 2 fine index decode. */
export type WorkerCpuLane = 0 | 1 | 2;

interface QueuedWork {
  readonly work: () => unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

type NodeRefPort = MessagePort & { ref?: () => void; unref?: () => void };

const DEFAULT_WORKER_CPU_BUDGET_MS = 3.5;
const DEFAULT_WORKER_LANE_ORDER: readonly WorkerCpuLane[] = [0, 1, 2, 2, 0, 2];

/**
 * Resource-local synchronous work shares one macrotask budget. Jobs arriving after the budget is spent
 * yield across a real MessageChannel turn and drain by fair round-robin lane order so fine indices are
 * never starved by continuous detail page waves.
 */
export function createFairWorkerBudget(
  budgetMs = DEFAULT_WORKER_CPU_BUDGET_MS,
  laneOrder: readonly WorkerCpuLane[] = DEFAULT_WORKER_LANE_ORDER,
  now: () => number = () => performance.now()
): <T>(work: () => T, lane?: WorkerCpuLane) => T | Promise<T> {
  const queues: [QueuedWork[], QueuedWork[], QueuedWork[]] = [[], [], []];
  const heads: [number, number, number] = [0, 0, 0];
  let channel: MessageChannel | undefined;
  let turn = 0;
  let waiting = 0;
  let posted = false;
  let spentMs = 0;

  function execute<T>(work: () => T): T {
    const startMs = now();
    try {
      return work();
    } finally {
      spentMs += now() - startMs;
    }
  }

  function ensureChannel(): MessageChannel {
    if (channel !== undefined) {
      return channel;
    }
    const created = new MessageChannel();
    const port1 = created.port1 as NodeRefPort;
    const port2 = created.port2 as NodeRefPort;
    port1.onmessage = () => {
      posted = false;
      spentMs = 0;
      while (waiting > 0 && spentMs < budgetMs) {
        const lane = laneOrder[turn]!;
        turn = (turn + 1) % laneOrder.length;
        const list = queues[lane];
        if (heads[lane] === list.length) {
          continue;
        }
        const item = list[heads[lane]++]!;
        waiting--;
        if (heads[lane] === list.length) {
          list.length = 0;
          heads[lane] = 0;
        }
        try {
          item.resolve(execute(item.work));
        } catch (error: unknown) {
          item.reject(error);
        }
      }
      if (waiting > 0) {
        post();
      } else {
        port1.unref?.();
        port2.unref?.();
      }
    };
    channel = created;
    return created;
  }

  function post(): void {
    if (posted) {
      return;
    }
    posted = true;
    const active = ensureChannel();
    (active.port1 as NodeRefPort).ref?.();
    (active.port2 as NodeRefPort).ref?.();
    active.port2.postMessage(0);
  }

  return function runBudgeted<T>(work: () => T, lane: WorkerCpuLane = 0): T | Promise<T> {
    if (waiting === 0 && spentMs < budgetMs) {
      return execute(work);
    }
    return new Promise<T>((resolve, reject) => {
      queues[lane].push({
        work,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      waiting++;
      post();
    });
  };
}

/** Shared Resource Worker synchronous CPU pacer. */
export const runWorkerCpu = createFairWorkerBudget();
