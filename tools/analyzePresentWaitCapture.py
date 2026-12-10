"""Join the selected real wait/ready/resume events to their exact recorded stacks;never join by nearest time."""
import json
import sys
from pathlib import Path


def _one(rows):
    """Require an unambiguous selected event at this evidence boundary."""
    assert len(rows) == 1, len(rows)
    return rows[0]


def main(config_path):
    """Retain the discovered three-thread dependency and explicit interpretation limits."""
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    root = Path(config['directory'])
    data = json.loads((root / 'resolvedWaitData.json').read_text(encoding='utf-8'))
    clock = json.loads((root / 'gapClock.json').read_text(encoding='utf-8'))
    report = json.loads((root / 'results.json').read_text(encoding='utf-8'))
    assert data['eventsLost'] == 0 and data['unresolvedStackKeys'] == 0
    assert report['trace']['dataLossOccurred'] is False
    assert clock['clockDomain'] == 'WIN_QPC' and abs(clock['clockResidualMs']) < .2
    roles = {}
    for name, tid in [('gpu',49296), ('driver',67816), ('release',67080), ('scene',61744)]:
        pid = _one(data['threadOwners'][str(tid)])
        roles[name] = {'tid':tid, 'pid':pid, 'process':data['processes'][str(pid)]}
    browser = _one(data['processParents'][str(roles['scene']['pid'])])
    assert browser in data['processParents'][str(roles['gpu']['pid'])]
    assert roles['driver']['pid'] == roles['gpu']['pid']
    selected = []
    for name, target, releaser, stopped, ready_at, resumed in [
        ('USER shared critical section',67816,67080,752396549156,752396944333,752396944634),
        ('DWM state resource',67816,67080,752396944931,752396945183,752396945298),
        ('GPU main driver semaphore',49296,67816,752396639727,752396951275,752396951421),
    ]:
        wait = _one([s for s in data['switches'] if s['qpc']==stopped and s['oldTid']==target and s['state']=='Wait'])
        ready = _one([r for r in data['ready'] if r['qpc']==ready_at and r['targetTid']==target])
        resume = _one([s for s in data['switches'] if s['qpc']==resumed and s['newTid']==target])
        # In this ETL,CSwitch stacks carry the incoming thread;use its resumed waiting activation,not the outgoing event's other-thread stack.
        resumed_stacks = [s for s in data['stacks'] if s['qpc']==resumed and s['tid']==target]
        releasing_stacks = [s for s in data['stacks'] if s['qpc']==ready_at and s['tid']==releaser]
        assert resumed_stacks and releasing_stacks
        assert ready['contextTid'] == releaser
        assert not any(s['qpc'] in (resumed,ready_at) for s in data['samples'])
        selected.append({'name':name,'targetTid':target,'releasingTid':releaser,'waitMs':(ready_at-stopped)/10000,
                         'readyToRunMs':(resumed-ready_at)/10000,'wait':wait,'ready':ready,'resume':resume,
                         'resumedWaitingActivationStacks':resumed_stacks,'matchingReadyEventReleasingStacks':releasing_stacks})
    result = {'status':'same-event-wait-and-releasing-stacks-associated','captureStatus':report['status'],
              'submitGapMs':clock['gap']['intervalMs'],'roles':roles,'browserPid':browser,'clockDomain':'WIN_QPC','qpcFrequency':10000000,
              'clockResidualMs':clock['clockResidualMs'],'sceneGcOverlappingScopes':clock['gcOverlappingScopes'],'dependencies':selected,
              'releaseThreadStopEvents':[e for e in data['ownershipEvents'] if e['tid']==67080],
              'releaseExecutableImages':[m for m in data['images'] if m['pid']==17312 and m['path'].lower().endswith('softlandingtask.exe')],
              'interpretation':'A driver worker waited on the Win32k USER shared critical section;SoftLandingTask process cleanup released it. The driver later released the semaphore awaited by CrGpuMain in the D3D shared-fence publication path.',
              'correction':'Nearby Present1 stacks belong to different short waits/ready events;they are not the selected31ms GPU-main wait.',
              'limits':['Lock addresses and full acquisition/ownership intervals were not collected;do not assign all39.5ms of lock ownership to one process.',
                        'Current data do not identify why SoftLandingTask exited or establish recurrence/all prior gaps.',
                        'Heavy Chrome GPU/Viz tracing was absent,but ETW sampling/stack collection overhead still exists.',
                        'No application submit-to-display ID association or native per-object type ledger was added.']}
    with (root/'waitAttribution.json').open('x',encoding='utf-8') as output:
        json.dump(result,output,indent=2)
    print(json.dumps({'status':result['status'],'gapMs':result['submitGapMs'],'roles':roles,'waits':[{'name':s['name'],'ms':s['waitMs']} for s in selected]}))


if __name__ == '__main__':
    main(sys.argv[1])
