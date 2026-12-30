using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class TestCommand {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetLongPathNameW(string input, StringBuilder output, uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetShortPathNameW(string input, StringBuilder output, uint size);

    static void Inspect(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args[0] == "memory") {
            var rows = new List<string>();
            for (int n = 1; n < args.Length; n++) {
                using (var process = Process.GetProcessById(int.Parse(args[n]))) {
                    rows.Add("{\"Id\":" + process.Id + ",\"WorkingSet64\":" + process.WorkingSet64 +
                             ",\"PrivateMemorySize64\":" + process.PrivateMemorySize64 + "}");
                }
            }
            Console.Write("[" + string.Join(",", rows) + "]");
            return;
        }
        var path = new StringBuilder(32768);
        uint count = args[0] == "Long"
            ? GetLongPathNameW(args[1], path, (uint)path.Capacity)
            : GetShortPathNameW(args[1], path, (uint)path.Capacity);
        if (count == 0 || count >= path.Capacity) throw new Win32Exception();
        Console.Write(path.ToString());
    }

    static int Main(string[] args) {
        if (args[0] == "Long" || args[0] == "Short" || args[0] == "memory") {
            try { Inspect(args); return 0; }
            catch (Exception failure) {
                Console.Error.WriteLine(string.Join(" ", args) + ": " + failure);
                return 1;
            }
        }
        bool compiler = args[0] == "compiler";
        string id = args[1];
        string marker = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, id);
        try {
            // Preserve the exact quoting chosen by libuv, especially cmd /s /c and PowerShell -Command.
            string delimiter = " " + id + " ";
            int offset = Environment.CommandLine.IndexOf(delimiter, StringComparison.Ordinal);
            if (offset < 0) throw new ArgumentException("Missing command boundary");
            string command = Environment.CommandLine.Substring(offset + delimiter.Length);
            using (var job = new TestJob()) {
                if (File.Exists(marker)) throw new OperationCanceledException("Command cancelled before startup");
                job.Start(Path.IsPathRooted(args[2]) ? args[2] : null, command, IntPtr.Zero, new TestJob.StartupInfo {
                    input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
                });
                while (!job.Exited.WaitOne(50)) {
                    if (!File.Exists(marker)) continue;
                    string active = job.Describe();
                    job.Stop();
                    throw new OperationCanceledException("Active test processes: " + active);
                }
                string remaining = job.RemainingAfterExit();
                if (remaining.Length > 0) {
                    job.Stop();
                    // Build tools can own resident workers. Record them only after the job is empty.
                    if (!compiler) throw new InvalidOperationException("A test descendant survived its parent: " + remaining);
                    File.WriteAllText(marker + ".workers", remaining, new UTF8Encoding(false));
                }
                return job.ExitCode;
            }
        } catch (Exception error) {
            var system = error as Win32Exception;
            File.WriteAllText(marker + ".error", (system == null ? 0 : system.NativeErrorCode) + "\n" + error, new UTF8Encoding(false));
            return 1;
        }
    }
}
