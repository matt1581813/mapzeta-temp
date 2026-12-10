"""Recover positive same-event evidence from the sole retained capture,including a truncated export."""
import collections
import importlib.util
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
PROJECT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT))
from tools.analyzeNativePresentation import _events


def _stream(path, state):
    """Use the existing bounded parser; a truncated final record remains an explicit failure."""
    try:
        yield from _events(path)
    except json.JSONDecodeError as error:
        state['truncated'] = True
        state['parseError'] = str(error)


def main(config_path):
    """Analyze actual saved scopes/IDs without claiming that missing events are zero."""
    config = json.loads(Path(config_path).read_text())
    root = Path(config['directory'])
    trace = root / 'native-trace.json'
    report = json.loads((root / 'results.json').read_text())
    state = {'truncated': False, 'completeParsedEvents': 0}
    markers, threads = {}, {}
    for event in _stream(trace, state):
        state['completeParsedEvents'] += 1
        name = event.get('name', '')
        if name.startswith('mapzeta.') and event['ph'] == 'I':
            markers[name] = event
        if name == 'thread_name':
            threads[event['pid'], event['tid']] = event['args']['name']
    event_mark, end_mark = markers['mapzeta.modelGap.event'], markers['mapzeta.modelGap.end']
    scene = (event_mark['pid'], event_mark['tid'])
    gpu = next(own for own, name in threads.items() if name == 'CrGpuMain')
    left, right = event_mark['ts'] - 150000, end_mark['ts'] + 20000
    focus = []
    with (root / 'eventWindow.jsonl').open('x') as output:
        for event in _stream(trace, {}):
            if event['pid'] in (scene[0], gpu[0]) and event['ts'] < right and event['ts'] + event.get('dur', 0) >= left:
                focus.append(event)
                output.write(json.dumps(event) + '\n')
    raf = sorted((e for e in focus if (e['pid'], e['tid']) == scene and e['name'] == 'FireAnimationFrame' and e['ph'] == 'X'), key=lambda e: e['ts'])
    current = next(e for e in raf if e['ts'] <= event_mark['ts'] < e['ts'] + e['dur'])
    previous = raf[raf.index(current) - 1]
    start, end = previous['ts'], current['ts']
    scopes = [e for e in focus if (e['pid'], e['tid']) == gpu and e['ph'] == 'X' and e.get('dur', 0) >= 10000 and e['ts'] < end and e['ts'] + e['dur'] > start]
    swaps = collections.defaultdict(list)
    for event in focus:
        pipeline = event.get('args', {}).get('chrome_graphics_pipeline', {})
        if 'display_trace_id' in pipeline:
            swaps[str(pipeline['display_trace_id'])].append(event)
    links = []
    for swap_id, events in swaps.items():
        grouped = collections.defaultdict(list)
        for event in events:
            grouped[event['args']['chrome_graphics_pipeline']['step']].append(event)
        required = ('STEP_SEND_BUFFER_SWAP', 'STEP_FINISH_BUFFER_SWAP', 'STEP_SWAP_BUFFERS_ACK')
        if not all(len(grouped[name]) == 1 for name in required):
            continue
        send, finish, ack = [grouped[name][0] for name in required]
        if not (send['ts'] < end and ack['ts'] > start and send['ts'] <= finish['ts'] <= ack['ts']):
            continue
        nested = [e for e in focus if e['name'] == 'ExternalBeginFrameSource::OnBeginFrame' and e['ph'] == 'X' and (e['pid'], e['tid']) == (ack['pid'], ack['tid']) and ack['ts'] <= e['ts'] < ack['ts'] + ack.get('dur', 0)]
        worker = sorted((e for e in focus if (e['pid'], e['tid']) == scene and e['ph'] == 'X' and e['name'] == 'WorkerAnimationFrameProvider::BeginFrame' and ack['ts'] <= e['ts'] <= current['ts']), key=lambda e: e['ts'])
        throttled = [e for e in focus if e['name'] == 'Swap throttled' and (e['pid'], e['tid']) == (ack['pid'], ack['tid']) and send['ts'] <= e['ts'] <= ack['ts']]
        links.append({'displayTraceId': swap_id, 'stages': dict(grouped), 'ackNestedExternalBeginFrame': nested, 'workerBeginFrame': worker, 'swapThrottled': throttled,
                      'sendToAckMs': (ack['ts'] - send['ts']) / 1000, 'finishToAckUs': ack['ts'] - finish['ts'],
                      'ackToExternalUs': min((e['ts'] - ack['ts'] for e in nested), default=None),
                      'ackToWorkerUs': worker[0]['ts'] - ack['ts'] if worker else None, 'ackToRafUs': current['ts'] - ack['ts']})
    identity = markers['mapzeta.modelGap.identity']
    offset = identity['ts'] / 1000 - identity['args']['data']['startTime']
    residual = end_mark['ts'] / 1000 - end_mark['args']['data']['startTime'] - offset
    result = {'captureStatus': report['status'], 'trace': state, 'scene': {'pid': scene[0], 'tid': scene[1]}, 'gpu': {'pid': gpu[0], 'tid': gpu[1]},
              'intervalKind': 'native FireAnimationFrame entry gap;exact successful-submit interval unavailable',
              'nativeRafGapMs': (end - start) / 1000, 'startUs': start, 'endUs': end,
              'sceneThreadCpuBetweenRafEntriesMs': (current['tts'] - previous['tts']) / 1000,
              'previousRaf': previous, 'triggerRaf': current, 'eventMark': event_mark, 'endMark': end_mark,
              'sceneClockResidualMs': residual, 'gpuScopes': scopes, 'presentationLinks': links,
              'gcExclusion': None, 'objectTypes': None, 'clockDomainTrailerAvailable': False,
              'limitations': ['Native trace export failed;positive complete scopes/IDs survive,but absence is not exclusion.',
                             'Numeric rows were not persisted in the executed runner;no exact submit interval or callback/request timing is claimed.',
                             'Windows QPC scaling for ETW is qualified separately;the same-trace positive evidence needs no UTC alignment.',
                             'Present scope locates the waiting path,not its exact driver/kernel blocking primitive or ultimate cause.']}
    with (root / 'traceReview.json').open('x') as output:
        json.dump(result, output, indent=2)
    print(json.dumps({'nativeRafGapMs': result['nativeRafGapMs'], 'sceneCpuMs': result['sceneThreadCpuBetweenRafEntriesMs'], 'residualMs': residual,
                      'presentations': [{'id': s['displayTraceId'], 'sendToAckMs': s['sendToAckMs'], 'ackToRafUs': s['ackToRafUs'], 'throttled': len(s['swapThrottled'])} for s in links]}))


if __name__ == '__main__':
    main(sys.argv[1])
