using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class TestCommand {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);

    static int Main(string[] args) {
        string id = args[0];
        string marker = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, id);
        try {
            // Preserve the exact quoting chosen by libuv, especially cmd /s /c and PowerShell -Command.
            string delimiter = " " + id + " ";
            int offset = Environment.CommandLine.IndexOf(delimiter, StringComparison.Ordinal);
            if (offset < 0) throw new ArgumentException("Missing command boundary");
            string command = Environment.CommandLine.Substring(offset + delimiter.Length);
            using (var job = new TestJob()) {
                if (File.Exists(marker)) throw new OperationCanceledException("Command cancelled before startup");
                job.Start(Path.IsPathRooted(args[1]) ? args[1] : null, command, IntPtr.Zero, new TestJob.StartupInfo {
                    input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
                });
                while (!job.Exited.WaitOne(50)) {
                    if (!File.Exists(marker)) continue;
                    string active = job.Describe();
                    job.Stop();
                    throw new OperationCanceledException("Active test processes: " + active);
                }
                string remaining = job.Describe();
                if (remaining.Length > 0) {
                    job.Stop();
                    throw new InvalidOperationException("A test descendant survived its parent: " + remaining);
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
