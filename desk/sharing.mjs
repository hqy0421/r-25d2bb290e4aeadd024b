import { element, expandable, makeTable, ms, size } from './dom.mjs';

export function sharingView(report) {
  const groups = report.summary?.sharing ?? [];
  if (!groups.length) return null;
  const rows = groups.map(group => [
    group.path ? group.path.split('/').at(-1) : '未识别候选',
    group.participants.join(' + '),
    group.outcome === 'decoded' ? '一次取图并解码' : '共同候选未取得',
    group.transfer === null ? '—' : size(group.transfer),
    group.encoded === null ? '—' : size(group.encoded),
    ms(group.decodeWait),
    group.participants.length > 1
      ? size((group.transfer ?? group.written ?? 0) * (group.participants.length - 1))
      : '—'
  ]);
  const body = element('div');
  body.append(
    element('p', 'observation',
      groups.length + ' 组同候选版位共用一次网络取图与解码；两个格子仍按各自画布比例独立裁切，'
      + '画板与留样 PNG 都保留各自格位。物理传输与解码只计一次，下表按参与版位归因；'
      + '相比各版位分别取图，本轮少传 ' + size(report.summary.avoidedBytes)
      + '、少 ' + report.summary.avoidedDecodes + ' 次取解。'),
    makeTable(
      ['共同候选', '参与版位', '共享方式', '浏览器传输', '资源体', '共享 decode 等待', '避免重复传输'],
      rows,
      [3, 4, 5, 6]
    )
  );
  return expandable('共享取图与解码', body, true);
}
