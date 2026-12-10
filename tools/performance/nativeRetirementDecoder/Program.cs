using System.Text.Json;
using Microsoft.Diagnostics.Tracing;
using Microsoft.Diagnostics.Tracing.Parsers;
using Microsoft.Diagnostics.Tracing.Parsers.Kernel;

// QPC is intentional here:stack-trigger records join by the exact native counter,
// avoiding millisecond rounding when adjacent samples share a display timestamp.
#pragma warning disable CS0618

// Read-only ETL decoder. Filter before serializing so the multi-GB trace never
// becomes an all-provider textual dump or a retained in-memory event graph.
if(args.Length==1&&args[0]=="--inspect") {
    Console.WriteLine(JsonSerializer.Serialize(new {
        Events=typeof(KernelTraceEventParser).GetEvents().Where(e=>e.Name.Contains("Sample")||e.Name.Contains("CSwitch")||e.Name.Contains("StackWalk")||e.Name.Contains("ReadyThread")).Select(e=>e.Name),
        Ready=typeof(KernelTraceEventParser).GetEvent("DispatcherReadyThread")?.EventHandlerType?.GenericTypeArguments[0].GetProperties().Select(p=>p.Name),
        Sample=typeof(SampledProfileTraceData).GetProperties().Select(p=>p.Name),
        Switch=typeof(CSwitchTraceData).GetProperties().Select(p=>p.Name)
    }));return;
}
using var config=JsonDocument.Parse(File.ReadAllText(args[0]));
var root=config.RootElement.GetProperty("directory").GetString()!;
var tids=config.RootElement.GetProperty("tids").EnumerateArray().Select(v=>v.GetInt32()).ToHashSet();
if(config.RootElement.TryGetProperty("inventory",out var inventoryMode)&&inventoryMode.GetBoolean()) {
    Inventory(root,config.RootElement.GetProperty("pids").EnumerateArray().Select(v=>v.GetInt32()).ToHashSet());return;
}
if(config.RootElement.TryGetProperty("stacks",out var stackMode)&&stackMode.GetBoolean()) {
    DecodeStacks(root,tids,config.RootElement.TryGetProperty("switchStacks",out var switchMode)&&switchMode.GetBoolean());return;
}
using var samples=new StreamWriter(new FileStream(Path.Combine(root,"direct-pcs.jsonl"),FileMode.CreateNew),bufferSize:1048576);
using var switches=new StreamWriter(new FileStream(Path.Combine(root,"direct-scheduling.jsonl"),FileMode.CreateNew),bufferSize:1048576);
using var source=new ETWTraceEventSource(Path.Combine(root,"native.etl"));
long count=0,switchCount=0,readyCount=0;
source.Kernel.PerfInfoSample+=data=>{
    if(!tids.Contains(data.ThreadID))return;
    samples.WriteLine(JsonSerializer.Serialize(new {pid=data.ProcessID,tid=data.ThreadID,atMs=data.TimeStampRelativeMSec,qpc=data.TimeStampQPC,pc=data.InstructionPointer}));count++;
};
source.Kernel.ThreadCSwitch+=data=>{
    if(!tids.Contains(data.OldThreadID)&&!tids.Contains(data.NewThreadID))return;
    switches.WriteLine(JsonSerializer.Serialize(new {atMs=data.TimeStampRelativeMSec,qpc=data.TimeStampQPC,cpu=data.ProcessorNumber,oldTid=data.OldThreadID,newTid=data.NewThreadID,oldState=data.OldThreadState.ToString(),reason=data.OldThreadWaitReason.ToString()}));switchCount++;
};
// Codex,2026-11-08: a blocked interval and time spent ready but unscheduled require the real wake timestamp.
// This is an offline decoder of the already recorded ETL; it does not add providers or measured workload.
if(config.RootElement.TryGetProperty("readyThreads",out var readyMode)&&readyMode.GetBoolean())source.Kernel.DispatcherReadyThread+=data=>{
    if(!tids.Contains(data.AwakenedThreadID))return;
    switches.WriteLine(JsonSerializer.Serialize(new {type="ready",atMs=data.TimeStampRelativeMSec,qpc=data.TimeStampQPC,cpu=data.ProcessorNumber,tid=data.AwakenedThreadID,wakerTid=data.ThreadID,wakerPid=data.ProcessID}));readyCount++;
};
source.Process();
var summary=new {status="completed",samples=count,switches=switchCount,readyEvents=readyCount,sessionStartUtc=source.SessionStartTime.ToUniversalTime(),sessionEndUtc=source.SessionEndTime.ToUniversalTime(),eventsLost=source.EventsLost,tids};
File.WriteAllText(Path.Combine(root,"direct-decode-summary.json"),JsonSerializer.Serialize(summary,new JsonSerializerOptions{WriteIndented=true}));
Console.WriteLine(JsonSerializer.Serialize(summary));

