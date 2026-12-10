"""Analyze short native trace segments without retaining a full event graph in memory."""
import collections
import hashlib
import json
import math
import re
import sys
from pathlib import Path


def _events(path):
    """Read Chrome's actual one-event-per-line stream,including native flow IDs and arguments."""
    with path.open(encoding='utf-8') as source:
        assert source.readline().strip()=='{"traceEvents":['
        decoder=json.JSONDecoder()
        for line in source:
            text=line.strip()
            # Chrome may append the closing trace array/metadata immediately
            # after its last event,or put several compact events on one line.
            while text.startswith('{"'):
                row,end=decoder.raw_decode(text)
                if 'ph' in row and 'ts' in row:yield row
                text=text[end:].lstrip(', \r\n')
                if text.startswith(']'):return


def _stats(values):
    """Describe observed native callback intervals,not physical presentation or successful submit times."""
    ordered=sorted(values);assert ordered
    return {'count':len(ordered),'meanMs':sum(ordered)/len(ordered),'p95Ms':ordered[math.ceil(len(ordered)*.95)-1],
            'p99Ms':ordered[math.ceil(len(ordered)*.99)-1],'maximumMs':ordered[-1],
            'atLeast25Ms':sum(v>=25 for v in ordered),'atLeast50Ms':sum(v>=50 for v in ordered)}


def _overlap(intervals,left,right):
    """Clip and merge nested GC scopes once in native microseconds."""
    end=left;total=0
    for a,b in sorted(intervals):
        a=max(a,left,end);b=min(b,right)
        if b>a:total+=b-a;end=b
    return total/1000


def _phase(root,phase,report):
    """Identify the actual Scene thread and retain exact events around all observed >=25ms gaps."""
    path=root/(phase+'-trace.json');markers={};threads=[];names=collections.Counter()
    for e in _events(path):
        names[e.get('name','')]+=1
        if e.get('name','').startswith('mapzeta.') and e['ph']=='I':
            assert e['name'] not in markers,e['name'];markers[e['name']]=e
        if e.get('name')=='thread_name':threads.append(e)
    scene=markers['mapzeta.observer.scene.identity'];identity=(scene['pid'],scene['tid'])
    left=markers['mapzeta.observer.'+phase+'.start']['ts'];right=markers['mapzeta.observer.'+phase+'.end']['ts']
    gpu=next(e for e in threads if e['args']['name']=='CrGpuMain');gpu_id=(gpu['pid'],gpu['tid'])
    frames=[];gc=[];sweeps=[];gpu_tasks=[]
    for e in _events(path):
        own=(e['pid'],e['tid'])
        if e['ph']!='X':continue
        if own==identity:
            if e.get('name')=='FireAnimationFrame' and left<=e['ts']<right:frames.append(e)
            if e.get('name','').startswith('CppGC.Sweep') or e.get('name') in ['V8.GC_SCAVENGER','V8.GC_MINOR_MARK_SWEEPER','V8.GC_MARK_COMPACTOR']:gc.append((e['ts'],e['ts']+e['dur']))
            if e.get('name')=='CppGC.SweepInLowPriorityTask':sweeps.append(e)
        if own==gpu_id and e.get('name')=='ThreadControllerImpl::RunTask' and left<=e['ts']<right:gpu_tasks.append(e)
    frames.sort(key=lambda e:e['ts']);assert len(frames)>1
    intervals=[]
    for a,b in zip(frames,frames[1:]):
        intervals.append({'startUs':a['ts'],'endUs':b['ts'],'intervalMs':(b['ts']-a['ts'])/1000,
                          'sameThreadGcSweepUnionMs':_overlap(gc,a['ts'],b['ts'])})
    gaps=[r for r in intervals if r['intervalMs']>=25]
    chosen=gaps or [max(intervals,key=lambda e:e['intervalMs'])]
    windows=[(e['startUs']-15000,e['endUs']+20000) for e in chosen]
    largest_gpu=sorted(gpu_tasks,key=lambda e:e['dur'],reverse=True)[:3]
    windows.extend((e['ts']-15000,e['ts']+e['dur']+20000) for e in largest_gpu)
    native=[];flow_names=collections.Counter()
    pattern=re.compile('BeginFrame|Swap|Present|GpuBusy|GPUBusy|DisplayScheduler|FrameSink|Dawn|WebGPU')
    for e in _events(path):
        if pattern.search(e.get('name','')):flow_names[e['name']]+=1
        if any(a<=e['ts']<b for a,b in windows):native.append(e)
    with (root/(phase+'-gap-native-events.json')).open('x') as dst:json.dump(native,dst)
    digest=hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda:source.read(1048576),b''):digest.update(chunk)
    return {'phase':phase,'sha256':digest.hexdigest(),'scene':{'pid':identity[0],'tid':identity[1]},
            'gpu':{'pid':gpu_id[0],'tid':gpu_id[1]},'startUs':left,'endUs':right,
            'submittedCounterFps':report[phase]['frameCounterFps'],'nativeRaf':_stats([e['intervalMs'] for e in intervals]),
            'gcSweepUnionMs':_overlap(gc,left,right),'gaps':gaps,'longestObservedGap':max(intervals,key=lambda e:e['intervalMs']),
            'largestGpuTasks':largest_gpu,'sweepScopes':sweeps,'presentationEventNames':flow_names,'eventNames':names,
            'selectedWindows':windows,'selectedNativeEvents':len(native)}


