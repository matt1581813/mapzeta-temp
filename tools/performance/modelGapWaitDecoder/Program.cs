using System.Text.Json;
using Microsoft.Diagnostics.Tracing;
using Microsoft.Diagnostics.Tracing.Parsers.Kernel;

// Offline only. The input is the previously captured ETL;no session/provider is started.
#pragma warning disable CS0618
using var configuration = JsonDocument.Parse(File.ReadAllText(args[0]));
var input = configuration.RootElement.GetProperty("etl").GetString()!;
var output = configuration.RootElement.GetProperty("output").GetString()!;
var start = configuration.RootElement.GetProperty("startQpc").GetInt64();
var end = configuration.RootElement.GetProperty("endQpc").GetInt64();
var targets = configuration.RootElement.GetProperty("tids").EnumerateArray().Select(v => v.GetInt32()).ToHashSet();
var imagePids = configuration.RootElement.GetProperty("imagePids").EnumerateArray().Select(v => v.GetInt32()).ToHashSet();
var allChromeImages = configuration.RootElement.TryGetProperty("allChromeImages", out var allImages) && allImages.GetBoolean();
var threadOwners = new Dictionary<int, HashSet<int>>();
var processes = new Dictionary<int, string>();
var processParents = new Dictionary<int, HashSet<int>>();
var gpuProcesses = new HashSet<int>();
var images = new Dictionary<(int, ulong), object>();
var cpuContext = new Dictionary<int, (int Thread, long Since)>();
var ready = new List<object>();
var switches = new List<object>();
var samples = new List<object>();
var stacks = new List<object>();
var stackReferences = new List<object>();
var stackDefinitions = new List<object>();
var pendingStackKeys = new HashSet<ulong>();
var eventCounts = new Dictionary<string, long>();
var ownershipEvents = new List<object>();
long switchCount = 0;
using var source = new ETWTraceEventSource(input);

// Keep every observed owner for a TID;do not silently resolve reuse/ambiguity from a final snapshot.
void ThreadOwner(ThreadTraceData data) {
    if (!threadOwners.TryGetValue(data.ThreadID, out var owners)) threadOwners[data.ThreadID] = owners = new();
    owners.Add(data.ProcessID);
    if (targets.Contains(data.ThreadID)) ownershipEvents.Add(new {eventName=data.EventName, qpc=data.TimeStampQPC, tid=data.ThreadID, pid=data.ProcessID});
}
void ProcessOwner(ProcessTraceData data) {
    processes[data.ProcessID] = data.ImageFileName;
    if (!processParents.TryGetValue(data.ProcessID,out var parents)) processParents[data.ProcessID]=parents=new();
    parents.Add(data.ParentID);
    // Retain only the role bit,never unrelated processes' command-line contents.
    if (data.ImageFileName.EndsWith("chrome.exe",StringComparison.OrdinalIgnoreCase) && data.CommandLine.Contains("--type=gpu-process")) gpuProcesses.Add(data.ProcessID);
}
void Image(ImageLoadTraceData data) {
    if (!imagePids.Contains(data.ProcessID) && !(allChromeImages && data.FileName.EndsWith("chrome.dll",StringComparison.OrdinalIgnoreCase))) return;
    images[(data.ProcessID, data.ImageBase)] = new {pid=data.ProcessID, imageBase=data.ImageBase, imageEnd=data.ImageBase+(ulong)data.ImageSize, path=data.FileName, qpc=data.TimeStampQPC, kind=data.EventName};
}
source.Kernel.ProcessStart += ProcessOwner;
source.Kernel.ProcessStop += ProcessOwner;
source.Kernel.ProcessDCStart += ProcessOwner;
source.Kernel.ProcessDCStop += ProcessOwner;
source.Kernel.ThreadStart += ThreadOwner;
source.Kernel.ThreadStop += ThreadOwner;
source.Kernel.ThreadDCStart += ThreadOwner;
source.Kernel.ThreadDCStop += ThreadOwner;
source.Kernel.ImageLoad += Image;
source.Kernel.ImageUnload += Image;
source.Kernel.ImageDCStart += Image;
source.Kernel.ImageDCStop += Image;