// Read actual ETL image load/rundown records for these owned PIDs; never infer a module base from another run.
static void Inventory(string root,HashSet<int> pids) {
    using var source=new ETWTraceEventSource(Path.Combine(root,"native.etl"));
    var images=new Dictionary<int,object>();
    void Image(ImageLoadTraceData data) {
        if(!pids.Contains(data.ProcessID)||!data.FileName.EndsWith("chrome.dll",StringComparison.OrdinalIgnoreCase))return;
        images[data.ProcessID]=new {imageBase=data.ImageBase,imageEnd=data.ImageBase+(ulong)data.ImageSize,path=data.FileName};
    }
    source.Kernel.ImageLoad+=Image;source.Kernel.ImageDCStart+=Image;source.Kernel.ImageDCStop+=Image;
    source.Process();
    var result=new {images,eventsLost=source.EventsLost,sessionStartUtc=source.SessionStartTime.ToUniversalTime(),sessionEndUtc=source.SessionEndTime.ToUniversalTime()};
    File.WriteAllText(Path.Combine(root,"module-inventory.json"),JsonSerializer.Serialize(result,new JsonSerializerOptions{WriteIndented=true}));
    Console.WriteLine(JsonSerializer.Serialize(result));
}

static void DecodeStacks(string root,HashSet<int> tids,bool includeSwitches) {
    var samples=new HashSet<(int,long)>();
    foreach(var line in File.ReadLines(Path.Combine(root,"direct-pcs.jsonl"))) {
        using var item=JsonDocument.Parse(line);var value=item.RootElement;
        samples.Add((value.GetProperty("tid").GetInt32(),value.GetProperty("qpc").GetInt64()));
    }
    // Keep outgoing waits separate from sampled CPU stacks; only the explicitly owned target threads are admitted.
    if(includeSwitches)foreach(var line in File.ReadLines(Path.Combine(root,"direct-scheduling.jsonl"))) {
        using var item=JsonDocument.Parse(line);var value=item.RootElement;
        if(!value.TryGetProperty("oldTid",out var oldTid)||!tids.Contains(oldTid.GetInt32())||value.GetProperty("oldState").GetString()!="Wait")continue;
        samples.Add((oldTid.GetInt32(),value.GetProperty("qpc").GetInt64()));
    }
    using var output=new StreamWriter(new FileStream(Path.Combine(root,"direct-stack-records.jsonl"),FileMode.CreateNew),bufferSize:1048576);
    using var source=new ETWTraceEventSource(Path.Combine(root,"native.etl"));
    var pendingKeys=new HashSet<ulong>();long references=0,definitions=0,fullStacks=0;
    void Reference(StackWalkRefTraceData data,string kind) {
        if(!samples.Contains((data.ThreadID,data.EventTimeStampQPC)))return;
        pendingKeys.Add(data.StackKey);
        output.WriteLine(JsonSerializer.Serialize(new {type="ref",kind,tid=data.ThreadID,qpc=data.EventTimeStampQPC,key=data.StackKey}));references++;
    }
    void Definition(StackWalkDefTraceData data) {
        if(!pendingKeys.Remove(data.StackKey))return;
        var frames=new ulong[data.FrameCount];for(int i=0;i<frames.Length;i++)frames[i]=data.InstructionPointer(i);
        output.WriteLine(JsonSerializer.Serialize(new {type="def",key=data.StackKey,qpc=data.TimeStampQPC,frames}));definitions++;
    }
    source.Kernel.StackWalkStackKeyUser+=data=>Reference(data,"user");
    source.Kernel.StackWalkStackKeyKernel+=data=>Reference(data,"kernel");
    source.Kernel.StackWalkKeyDelete+=Definition;source.Kernel.StackWalkKeyRundown+=Definition;
    source.Kernel.StackWalkStack+=data=>{
        if(!samples.Contains((data.ThreadID,data.EventTimeStampQPC)))return;
        var frames=new ulong[data.FrameCount];for(int i=0;i<frames.Length;i++)frames[i]=data.InstructionPointer(i);
        output.WriteLine(JsonSerializer.Serialize(new {type="stack",tid=data.ThreadID,qpc=data.EventTimeStampQPC,frames}));fullStacks++;
    };
    source.Process();
    var summary=new {status="completed",selectedSamples=samples.Count,references,definitions,fullStacks,unresolvedKeys=pendingKeys.Count,eventsLost=source.EventsLost};
    File.WriteAllText(Path.Combine(root,"direct-stack-summary.json"),JsonSerializer.Serialize(summary,new JsonSerializerOptions{WriteIndented=true}));Console.WriteLine(JsonSerializer.Serialize(summary));
}
