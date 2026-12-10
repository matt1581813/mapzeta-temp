"""Stream the retained ETL through xperf;keep only owned renderer/GPU CPU and scheduling evidence."""
import collections
import csv
import json
import re
import subprocess
import sys
from pathlib import Path


def main(config_path):
    """Keep exact sampled PCs,matched stacks and scheduling rows without materializing the multi-GB dump."""
    config=json.loads(Path(config_path).read_text(encoding='utf-8'))
    root=Path(config['directory']);pids=set(config['pids']);images={};tids=set()
    with (root/'native-inventory.csv').open(encoding='utf-8-sig',errors='replace',newline='') as source:
        for row in csv.reader(source,skipinitialspace=True):
            if len(row)<6:continue
            match=re.search(r'\(\s*(\d+)\)',row[4])
            if match is None or int(match[1]) not in pids:continue
            pid=int(match[1])
            if row[2].strip()=='Thread':tids.add(int(row[5]))
            if len(row)>13 and row[2].strip()=='Image' and row[10].lower().endswith('chrome.dll'):
                assert row[13]=='156.0.8078.80'
                images[pid]={'base':int(row[5],16),'end':int(row[6],16),'record':row}
    assert set(images)==pids
    command=['C:/Program Files (x86)/Windows Kits/10/Windows Performance Toolkit/xperf.exe',
             '-i',str(root/'native.etl'),'-a','dumper','-stacktimeshifting']
    samples=collections.Counter();pcs=collections.Counter();thread_names={};current=None;missing=0;count=0
    with (root/'native-dump.stderr.log').open('x') as errors, (root/'owned-samples.jsonl').open('x',encoding='utf-8') as output, (root/'owned-scheduling.csv').open('x',newline='',encoding='utf-8') as schedules:
        writer=csv.writer(schedules)
        process=subprocess.Popen(command,stdout=subprocess.PIPE,stderr=errors,text=True,encoding='utf-8-sig',errors='replace')
        try:
            for row in csv.reader(process.stdout,skipinitialspace=True):
                if len(row)<2 or not row[1].isdigit():continue
                kind=row[0].strip();at=int(row[1])
                if kind=='Stack':
                    if current is not None and int(row[2])==current['tid'] and at==current['atUs']:
                        address=int(row[4],16);image=images[current['pid']]
                        frame={'address':row[4],'imageFunction':row[5]}
                        if image['base']<=address<image['end']:frame['rva']=address-image['base']
                        current['stack'].append(frame)
                    continue
                if current is not None:
                    missing+=not current['stack'];output.write(json.dumps(current,separators=(',',':'))+'\n');current=None
                if kind=='SampledProfile':
                    match=re.search(r'\(\s*(\d+)\)',row[2])
                    if match is not None and int(match[1]) in pids:
                        pid=int(match[1]);tid=int(row[3]);pc=int(row[4],16)
                        current={'pid':pid,'tid':tid,'atUs':at,'pc':row[4],'weight':row[5],'stack':[]}
                        samples[tid]+=1;pcs[(pid,tid,pc)]+=1;count+=1
                elif kind=='CSwitch' and (int(row[3]) in tids or int(row[9]) in tids):writer.writerow(row)
                elif kind=='ReadyThread' and int(row[5]) in tids:writer.writerow(row)
                elif kind=='ThreadName' and int(row[3]) in tids:thread_names[int(row[3])]=row[4]
            if current is not None:missing+=not current['stack'];output.write(json.dumps(current,separators=(',',':'))+'\n')
            assert process.wait(timeout=30)==0
        finally:
            if process.poll() is None:process.terminate();process.wait(timeout=30)
    result={'command':command,'images':images,'samples':count,'withoutStacks':missing,
            'threads':[{'tid':tid,'name':thread_names.get(tid),'samples':n} for tid,n in samples.most_common()],
            'pcCounts':[{'pid':pid,'tid':tid,'address':hex(pc),'count':n} for (pid,tid,pc),n in pcs.most_common()],
            'limitations':['Thread names and sample PCs do not establish frame gaps or reclaim counts.','No Chromium trace was exported in this run;the same-event swap/BeginFrame chain remains unavailable.']}
    with (root/'owned-sample-summary.json').open('x',encoding='utf-8') as out:json.dump(result,out,indent=2)
    print(json.dumps({'samples':count,'withoutStacks':missing,'threads':result['threads']}))


if __name__=='__main__':main(sys.argv[1])