def _object_audit(root):
    """Summarize the stopped per-frame native factory deltas,including native bundle creation."""
    report=json.loads((root/'results.json').read_text());result=[]
    for phase in ['stationary','moving']:
        raw=json.loads((root/(phase+'-samples.json')).read_text());assert raw['countScope']=='stopped' and not raw['overflow']
        count=raw['frameCount'];columns=raw['columns'];offset=raw['objectOffset'];rows=[]
        for index,name in enumerate(raw['names']):
            values=raw['frames'][offset+index::columns];assert len(values)==count
            rows.append({'type':name,'total':sum(values),'meanPerFrame':sum(values)/count,'maxPerFrame':max(values),'framesWithCreation':sum(v>0 for v in values)})
        result.append({'phase':phase,'frames':count,'objects':rows,'passAudit':report[phase]['passAudit']})
    with (root/'per-frame-object-audit.json').open('x') as output:json.dump(result,output,indent=2)
    return result


def _partial_phase(root,phase,identity,report):
    """Retain positive task evidence from an explicitly lossy segment;never infer missing GC or frame counts."""
    path=root/(phase+'-trace.json');gpu=(identity['gpu']['pid'],identity['gpu']['tid']);tasks=[];markers=[];names=collections.Counter()
    for e in _events(path):
        names[e.get('name','')]+=1
        if e.get('name','').startswith('mapzeta.') and e['ph']=='I':markers.append(e)
        if e['ph']=='X' and (e['pid'],e['tid'])==gpu and e.get('name')=='ThreadControllerImpl::RunTask':tasks.append(e)
    largest=sorted(tasks,key=lambda e:e['dur'],reverse=True)[:3];windows=[(e['ts']-15000,e['ts']+e['dur']+20000) for e in largest];events=[]
    for e in _events(path):
        if any(a<=e['ts']<b for a,b in windows):events.append(e)
    with (root/(phase+'-gap-native-events.json')).open('x') as dst:json.dump(events,dst)
    return {'phase':phase,'dataLossOccurred':True,'submittedCounterFps':report[phase]['frameCounterFps'],'nativeRaf':None,'gcSweepUnionMs':None,'gaps':None,
            'largestGpuTasks':largest,'markers':markers,'eventNames':names,'selectedWindows':windows,
            'qualification':'Only positive retained scopes;no complete gap statistics or GC exclusion from a lossy trace.'}


def main(config_path):
    """Analyze the fixed two-Scene diagnostic after all measured windows have ended."""
    config=json.loads(Path(config_path).read_text());root=Path(config['directory']);formal=root/'formalShortTrace'
    report=json.loads((formal/'results.json').read_text());phases=[]
    for phase in ['stationary','moving']:
        exported=next(row for row in report['traceExports'] if row['name']==phase+'-trace.json')
        if exported['state']['completion']['dataLossOccurred']:
            assert phases,'An intact segment must establish the actual thread identity first'
            phases.append(_partial_phase(formal,phase,phases[0],report))
        else:
            result=_phase(formal,phase,report);result['dataLossOccurred']=False;phases.append(result)
    audit=_object_audit(root/'objectAudit')
    output={'phases':phases,'objectAudit':audit,'limitations':['Native rAF gaps are not physical scanout or measured submit-call intervals.',
                 'Task overlap and posting-site labels alone do not establish a swap/ACK/BeginFrame causal link.']}
    with (root/'analysis.json').open('x') as dst:json.dump(output,dst,indent=2)
    print(json.dumps({'phases':[{k:p[k] for k in ['phase','submittedCounterFps','nativeRaf','gcSweepUnionMs','gaps','largestGpuTasks']} for p in phases],
                      'objects':[{'phase':p['phase'],'frames':p['frames'],'objects':p['objects'],'labels':p['passAudit']} for p in audit]}))


if __name__=='__main__':main(sys.argv[1])
