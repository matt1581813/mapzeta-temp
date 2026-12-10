"""Stream a bounded Chromium trace;retain native frame gaps and their exact-thread evidence."""
import hashlib
import json
import math
import sys
from pathlib import Path


def _events(path):
    """Read Chrome's one-event-per-line JSON export without holding the full trace."""
    with path.open(encoding='utf-8') as source:
        assert source.readline().strip() == '{"traceEvents":['
        for line in source:
            row = line.strip().removesuffix(',')
            if row.startswith('{"'):
                event = json.loads(row)
                if 'ph' in event and 'ts' in event:
                    yield event


def _union(intervals, start, end):
    """Clip half-open event intervals and count overlapping scopes only once."""
    result = 0
    previous = start
    for left, right in sorted(intervals):
        left, right = max(start, left, previous), min(end, right)
        if right > left:
            result += right - left
            previous = right
    return result / 1000


def _stats(values):
    """Summarize native invocation gaps;these are not scanout or submit timestamps."""
    ordered = sorted(values)
    return {'count': len(values), 'p95Ms': ordered[math.ceil(len(values)*.95)-1],
            'p99Ms': ordered[math.ceil(len(values)*.99)-1], 'maximumMs': ordered[-1],
            'atLeast25Ms': sum(v >= 25 for v in values), 'atLeast50Ms': sum(v >= 50 for v in values)}


def main(config_path):
    """Resolve the actual Scene identity,aggregate gaps,and retain nearby native events for causal inspection."""
    config = json.loads(Path(config_path).read_text(encoding='utf-8-sig'))
    root = Path(config['directory'])
    trace = root/'native-trace.json'
    report = json.loads((root/'results.json').read_text(encoding='utf-8'))
    assert report['trace']['dataLossOccurred'] is False
    markers, threads = {}, []
    for event in _events(trace):
        if event['name'].startswith('mapzeta.') and event['ph'] == 'I':
            assert event['name'] not in markers, event['name']
            markers[event['name']] = event
        if event['name'] == 'thread_name':
            threads.append(event)
    identity = markers['mapzeta.observer.scene.identity']
    scene = identity['pid'], identity['tid']
    frames, sweeps, pauses, tasks = [], [], [], []
    for event in _events(trace):
        if (event['pid'], event['tid']) != scene or event['ph'] != 'X':
            continue
        name = event['name']
        if name == 'FireAnimationFrame':
            frames.append(event)
        if name == 'CppGC.SweepInLowPriorityTask':
            sweeps.append(event)
        if name.startswith('CppGC.Sweep') or name in ['V8.GC_SCAVENGER','V8.GC_MINOR_MARK_SWEEPER','V8.GC_MARK_COMPACTOR']:
            pauses.append((event['ts'], event['ts']+event['dur']))
        if name == 'ThreadControllerImpl::RunTask':
            tasks.append(event)
    frames.sort(key=lambda e:e['ts'])
    phases, gaps, clock_bounds = [], [], []
    for phase in ['stationary','moving']:
        left = markers[f'mapzeta.observer.{phase}.start']['ts']
        right = markers[f'mapzeta.observer.{phase}.end']['ts']
        selected = [event for event in frames if left <= event['ts'] < right]
        assert len(selected) > 1
        values = [(b['ts']-a['ts'])/1000 for a,b in zip(selected,selected[1:])]
        phase_gaps = []
        for a,b in zip(selected,selected[1:]):
            interval = (b['ts']-a['ts'])/1000
            if interval < 25:
                continue
            included = [event for event in sweeps if a['ts'] <= event['ts'] and event['ts']+event['dur'] <= b['ts']]
            row = {'phase':phase,'startUs':a['ts'],'endUs':b['ts'],'intervalMs':interval,
                   'sameThreadGcSweepUnionMs':_union(pauses,a['ts'],b['ts']),
                   'lowPrioritySweepCount':len(included),'sweepWallMs':sum(e['dur'] for e in included)/1000,
                   'sweepCpuMs':sum(e.get('tdur',0) for e in included)/1000,
                   'missingSweepCpuFields':sum('tdur' not in e for e in included),
                   'previousFrame':a,'resumedFrame':b,'sweeps':included}
            gaps.append(row);phase_gaps.append(row)
        phase_sweeps = [e for e in sweeps if left <= e['ts'] < right]
        phases.append({'name':phase,'startUs':left,'endUs':right,'actualSubmittedCounterFps':report[phase]['frameCounterFps'],
                       'nativeRaf':_stats(values),'gcSweepUnionMs':_union(pauses,left,right),
                       'sweepCount':len(phase_sweeps),'sweepCpuMs':sum(e.get('tdur',0) for e in phase_sweeps)/1000,
                       'gaps':phase_gaps})
        for boundary in ['Start','End']:
            mark = markers[f'mapzeta.observer.{phase}.{boundary.lower()}']
            pair = report[phase]['native'+boundary]
            # Date.now is millisecond-quantized. The perf.now bracket and one
            # millisecond rounding bound limit conversion;wall-clock stability
            # is checked by intersecting the four independent boundary ranges.
            delta = mark['ts']/1000-pair['startTime']
            clock_bounds.append({'phase':phase,'boundary':boundary,
                                 'utcMinusTraceMinMs':pair['utc']-1-pair['after']-delta,
                                 'utcMinusTraceMaxMs':pair['utc']+1-pair['before']-delta})
    selected_gaps=sorted(gaps,key=lambda g:g['intervalMs'],reverse=True)[:6]
    # Include the longest observed low-priority sweep even if no >=25ms gap occurs.
    windows=[(g['startUs']-10000,g['endUs']+15000) for g in selected_gaps]
    if sweeps:
        longest=max(sweeps,key=lambda e:e['dur'])
        windows.append((longest['ts']-10000,longest['ts']+longest['dur']+15000))
    nearby=[]
    for event in _events(trace):
        if any(a<=event['ts']<b for a,b in windows):
            nearby.append(event)
    digest=hashlib.sha256()
    with trace.open('rb') as source:
        for chunk in iter(lambda:source.read(1048576),b''):digest.update(chunk)
    output={'traceSha256':digest.hexdigest(),'scene':{'pid':scene[0],'tid':scene[1]},'threads':threads,
            'phases':phases,'clockBounds':clock_bounds,'selectedWindows':windows,
            'longestSweeps':sorted(sweeps,key=lambda e:e['dur'],reverse=True)[:12],
            'limitations':['Frame gaps are actual native Worker callback invocations,not submit or physical scanout.',
                           'Overlap alone is not a causal attribution;native stacks and exact swap identity remain separate evidence.']}
    with (root/'native-retirement-analysis.json').open('x',encoding='utf-8') as dst:json.dump(output,dst,indent=2)
    with (root/'nearby-native-events.json').open('x',encoding='utf-8') as dst:json.dump(nearby,dst)
    print(json.dumps({'scene':output['scene'],'phases':[{'name':p['name'],'fps':p['actualSubmittedCounterFps'],'nativeRaf':p['nativeRaf'],'sweepCpuMs':p['sweepCpuMs']} for p in phases],
                      'gaps':[{k:v for k,v in g.items() if k not in ['previousFrame','resumedFrame','sweeps']} for g in gaps],
                      'nearbyEvents':len(nearby),'clockBounds':clock_bounds}))


if __name__ == '__main__':
    main(sys.argv[1])
