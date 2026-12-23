// 带单员广场排序纯函数（供浏览器端 app.js 与离线单元测试共用）
// 口径：按近 30 天收益率（绩效接口 data.roi；DC 快照亦直接带 roi）由高到低排序，
// 数据不足（缺失/非数值）的带单员列于组末，同值保持原有相对顺序。

export function roi30Of(lead, perfMap) {
  const perf = perfMap?.get(String(lead?.id));
  const raw = perf?.roi ?? lead?.roi;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function sortLeadersByRoi(leads, perfMap) {
  return (Array.isArray(leads) ? leads : [])
    .map((lead, index) => ({ lead, index, roi: roi30Of(lead, perfMap) }))
    .sort((a, b) => {
      if (a.roi == null && b.roi == null) return a.index - b.index;
      if (a.roi == null) return 1;
      if (b.roi == null) return -1;
      if (b.roi !== a.roi) return b.roi - a.roi;
      return a.index - b.index;
    })
    .map((item) => item.lead);
}
