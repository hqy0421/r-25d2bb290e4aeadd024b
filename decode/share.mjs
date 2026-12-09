// 单个打印轮次内的共同候选装载注册表。
// 键为候选的规范路径（/plates/<scene>-<width>.png，已含场景与档位）。
// 同一个键的装载工厂在本轮只执行一次：并发调用复用同一个在途 Promise，
// 串行调用（例如并行位为 1 时后一个版位才开始）复用已落定的结果。
// 结果中携带同一个已解码 Image，各版位随后按各自画布比例独立裁切。
export class CandidateHub {
  #loads = new Map();

  load(key, factory) {
    const existing = this.#loads.get(key);
    if (existing) return existing;
    const pending = factory();
    this.#loads.set(key, pending);
    return pending;
  }

  has(key) {
    return this.#loads.has(key);
  }

  get size() {
    return this.#loads.size;
  }
}
