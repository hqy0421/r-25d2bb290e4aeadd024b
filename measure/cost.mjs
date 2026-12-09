import { reconcile } from './resources.mjs';
import { attemptsForSlot } from './ledger.mjs';

function total(rows, selector) {
  return rows.reduce((sum, row) => sum + (selector(row) ?? 0), 0);
}

export function unionDuration(intervals) {
  const sorted = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a <= b)
    .sort((left, right) => left[0] - right[0]);
  let sum = 0;
  let start = null;
  let end = null;
  for (const [a, b] of sorted) {
    if (end !== null && a > end) {
      sum += end - start;
      start = null;
    }
    if (start === null) {
      start = a;
      end = b;
    } else {
      end = Math.max(end, b);
    }
  }
  return start === null ? 0 : sum + end - start;
}

function imageCost(selected) {
  if (!selected) return null;
  const sourcePixels = selected.width * selected.height;
  const rasterPixels = selected.rasterWidth * selected.rasterHeight;
  const naturalScale = selected.width / selected.naturalWidth;
  const usedWidth = selected.crop.w * naturalScale;
  const usedHeight = selected.crop.h * selected.height / selected.naturalHeight;
  const cropPixels = Math.min(sourcePixels, Math.round(usedWidth * usedHeight));
  return {
    sourcePixels,
    rasterPixels,
    cropPixels,
    clippedPixels: sourcePixels - cropPixels,
    resolutionRatio: usedWidth / selected.rasterWidth,
    rgbaEstimate: sourcePixels * 4,
    backingEstimate: rasterPixels * 4
  };
}

// 把台账里的共享物理取解记录与一次资源/回执配对，形成共享组视图。
function buildSharing(ledger, pairs) {
  return ledger.attempts
    .filter(sample => sample.shared)
    .map(record => {
      const pair = pairs.find(item => item.resource?.name === record.currentSrc)
        ?? pairs.find(item => item.receipt && item.receipt.path && safePath(record.currentSrc) === item.receipt.path)
        ?? null;
      const participants = record.participants ?? [record.slot];
      return {
        key: record.sharedKey ?? record.currentSrc,
        path: safePath(record.currentSrc),
        width: record.width ?? null,
        outcome: record.outcome,
        currentSrc: record.currentSrc,
        participants,
        ticketSlot: pair?.resource?.slot ?? pair?.receipt?.slot ?? null,
        transfer: pair?.resource?.transfer ?? null,
        encoded: pair?.resource?.encoded ?? null,
        written: pair?.receipt?.written ?? null,
        decodeWait: Number.isFinite(record.ended) && Number.isFinite(record.called)
          ? record.ended - record.called
          : null
      };
    });
}

function safePath(value) {
  if (!value) return null;
  try {
    return new URL(value, 'http://127.0.0.1').pathname;
  } catch {
    return null;
  }
}

function slotCost(slot, ledger, pairs, sharingBySlot) {
  const attempts = attemptsForSlot(ledger, slot.key);
  const directDeliveries = pairs.filter(pair => (pair.resource ?? pair.receipt).slot === slot.key);
  const sharedLinks = sharingBySlot.get(slot.key) ?? [];
  const sharedPairs = sharedLinks.map(link => link.pair).filter(Boolean);
  const deliveries = [...directDeliveries, ...sharedPairs];
  const chosen = slot.selected?.currentSrc;
  const queue = ledger.queues.find(item => item.key === slot.key);
  const success = attempts.find(sample => sample.currentSrc === chosen && sample.outcome === 'decoded');
  const selectedResource = deliveries.find(pair => pair.resource?.name === chosen)?.resource
    ?? pairs.find(pair => pair.resource?.name === chosen)?.resource;
  const afterResponse = success && selectedResource
    ? Math.max(0, success.ended - selectedResource.end)
    : null;
  const shared = sharedLinks.map(link => ({
    key: link.group.key,
    width: link.group.width,
    outcome: link.group.outcome,
    participants: link.group.participants,
    decodeWait: link.group.decodeWait,
    bytes: link.group.transfer ?? link.group.written ?? null
  }));
  return {
    key: slot.key,
    scene: slot.scene,
    required: slot.required,
    phase: slot.phase,
    chosenWidth: slot.selected?.width ?? null,
    calls: attempts.length,
    wait: queue?.wait ?? null,
    decodeWait: success ? success.ended - success.called : null,
    afterResponse,
    commitDelay: success && slot.committedAt !== null ? slot.committedAt - success.ended : null,
    wireBytes: total(deliveries, pair => pair.resource?.transfer),
    sharedBytes: total(sharedPairs, pair => pair.resource?.transfer),
    shared,
    servedBytes: total(deliveries, pair => pair.receipt?.written),
    unsuccessfulBytes: total(deliveries, pair => {
      return pair.resource?.name === chosen && chosen ? 0 : pair.receipt?.written;
    }),
    pixels: imageCost(slot.selected)
  };
}

export function summarizeRun(edition, ledger, resources, receipts, frameAt) {
  const pairs = reconcile(resources, receipts);
  const sharing = buildSharing(ledger, pairs);
  const sharingBySlot = new Map();
  for (const group of sharing) {
    const pair = pairs.find(item => item.resource?.name === group.currentSrc)
      ?? pairs.find(item => item.receipt && safePath(group.currentSrc) === item.receipt.path
        && (item.receipt.slot === group.ticketSlot));
    for (const key of group.participants) {
      if (!sharingBySlot.has(key)) sharingBySlot.set(key, []);
      sharingBySlot.get(key).push({ group, pair });
    }
  }
  const slots = edition.slots.map(slot => slotCost(slot, ledger, pairs, sharingBySlot));
  const intervals = resources.map(row => [row.start, row.end]);
  const decodeIntervals = ledger.attempts.map(row => [row.called, row.ended]);
  const ready = edition.firstReady;
  const sharedByteTotal = total(sharing, group => group.transfer);
  const sharedWrittenTotal = total(sharing, group => group.written);
  const avoidedBytes = sharing.reduce((sum, group) => {
    const physical = group.transfer ?? group.written ?? 0;
    return sum + physical * Math.max(0, group.participants.length - 1);
  }, 0);
  const avoidedDecodes = sharing.reduce((sum, group) => sum + Math.max(0, group.participants.length - 1), 0);
  return {
    run: edition.run,
    slots,
    printed: slots.filter(slot => slot.phase === 'printed').length,
    required: slots.filter(slot => slot.required).length,
    canProof: edition.canProof,
    firstCommit: ready === null ? null : ready - ledger.start,
    firstFrame: frameAt === null ? null : frameAt - ledger.start,
    elapsed: ledger.end === null ? null : ledger.end - ledger.start,
    networkBusy: unionDuration(intervals),
    decodeWindow: unionDuration(decodeIntervals),
    resources: resources.length,
    transfers: total(resources, row => row.transfer),
    bodyBytes: total(receipts, row => row.written),
    attempts: ledger.attempts.length,
    misses: ledger.attempts.filter(row => row.outcome === 'unavailable').length,
    sourcePixels: total(slots, slot => slot.pixels?.sourcePixels),
    backingPixels: total(slots, slot => slot.pixels?.rasterPixels),
    unmatched: pairs.filter(pair => !pair.resource || !pair.receipt).length,
    sharing,
    sharedGroups: sharing.length,
    sharedBytes: sharedByteTotal || sharedWrittenTotal,
    sharedWritten: sharedWrittenTotal,
    avoidedBytes,
    avoidedDecodes
  };
}
