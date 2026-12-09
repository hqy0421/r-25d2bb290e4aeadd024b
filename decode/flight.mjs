import { chooseResponsiveVariant, rescueOrder } from '../plan/catalog.mjs';
import { requestImage } from './request.mjs';
import { CandidateHub } from './share.mjs';

export async function resolvePlate(slot, signal, observe, request = requestImage) {
  const variants = slot.asset.variants;
  const tried = new Set();
  const attempts = [];
  const capture = sample => {
    attempts.push(sample);
    observe(sample);
  };
  let result = await request(slot, variants, 0, signal, capture);
  if (result.image) return { ...result, attempts };
  if (result.variant) tried.add(result.variant.path);
  const rescues = rescueOrder(variants, slot.target, tried);
  for (const variant of rescues) {
    signal.throwIfAborted();
    result = await request(slot, [variant], attempts.length, signal, capture);
    if (result.image) return { ...result, attempts };
  }
  return {
    image: null,
    variant: null,
    sample: result.sample,
    attempts
  };
}

// 按各版位自己的 CSS 宽与本轮密度计算浏览器会选中的首选档，
// 再按候选规范路径分组。只有“真正选中同一个候选”的版位才同组共享。
// 不同场景或不同档位天然落在不同键上，主图不会误用小样的低档。
export function buildShareGroups(plan) {
  const groups = new Map();
  for (const slot of plan.slots) {
    const variant = chooseResponsiveVariant(slot.asset.variants, slot.w, plan.density);
    let group = groups.get(variant.path);
    if (!group) {
      group = { key: variant.path, variant, members: [] };
      groups.set(variant.path, group);
    }
    group.members.push(slot);
  }
  return [...groups.values()].filter(group => group.members.length > 1);
}

// 共同首选候选只装载、解码一次；成功时同组各格拿到同一结果，
// 由 PressBoard 按各自画布比例分别裁切。共同候选失败时，
// 每个成员仍用自己的 target 走独立后备链，发出按自身尺寸排序的补取请求。
export async function resolveSharedPlate(slot, group, hub, signal, observer, request = requestImage) {
  const members = group.members;
  // 共享请求使用规范的共享工单：一次网络交付、一条资源时序、一份回环实录。
  const sharedTicket = {
    run: slot.ticket.run,
    slot: 'shared-' + group.variant.scene + '-' + group.variant.width,
    line: slot.ticket.line
  };
  const sharedSlot = {
    w: Math.max(...members.map(member => member.w)),
    ticket: sharedTicket
  };
  const emitShared = sample => {
    if (typeof observer.shared === 'function') observer.shared(group, sample);
    else observer.attempt(slot, sample);
  };
  const shared = await hub.load(group.key, () =>
    request(sharedSlot, [group.variant], 0, signal, emitShared));

  if (shared.image) {
    return { ...shared, attempts: [shared.sample], shared: true, groupKey: group.key };
  }

  // 共同候选未成功：把它记为所有成员都试过的档，随后各格独立后备。
  const tried = new Set([group.variant.path]);
  const attempts = [shared.sample];
  const capture = sample => {
    attempts.push(sample);
    observer.attempt(slot, sample);
  };
  const rescues = rescueOrder(slot.asset.variants, slot.target, tried);
  for (const variant of rescues) {
    signal.throwIfAborted();
    const result = await request(slot, [variant], attempts.length, signal, capture);
    if (result.image) {
      return { ...result, attempts, shared: true, groupKey: group.key, sharedFirstFailed: true };
    }
  }
  return {
    image: null,
    variant: null,
    sample: attempts[attempts.length - 1] || shared.sample,
    attempts,
    shared: true,
    groupKey: group.key
  };
}

export function dispatchSlots(plan, pool, signal, observer, consume, sharing = null) {
  const groups = sharing?.groups ?? buildShareGroups(plan);
  const hub = sharing?.hub ?? new CandidateHub();
  const groupBySlot = new Map();
  for (const group of groups) {
    for (const member of group.members) groupBySlot.set(member.key, group);
  }
  const jobs = plan.slots.map(slot => {
    observer.queued(slot);
    return pool.submit(async () => {
      observer.admitted(slot);
      const group = groupBySlot.get(slot.key);
      const result = group
        ? await resolveSharedPlate(slot, group, hub, signal, observer)
        : await resolvePlate(slot, signal, sample => observer.attempt(slot, sample));
      signal.throwIfAborted();
      return consume(slot, result);
    }, signal);
  });
  return Promise.allSettled(jobs);
}
