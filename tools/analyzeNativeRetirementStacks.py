"""Join the actual sampled QPCs to decoded ETW stacks;classify paths without treating hits as object counts."""
import array
import collections
import json
import sys
from pathlib import Path


def main(config_path):
    """Aggregate exact-thread stack hits and retain every selected native cleanup sample."""
    c=json.loads(Path(config_path).read_text());root=Path(c['directory'])
    images=json.loads((root/'partial-samples-summary.json').read_text())['images']
    base=images['67084']['base'];end=images['67084']['end'];symbols={}
    for name in ['resolved-symbols.jsonl','remaining-pc-symbols.jsonl','remaining-stack-symbols.jsonl']:
        with (root/name).open() as source:
            for line in source:
                value=json.loads(line);symbols[int(value['Address'],16)]=value['Symbol']
    names={address:frozenset(s['FunctionName'] for s in rows) for address,rows in symbols.items()}
    stacks={}
    with (root/'direct-stack-records.jsonl').open() as source:
        for line in source:
            row=json.loads(line);key=(row['tid'],row['qpc'])
            assert row['type']=='stack'
            frames=stacks.setdefault(key,array.array('Q'));frames.extend(row['frames'])
    counts=collections.defaultdict(collections.Counter);cleanup=[];missing=collections.Counter();all_samples=collections.Counter()
    old_mailbox=collections.Counter();cleanup_hits=collections.defaultdict(collections.Counter)
    with (root/'direct-pcs.jsonl').open() as source:
        for line in source:
            row=json.loads(line);tid=row['tid'];all_samples[tid]+=1;key=(tid,row['qpc']);frames=stacks.get(key)
            if frames is None:missing[tid]+=1;continue
            functions=set()
            for pc in frames:
                if base<=pc<end:functions.update(names.get(pc-base,()))
            sweep=any('SweepForLowPriorityTask' in n or 'SweepInForegroundTaskImpl' in n for n in functions)
            unregister=any('Server::DoUnregisterObject' in n for n in functions)
            mailbox=any('UntrackMailboxTexture' in n for n in functions)
            counts[tid].update({'sweep':int(sweep),'serverUnregister':int(unregister),'mailboxUntrack':int(mailbox)})
            if mailbox:old_mailbox['duringSweep' if sweep else 'outsideSweep']+=1
            if not sweep and not unregister:continue
            kind='workerSweep' if sweep else 'gpuUnregister'
            specific=[n for n in functions if any(s in n for s in ['cppgc::','dawn::','wgpu::','blink::GPU','blink::DawnObject','Mailbox'])]
            cleanup_hits[kind].update(specific)
            cleanup.append({**row,'kind':kind,'functions':sorted(specific),'frames':list(frames)})
    clusters=[]
    for kind in ['workerSweep','gpuUnregister']:
        selected=sorted((s for s in cleanup if s['kind']==kind),key=lambda r:r['atMs']);group=[]
        def close_group():
            if not group:return
            clusters.append({'kind':kind,'firstSampleMs':group[0]['atMs'],'lastSampleMs':group[-1]['atMs'],
                             'sampleSpanMs':group[-1]['atMs']-group[0]['atMs'],'samples':len(group),
                             'qualification':'Samples grouped only when adjacent cleanup hits are <=2ms apart;not a measured task/pause duration.'})
        for sample in selected:
            if group and sample['atMs']-group[-1]['atMs']>2:close_group();group=[]
            group.append(sample)
        close_group()
    # Check the independent xperf export against the direct decoder on their
    # retained common prefix;compare native Chrome addresses,not symbol spelling.
    direct_index={}
    with (root/'direct-pcs.jsonl').open() as source:
        for line in source:
            row=json.loads(line)
            if row['atMs']>20515:break
            direct_index[(row['tid'],round(row['atMs']*1000))]=row
    compared=0;exact=0;not_matched=0;differences=[]
    with (root/'owned-samples.jsonl').open() as source:
        for line in source:
            old=json.loads(line)
            if old['tid'] not in [14008,61420]:continue
            row=next((direct_index[(old['tid'],old['atUs']+d)] for d in [0,-1,1] if (old['tid'],old['atUs']+d) in direct_index),None)
            if row is None:not_matched+=1;continue
            expected={int(f['address'],16) for f in old['stack'] if 'rva'in f}
            actual={pc for pc in stacks.get((row['tid'],row['qpc']),()) if base<=pc<end}
            compared+=1;exact+=expected==actual
            if expected!=actual and len(differences)<8:differences.append({'atUs':old['atUs'],'tid':old['tid'],'oldOnly':list(expected-actual),'directOnly':list(actual-expected)})
    result={'scope':'Complete182second ETW;no Chromium frame/ACK trace. Stack hits are not object counts or exact CPU durations.',
            'allSamples':all_samples,'missingStacks':missing,'threadPathHits':counts,'mailbox':old_mailbox,
            'crossCheck':{'compared':compared,'exactAddressSets':exact,'notMatched':not_matched,'differenceExamples':differences},
            'topCleanupFunctions':{k:v.most_common(60) for k,v in cleanup_hits.items()},
            'clusters':sorted(clusters,key=lambda r:r['sampleSpanMs'],reverse=True)}
    with (root/'complete-native-hotspots.json').open('x') as out:json.dump(result,out,indent=2)
    with (root/'cleanup-samples.jsonl').open('x') as out:
        for row in cleanup:out.write(json.dumps(row)+'\n')
    print(json.dumps({k:v for k,v in result.items() if k not in ['topCleanupFunctions','clusters']}))
    print(json.dumps({'largestSampleClusters':result['clusters'][:12]}))


if __name__=='__main__':main(sys.argv[1])