source.Kernel.ThreadCSwitch += data => {
    switchCount++;
    // Global CSwitch establishes execution context on this CPU,not the causal owner of an interrupt/DPC wakeup.
    cpuContext[data.ProcessorNumber] = (data.NewThreadID, data.TimeStampQPC);
    if (data.TimeStampQPC < start || data.TimeStampQPC > end || (!targets.Contains(data.OldThreadID) && !targets.Contains(data.NewThreadID))) return;
    switches.Add(new {qpc=data.TimeStampQPC, cpu=data.ProcessorNumber, oldTid=data.OldThreadID, newTid=data.NewThreadID, oldPid=data.OldProcessID, newPid=data.NewProcessID, state=data.OldThreadState.ToString(), reason=data.OldThreadWaitReason.ToString(), waitMode=data.OldThreadWaitMode.ToString()});
};
source.Kernel.DispatcherReadyThread += data => {
    if (!targets.Contains(data.AwakenedThreadID) || data.TimeStampQPC < start || data.TimeStampQPC > end) return;
    var context = cpuContext.GetValueOrDefault(data.ProcessorNumber, (-1, 0L));
    ready.Add(new {qpc=data.TimeStampQPC, cpu=data.ProcessorNumber, targetTid=data.AwakenedThreadID, targetPid=data.AwakenedProcessID, rawTid=data.ThreadID, rawPid=data.ProcessID,
        contextTid=context.Item1, contextSinceQpc=context.Item2, adjustReason=data.AdjustReason.ToString(), adjustIncrement=data.AdjustIncrement, flags=data.Flags.ToString(), causalWakerVerified=false});
};
source.Kernel.PerfInfoSample += data => {
    if (!targets.Contains(data.ThreadID) || data.TimeStampQPC < start || data.TimeStampQPC > end) return;
    samples.Add(new {qpc=data.TimeStampQPC, cpu=data.ProcessorNumber, tid=data.ThreadID, pid=data.ProcessID, pc=data.InstructionPointer, executingDpc=data.ExecutingDPC, executingIsr=data.ExecutingISR, nonProcess=data.NonProcess});
};
source.Kernel.StackWalkStack += data => {
    // Wake stacks may belong to a different thread;retain all stacks only inside the small configured event window.
    if (data.EventTimeStampQPC < start || data.EventTimeStampQPC > end) return;
    var frames=new ulong[data.FrameCount];for(var index=0;index<frames.Length;index++)frames[index]=data.InstructionPointer(index);
    stacks.Add(new {tid=data.ThreadID, qpc=data.EventTimeStampQPC, frames});
};
void StackReference(StackWalkRefTraceData data,string kind) {
    if (data.EventTimeStampQPC < start || data.EventTimeStampQPC > end) return;
    pendingStackKeys.Add(data.StackKey);stackReferences.Add(new {tid=data.ThreadID,qpc=data.EventTimeStampQPC,key=data.StackKey,kind});
}
void StackDefinition(StackWalkDefTraceData data) {
    if (!pendingStackKeys.Remove(data.StackKey)) return;
    var frames=new ulong[data.FrameCount];for(var index=0;index<frames.Length;index++)frames[index]=data.InstructionPointer(index);
    stackDefinitions.Add(new {key=data.StackKey,qpc=data.TimeStampQPC,frames});
}
source.Kernel.StackWalkStackKeyUser += data => StackReference(data,"user");
source.Kernel.StackWalkStackKeyKernel += data => StackReference(data,"kernel");
source.Kernel.StackWalkKeyDelete += StackDefinition;
source.Kernel.StackWalkKeyRundown += StackDefinition;
source.AllEvents += data => { var key=data.ProviderName+"/"+data.EventName;eventCounts[key]=eventCounts.GetValueOrDefault(key)+1; };
source.Process();
var result = new {status="decoded-existing-etl",input,startQpc=start,endQpc=end,eventsLost=source.EventsLost,sessionStartUtc=source.SessionStartTime.ToUniversalTime(),sessionEndUtc=source.SessionEndTime.ToUniversalTime(),
    globalSwitches=switchCount,processes,processParents=processParents.ToDictionary(item=>item.Key,item=>item.Value.ToArray()),gpuProcesses,threadOwners=threadOwners.ToDictionary(item=>item.Key,item=>item.Value.ToArray()),ownershipEvents,images=images.Values,ready,switches,samples,stacks,stackReferences,stackDefinitions,unresolvedStackKeys=pendingStackKeys.Count,eventCounts,
    limitations=new[]{"ReadyThread CPU execution context is not a proven waking call/interrupt origin.","Unknown or ambiguous thread ownership stays explicit.","No new stack/provider can be recovered if the original capture did not record it."}};
using var file=new FileStream(output,FileMode.CreateNew);
JsonSerializer.Serialize(file,result,new JsonSerializerOptions{WriteIndented=true});
Console.WriteLine(JsonSerializer.Serialize(new {status=result.status,result.eventsLost,processes=processes.Count,threads=threadOwners.Count,images=images.Count,ready=ready.Count,samples=samples.Count,stacks=stacks.Count,result.globalSwitches}));
