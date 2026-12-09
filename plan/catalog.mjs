function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('Invalid ' + label);
  }
  return value;
}

function readVariant(raw, scene) {
  const width = positiveInteger(raw.width, 'width');
  const height = positiveInteger(raw.height, 'height');
  const path = '/plates/' + scene + '-' + width + '.png';
  if (raw.path !== path || raw.scene !== scene) throw new Error('Ambiguous plate path');
  if (!/^[0-9a-f]{64}$/.test(raw.digest)) throw new Error('Missing plate fingerprint');
  return Object.freeze({
    scene,
    width,
    height,
    bytes: positiveInteger(raw.bytes, 'encoded size'),
    digest: raw.digest,
    path
  });
}

export function indexCatalog(raw) {
  if (raw.format !== 1 || !Array.isArray(raw.assets)) {
    throw new TypeError('Invalid desk catalog');
  }
  const index = new Map();
  for (const asset of raw.assets) {
    if (index.has(asset.id) || !/^[a-z]+$/.test(asset.id)) {
      throw new Error('Invalid scene key');
    }
    const variants = asset.candidates.map(item => readVariant(item, asset.id));
    variants.sort((a, b) => a.width - b.width);
    if (!variants.length) throw new Error('Empty plate family');
    if (new Set(variants.map(v => v.width)).size !== variants.length) {
      throw new Error('Ambiguous width descriptor');
    }
    index.set(asset.id, Object.freeze({
      id: asset.id,
      name: asset.name,
      accent: asset.accent,
      variants: Object.freeze(variants)
    }));
  }
  return index;
}

export function variantUrl(variant, ticket, attempt, base) {
  const url = new URL(variant.path, base);
  url.searchParams.set('run', ticket.run);
  url.searchParams.set('slot', ticket.slot);
  url.searchParams.set('line', ticket.line);
  url.searchParams.set('try', String(attempt));
  return url.href;
}

export function sourceSet(variants, ticket, attempt, base) {
  return variants.map(variant => {
    return variantUrl(variant, ticket, attempt, base) + ' ' + variant.width + 'w';
  }).join(', ');
}

export function identifySource(value, variants, ticket, attempt, base) {
  return variants.find(variant => variantUrl(variant, ticket, attempt, base) === value) || null;
}

export function rescueOrder(variants, target, tried) {
  const remaining = variants.filter(variant => !tried.has(variant.path));
  const enough = remaining.filter(variant => variant.width >= target);
  const smaller = remaining.filter(variant => variant.width < target);
  enough.sort((a, b) => a.width - b.width);
  smaller.sort((a, b) => b.width - a.width);
  return [...enough, ...smaller];
}

// 与浏览器为 sizes=<cssWidth>px、宽度描述符和当前 DPR 选择候选的阈值一致：
// 取宽度不小于 cssWidth * density 的最小档；没有则用最大档。
// 各版位用各自的 CSS 宽，因此主图与小样档位不同时不会被归到同一候选。
export function chooseResponsiveVariant(variants, cssWidth, density = 1) {
  const scale = Math.min(3, Math.max(1, Number(density) || 1));
  const needed = Math.ceil(cssWidth * scale);
  return variants.find(variant => variant.width >= needed) ?? variants[variants.length - 1];
}
