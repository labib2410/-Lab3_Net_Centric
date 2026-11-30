#!/usr/bin/env python3
"""Fetch /metrics and write a dependency-free SVG graph for the lab report."""
import argparse
import re
import urllib.request


METRICS = (
    ('haystack_cache_hits_total', 'Cache hits', '#2878b5'),
    ('haystack_cache_misses_total', 'Cache misses', '#73a9d8'),
    ('haystack_read_latency_p50_ms', 'Read latency p50 (ms)', '#4b9b69'),
    ('haystack_read_latency_p99_ms', 'Read latency p99 (ms)', '#d17c37'),
    ('haystack_disk_ops_per_read', 'Disk operations per read', '#8064a2'),
)


def parse_metrics(text):
    values = {}
    for line in text.splitlines():
        if not line or line.startswith('#'):
            continue
        match = re.match(r'^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([0-9.eE+-]+)', line)
        if match:
            values[match.group(1)] = float(match.group(2))
    missing = [name for name, _, _ in METRICS if name not in values]
    if missing:
        raise ValueError('Missing metrics from /metrics: ' + ', '.join(missing))
    return values


def write_svg(path, values):
    width = 760
    height = 130 + 52 * len(METRICS)
    maxima = {name: max(values[name], 1.0) for name, _, _ in METRICS}
    maxima['haystack_disk_ops_per_read'] = max(2.0, maxima['haystack_disk_ops_per_read'])
    rows = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="760" height="%d" viewBox="0 0 760 %d">' % (height, height),
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        '<text x="28" y="34" font-family="Arial,sans-serif" font-size="21" font-weight="bold">Haystack service metrics</text>',
        '<text x="28" y="58" font-family="Arial,sans-serif" font-size="12" fill="#555">Values fetched from the running API after the checker workload</text>',
    ]
    for index, (name, label, color) in enumerate(METRICS):
        value = values[name]
        y = 94 + index * 52
        bar_width = min(390, 390 * value / maxima[name])
        rows.extend([
            '<text x="28" y="%d" font-family="Arial,sans-serif" font-size="13">%s</text>' % (y, label),
            '<rect x="265" y="%d" width="390" height="20" rx="3" fill="#eeeeee"/>' % (y - 15),
            '<rect x="265" y="%d" width="%.2f" height="20" rx="3" fill="%s"/>' % (y - 15, bar_width, color),
            '<text x="665" y="%d" font-family="Arial,sans-serif" font-size="12">%.3f</text>' % (y, value),
        ])
    rows.append('</svg>')
    with open(path, 'w', encoding='utf-8') as stream:
        stream.write('\n'.join(rows) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default='http://localhost:8080')
    parser.add_argument('--output', default='metrics.svg')
    args = parser.parse_args()
    request = urllib.request.Request(args.base.rstrip('/') + '/metrics')
    with urllib.request.urlopen(request, timeout=10) as response:
        if response.status != 200:
            raise RuntimeError('/metrics returned HTTP %d' % response.status)
        values = parse_metrics(response.read().decode('utf-8', errors='replace'))
    write_svg(args.output, values)
    print('Wrote %s from %s/metrics' % (args.output, args.base.rstrip('/')))
    for name, label, _ in METRICS:
        print('%s: %.3f' % (label, values[name]))


if __name__ == '__main__':
    main()
