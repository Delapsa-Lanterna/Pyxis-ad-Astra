using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// A process may close its own pipes or exit while a descendant still owns a test directory.
// Keep ownership in the kernel from the first instruction of the child until the last exit.
internal sealed class TestJob : IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct StartupInfo {
        public int size;
        public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedBytes;
        public IntPtr reservedData, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }

    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint active;
        public UIntPtr affinity;
        public uint priority, schedule;
        public ulong reads, writes, other, readBytes, writtenBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits data, int length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int length, IntPtr written);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int exitCode);
    [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcessAsUserW(IntPtr token, string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);

    readonly IntPtr job;
    internal readonly EventWaitHandle Exited = new EventWaitHandle(false, EventResetMode.ManualReset);
    internal uint Id { get; private set; }

    internal TestJob() {
        job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new Limits { flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits)))) {
            var failure = new Win32Exception();
            Dispose();
            throw failure;
        }
    }

    internal void Start(string executable, string command, IntPtr token, StartupInfo startup) {
        startup.size = Marshal.SizeOf(typeof(StartupInfo));
        startup.flags = 0x100; // STARTF_USESTDHANDLES
        ProcessInfo info;
        const uint suspended = 0x4, noWindow = 0x08000000;
        if (!CreateProcessAsUserW(token, executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
            suspended | noWindow, IntPtr.Zero, null, ref startup, out info)) throw new Win32Exception();
        Exited.SafeWaitHandle = new SafeWaitHandle(info.process, true);
        Id = info.pid;
        try {
            if (!AssignProcessToJobObject(job, info.process) || ResumeThread(info.thread) == uint.MaxValue) {
                var failure = new Win32Exception();
                if (!TerminateProcess(info.process, 1)) throw new AggregateException(failure, new Win32Exception());
                Exited.WaitOne(5000);
                throw failure;
            }
        } finally { CloseHandle(info.thread); }
    }

    internal int ExitCode {
        get {
            int code;
            if (!GetExitCodeProcess(Exited.SafeWaitHandle.DangerousGetHandle(), out code)) throw new Win32Exception();
            return code;
        }
    }

    int[] Members() {
        // JobObjectBasicProcessIdList contains two DWORDs followed by an array of pointer-sized IDs.
        for (int capacity = 16; ; capacity = checked(capacity * 2)) {
            int bytes = 8 + capacity * IntPtr.Size;
            var buffer = Marshal.AllocHGlobal(bytes);
            try {
                if (!QueryInformationJobObject(job, 3, buffer, bytes, IntPtr.Zero)) {
                    if (Marshal.GetLastWin32Error() == 234) continue;
                    throw new Win32Exception();
                }
                var ids = new int[Marshal.ReadInt32(buffer, 4)];
                for (int i = 0; i < ids.Length; i++) ids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt32();
                return ids;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    internal string Describe() {
        var names = new List<string>();
        foreach (var id in Members()) {
            // A signalled process can still appear in the job's accounting snapshot.
            if (id == Id && Exited.WaitOne(0)) continue;
            string name;
            try {
                using (var process = Process.GetProcessById(id)) {
                    if (process.HasExited) continue;
                    name = process.ProcessName + ".exe";
                }
            }
            catch (ArgumentException) { continue; }
            catch (InvalidOperationException) { continue; }
            names.Add(name + "[" + id + "]");
        }
        return string.Join(", ", names);
    }

    internal void Stop() {
        if (Members().Length == 0) return;
        if (!TerminateJobObject(job, 1)) throw new Win32Exception();
        var watch = Stopwatch.StartNew();
        while (Members().Length != 0) {
            if (watch.ElapsedMilliseconds >= 5000) throw new TimeoutException("Test processes still running: " + Describe());
            Thread.Sleep(10);
        }
    }

    public void Dispose() {
        CloseHandle(job);
        Exited.Dispose();
    }
}
