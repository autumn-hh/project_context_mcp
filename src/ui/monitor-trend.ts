export const MONITOR_TREND_CSS = String.raw`
.mon-plot { overflow-wrap:normal; white-space:nowrap; position:absolute; inset:23px 26px 26px 44px; font:12px/1.3 'Segoe UI',sans-serif; color:var(--muted); font-variant-numeric:tabular-nums; }
.mon-plot > * { position:absolute; pointer-events:none; }
.mon-plot svg { inset:0; width:100%; height:100%; overflow:visible; }
.mon-gridline { inset-inline:0; border-top:1px dashed var(--line); }
.mon-gridline > div { position:absolute; right:calc(100% + 9px); transform:translateY(-50%); }
.mon-tick { top:calc(100% + 8px); transform:translateX(-50%); white-space:nowrap; }
.mon-point { width:5px; height:5px; border-radius:50%; background:var(--accent); transform:translate(-50%,-50%); }
.mon-point.mon-peak { width:8px; height:8px; box-shadow:0 0 0 5px var(--highlight),0 0 15px var(--highlight); }
.mon-peak-label { color:var(--accent); font-weight:700; transform:translate(-50%,-145%); }
.mon-point.mon-failure { width:8px; height:8px; background:var(--danger); box-shadow:0 0 0 2px var(--surface); }
.mon-cursor { inset-block:0; border-left:1px dashed var(--accent); }
.mon-tooltip { top:0; background:var(--surface); color:var(--text); border:1px solid var(--line-strong); padding:8px 11px; border-radius:6px; line-height:1.65; white-space:pre; box-shadow:0 6px 20px #0005; }
.mon-tooltip.mon-right { transform:translateX(-100%); }
@container (max-width:560px) { .mon-tick.mon-extra { display:none; } }
@container (max-width:440px) {
  .mon-tooltip, .mon-tooltip.mon-right { left:50% !important; transform:translateX(-50%); }
}
`;

export const MONITOR_TREND_JS = String.raw`
  function drawMonitorTrend(host, trend) {
    var last = trend.length - 1, interval = trend[1].at - trend[0].at;
    var peak = Math.max.apply(null, trend.map(function (bucket) { return bucket.calls; }));
    var ticks = Math.min(4, Math.max(1, peak));
    var step = Math.ceil(peak / ticks) || 1;
    var plot = document.createElement('div');
    plot.className = 'mon-plot';
    function x(index) { return index / last * 100; }
    function y(value) { return 100 - value / (ticks * step) * 100; }
    function label(cls, left, top, text) {
      var node = document.createElement('div');
      node.className = cls;
      if (left != null) node.style.left = left + '%';
      if (top != null) node.style.top = top + '%';
      node.textContent = text || '';
      plot.append(node);
      return node;
    }
    for (var i = 0; i <= ticks; i++) {
      var tick = document.createElement('div');
      tick.textContent = String(step * i);
      label('mon-gridline', null, y(step * i)).append(tick);
    }
    function stamp(at, precise) {
      var date = new Date(at);
      function pad(v) { return String(v).padStart(2, '0'); }
      var day = pad(date.getMonth() + 1) + '/' + pad(date.getDate());
      var time = pad(date.getHours()) + ':' + pad(date.getMinutes());
      if (precise) return day + ' ' + time + ':' + pad(date.getSeconds());
      return interval >= 86400000 / 4 ? day : time;
    }
    [0, 4, 8, 12, 16, 20, last].forEach(function (index, position) {
      label('mon-tick' + (position % 2 ? ' mon-extra' : ''), x(index), null, stamp(trend[index].at));
    });
    // Scale only the paths. Labels and dots stay in CSS pixels on wide screens.
    function svg(tag, attrs, parent) {
      var node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
      parent.append(node);
      return node;
    }
    var graph = svg('svg', {viewBox:'0 0 100 100', preserveAspectRatio:'none', 'aria-hidden':'true'}, plot);
    var fill = svg('linearGradient', {id:'mon-trend-fill', x1:0, x2:0, y1:0, y2:1}, svg('defs', {}, graph));
    svg('stop', {offset:0, 'stop-color':'var(--accent)', 'stop-opacity':0.44}, fill);
    svg('stop', {offset:1, 'stop-color':'var(--accent)', 'stop-opacity':0.03}, fill);
    var path = trend.map(function (bucket, index) { return (index ? 'L' : 'M') + x(index) + ' ' + y(bucket.calls); }).join(' ');
    svg('path', {d:path + ' L100 100 L0 100 Z', fill:'url(#mon-trend-fill)'}, graph);
    svg('path', {d:path, stroke:'var(--accent)', 'stroke-width':2.3, 'vector-effect':'non-scaling-stroke', fill:'none'}, graph);
    var highest = trend.findIndex(function (bucket) { return bucket.calls === peak; });
    trend.forEach(function (bucket, index) {
      if (bucket.calls) label('mon-point' + (index === highest ? ' mon-peak' : ''), x(index), y(bucket.calls));
      if (bucket.failed) label('mon-point mon-failure', x(index), y(bucket.failed));
    });
    if (peak) label('mon-peak-label', x(highest), y(peak), String(peak));
    var cursor = label('mon-cursor'), tip = label('mon-tooltip');
    var active = Number(host.getAttribute('aria-valuenow') || highest);
    function show(index, visible) {
      active = Math.max(0, Math.min(last, index));
      var b = trend[active];
      var text = stamp(b.at, true) + ' 起\n调用 ' + b.calls + ' 次    失败 ' + b.failed + ' 次';
      host.setAttribute('aria-valuenow', String(active));
      host.setAttribute('aria-valuetext', text);
      cursor.style.left = x(active) + '%';
      tip.className = 'mon-tooltip' + (active > last / 2 ? ' mon-right' : '');
      tip.style.left = 'calc(' + x(active) + '% ' + (active > last / 2 ? '-' : '+') + ' 8px)';
      tip.textContent = text;
      cursor.hidden = tip.hidden = !visible;
    }
    host.style.containerType = 'inline-size';
    host.tabIndex = 0;
    host.setAttribute('role', 'slider');
    host.setAttribute('aria-label', '调用趋势，使用左右方向键查看时段');
    host.setAttribute('aria-valuemin', '0');
    host.setAttribute('aria-valuemax', String(last));
    host.onpointermove = host.onpointerdown = function (event) {
      var bounds = plot.getBoundingClientRect();
      if (bounds.width) show(Math.round((event.clientX - bounds.left) / bounds.width * last), true);
    };
    host.onpointerleave = host.onblur = function () { show(active, false); };
    host.onfocus = function () { show(active, true); };
    host.onkeydown = function (event) {
      var index = {ArrowLeft:active-1, ArrowDown:active-1, ArrowRight:active+1, ArrowUp:active+1, Home:0, End:last}[event.key];
      if (typeof index !== 'number' && event.key !== 'Escape') return;
      event.preventDefault();
      show(index == null ? active : index, event.key !== 'Escape');
    };
    host.replaceChildren(plot);
    show(active, document.activeElement === host);
  }
`;
