import { expect, it, vi } from 'vitest';
import { MONITOR_TREND_JS } from '../src/ui/monitor-trend.js';

class NodeStub {
  children: NodeStub[] = [];
  style = {};
  attrs = new Map<string, string>();
  className = '';
  textContent = '';
  hidden = false;
  onkeydown!: (event: { key: string; preventDefault(): void }) => void;
  onpointermove!: (event: { clientX: number }) => void;
  setAttribute(key: string, val: string) { this.attrs.set(key, val); }
  getAttribute(key: string) { return this.attrs.get(key); }
  append(node: NodeStub) { this.children.push(node); }
  replaceChildren(node: NodeStub) { this.children = [node]; }
  getBoundingClientRect() { return { left: 45, width: 460 }; }
}

it('renders sparse activity and inspects exact buckets with keyboard and pointer', () => {
  const document = { createElement: () => new NodeStub(), createElementNS: () => new NodeStub() };
  const draw = new Function('document', MONITOR_TREND_JS + ';return drawMonitorTrend;')(document);
  const trend = Array.from({ length: 24 }, (_, i) => ({ at: i * 150000, calls: 0, failed: 0 }));
  const host = new NodeStub();
  draw(host, trend);
  expect(host.getAttribute('aria-valuetext')).toContain('调用 0 次');
  trend[23]!.calls = 25;
  trend[23]!.failed = 2;
  draw(host, trend);
  const nodes = host.children[0]!.children;
  expect(nodes.find(n => n.className === 'mon-peak-label')?.textContent).toBe('25');
  expect(nodes.filter(n => n.className.includes('mon-failure'))).toHaveLength(1);
  const preventDefault = vi.fn();
  host.onkeydown({key:'End', preventDefault});
  expect(host.getAttribute('aria-valuetext')).toContain('调用 25 次    失败 2 次');
  host.onkeydown({key:'ArrowLeft', preventDefault});
  expect(host.getAttribute('aria-valuenow')).toBe('22');
  host.onpointermove({clientX:5});
  expect(host.getAttribute('aria-valuenow')).toBe('0');
  host.onpointermove({clientX:510});
  expect(host.getAttribute('aria-valuenow')).toBe('23');
  host.onkeydown({key:'Escape', preventDefault});
  expect(nodes.find(n => n.className.includes('mon-tooltip'))?.hidden).toBe(true);
});
