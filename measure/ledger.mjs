export class RunLedger {
  #events = [];
  #attempts = [];
  #queue = new Map();
  #admit = new Map();

  constructor(run, now = () => performance.now()) {
    this.run = run;
    this.now = now;
    this.start = now();
    this.end = null;
  }

  event(kind, key = '', detail = '', at = this.now()) {
    this.#events.push({
      index: this.#events.length,
      time: at - this.start,
      kind,
      key,
      detail
    });
  }

  queue(slot) {
    const at = this.now();
    this.#queue.set(slot.key, at);
    this.event('queued', slot.key, slot.asset.name, at);
  }

  admit(slot) {
    const at = this.now();
    this.#admit.set(slot.key, at);
    this.event('admitted', slot.key, slot.w + ' CSS px', at);
  }

  attempt(slot, sample) {
    this.#attempts.push({ ...sample, slot: slot.key });
    const tag = sample.responsive ? 'srcset' : '单档补取';
    const size = sample.width ? sample.width + 'w' : '未识别';
    this.event(sample.outcome, slot.key, tag + ' / ' + size, sample.ended);
  }

  // 共享候选的物理取解只记录一条尝试，但挂到所有参与版位上，
  // 时间轴与成本按 participants 归因，物理次数不重复。
  attemptShared(sample, slots, groupKey) {
    const participants = Array.isArray(slots) ? slots.slice() : [slots];
    this.#attempts.push({
      ...sample,
      slot: participants[0],
      participants,
      shared: true,
      sharedKey: groupKey
    });
    const tag = sample.responsive ? 'srcset 共同首选' : '共享单档';
    const size = sample.width ? sample.width + 'w' : '未识别';
    this.event(
      sample.outcome,
      participants.join('+'),
      tag + ' / ' + size + ' / 一次取图解码 ×' + participants.length,
      sample.ended
    );
  }

  finish() {
    if (this.end === null) {
      this.end = this.now();
      this.event('settled', '', '', this.end);
    }
  }

  snapshot() {
    const queues = Array.from(this.#queue, ([key, queued]) => {
      const admitted = this.#admit.get(key);
      return {
        key,
        queued: queued - this.start,
        admitted: admitted === undefined ? null : admitted - this.start,
        wait: admitted === undefined ? null : admitted - queued
      };
    });
    return {
      run: this.run,
      start: this.start,
      end: this.end,
      events: this.#events.map(item => ({ ...item })),
      queues,
      attempts: this.#attempts.map(item => ({ ...item }))
    };
  }
}

export function orderedEvents(ledger) {
  return [...ledger.events].sort((a, b) => a.time - b.time || a.index - b.index);
}

// 某版位视角下的全部尝试：本版位专属记录，以及它参与的共享物理取解记录。
export function attemptsForSlot(ledger, key) {
  return ledger.attempts.filter(sample =>
    sample.slot === key
    || (Array.isArray(sample.participants) && sample.participants.includes(key))
  );
}

export function frameBoundary(signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(null);
    let id;
    function stop() {
      cancelAnimationFrame(id);
      resolve(null);
    }
    function finish() {
      signal.removeEventListener('abort', stop);
      resolve(performance.now());
    }
    signal.addEventListener('abort', stop, { once: true });
    id = requestAnimationFrame(() => {
      id = requestAnimationFrame(finish);
    });
  });
}
