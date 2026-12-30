using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Management;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class ProcessSampler {
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();

    sealed class Target {
        internal int id, parent;
        internal string kind;
        internal DateTime created;
        internal Process process;
        internal double cpu;
    }

    static void Discover(int pid, Dictionary<int, Target> owned) {
        var snapshot = new List<Target>();
        int observer;
        using (var self = Process.GetCurrentProcess()) observer = self.Id;
        using (var query = new ManagementObjectSearcher("SELECT ProcessId,ParentProcessId,CreationDate,CommandLine FROM Win32_Process"))
        using (var processes = query.Get()) {
            foreach (ManagementObject row in processes) using (row) {
                int id = Convert.ToInt32(row["ProcessId"]);
                if (id == observer || row["CreationDate"] == null) continue;
                var match = Regex.Match(Convert.ToString(row["CommandLine"]), @"--type=([^\s""]+)");
                snapshot.Add(new Target {
                    id = id, parent = Convert.ToInt32(row["ParentProcessId"]),
                    created = ManagementDateTimeConverter.ToDateTime((string)row["CreationDate"]),
                    kind = id == pid ? "native" : match.Success ? match.Groups[1].Value : "browser"
                });
            }
        }
        int count;
        do {
            count = owned.Count;
            foreach (var entry in snapshot) {
                Target parent;
                if (owned.ContainsKey(entry.id)) continue;
                if (entry.id != pid && (!owned.TryGetValue(entry.parent, out parent) || parent.created > entry.created)) continue;
                try {
                    entry.process = Process.GetProcessById(entry.id);
                    // Keep a handle for the whole sample. A reused process ID must never change the measured application.
                    if (entry.process.Handle != IntPtr.Zero && !entry.process.HasExited) owned.Add(entry.id, entry);
                    else entry.process.Dispose();
                } catch (ArgumentException) {
                    if (entry.process != null) entry.process.Dispose();
                }
            }
        } while (count != owned.Count);
        if (!owned.ContainsKey(pid)) throw new InvalidOperationException("Sample target " + pid + " exited before discovery");
    }

    static void Sample(Dictionary<int, Target> owned, int pid, string phase, Stopwatch clock) {
        double cpu = 0, nativeCpu = 0;
        long working = 0, memory = 0, nativeMemory = 0;
        var parts = new List<object>();
        foreach (var entry in owned.Values) {
            var process = entry.process;
            process.Refresh();
            long current = 0;
            if (!process.HasExited) {
                entry.cpu = process.TotalProcessorTime.TotalMilliseconds;
                current = process.PrivateMemorySize64;
                working += process.WorkingSet64;
            } else if (entry.id == pid) {
                throw new InvalidOperationException("Sample target " + pid + " exited during " + phase);
            }
            // CPU is cumulative across renderer exits. Released memory must disappear immediately.
            cpu += entry.cpu;
            memory += current;
            parts.Add(new { pid = entry.id, cpuMs = entry.cpu, privateBytes = current });
            if (entry.id == pid) { nativeMemory = current; nativeCpu = entry.cpu; }
        }
        Console.WriteLine(json.Serialize(new {
            kind = "sample", phase, ms = clock.Elapsed.TotalMilliseconds, cpuMs = cpu, workingBytes = working,
            privateBytes = memory, nativeCpuMs = nativeCpu, nativePrivateBytes = nativeMemory, processes = parts
        }));
    }

    static Task<string> Read() { return Task.Run(() => Console.ReadLine()); }

    public static int Run(int pid) {
        var owned = new Dictionary<int, Target>();
        try {
            Discover(pid, owned);
            Console.WriteLine(json.Serialize(new {
                kind = "ready", pids = owned.Keys.ToArray(), logicalProcessors = Environment.ProcessorCount,
                processes = owned.Values.Select(p => new { pid = p.id, kind = p.kind }).ToArray()
            }));
            var clock = Stopwatch.StartNew();
            var phase = "ready";
            var input = Read();
            for (;;) {
                Sample(owned, pid, phase, clock);
                if (!input.Wait(200)) continue;
                string next = input.Result;
                if (next == null || next == "stop") return 0;
                // Finish the old interval before acknowledging the switch with a new sample.
                Sample(owned, pid, phase, clock);
                phase = next;
                input = Read();
            }
        } finally {
            foreach (var entry in owned.Values) entry.process.Dispose();
        }
    }
}
