using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Text;
using System.IO;
using System.Web.Script.Serialization;

public static class DesktopHost {
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int size; public IntPtr descriptor; public int inherit; }
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, ref SecurityAttributes security);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SaferCreateLevel(uint scope, uint level, uint flags, out IntPtr handle, IntPtr reserved);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SaferComputeTokenFromLevel(IntPtr level, IntPtr input, out IntPtr token, uint flags, IntPtr reserved);
    [DllImport("advapi32.dll")] static extern bool SaferCloseLevel(IntPtr level);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("user32.dll")] static extern bool EnumDesktopWindows(IntPtr desktop, WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);

    public static void VerifyReleased(string name) {
        // Verify the released owner's windows; Windows may retain an empty desktop object.
        var release = Stopwatch.StartNew();
        IntPtr remaining;
        while ((remaining = OpenDesktopW(name, 0, false, 0x41)) != IntPtr.Zero) {
            bool windows = false;
            EnumDesktopWindows(remaining, (window, data) => { windows = true; return true; }, IntPtr.Zero);
            CloseDesktop(remaining);
            if (!windows) break;
            if (release.Elapsed.TotalSeconds > 10) throw new TimeoutException("Native desktop still owns windows: " + name);
            Thread.Sleep(100);
        }
        Console.WriteLine("DESKTOP_RELEASED " + name);
    }

    static readonly Stopwatch clock = Stopwatch.StartNew();
    static string stage;

    static void Stage(string next) {
        stage = next;
        Console.WriteLine("DESKTOP_STAGE " + next + " " + clock.ElapsedMilliseconds);
    }

    static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args[0] == "sample") {
                stage = "sample target " + args[1];
                return ProcessSampler.Run(int.Parse(args[1]));
            }
            if (args[0] == "verify") { VerifyReleased(args[1]); return 0; }
            if (args[0] == "probe") {
                var result = DesktopProbe.Run(args[2] == "foreign-timer", args[1] == "user");
                File.WriteAllText(args[3], new JavaScriptSerializer().Serialize(result), new UTF8Encoding(false));
                return 0;
            }
            if (args[0] != "run") throw new ArgumentException("Expected run, probe or verify");
            string executable = args[3];
            // The probe uses this same private image. The real application has no test arguments.
            string command = "\"" + executable + "\"";
            if (args.Length > 4) command += " probe " + args[1] + " " + args[4] + " \"" + args[5] + "\"";
            Stage("desktop");
            return Run(executable, args[2], command, args[1] == "isolated");
        } catch (Exception error) {
            Console.Error.WriteLine("Desktop host failed during " + stage + ": " + error);
            return 1;
        }
    }

    static int Run(string executable, string log, string command, bool isolatedDesktop) {
        string name = isolatedDesktop ? "PyxisTesting-" + Guid.NewGuid().ToString("N") : "";
        IntPtr desktop = IntPtr.Zero;
        if (isolatedDesktop) {
            IntPtr descriptor;
            uint descriptorSize;
            string sid = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:(A;;GA;;;" + sid + ")(A;;GA;;;RC)(A;;GA;;;AC)S:(ML;;NW;;;LW)", 1, out descriptor, out descriptorSize)) throw new Win32Exception();
            var security = new SecurityAttributes { size = Marshal.SizeOf(typeof(SecurityAttributes)), descriptor = descriptor, inherit = 1 };
            try { desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, ref security); }
            finally { LocalFree(descriptor); }
            if (desktop == IntPtr.Zero) throw new Win32Exception();
        }
        IntPtr input = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (input == new IntPtr(-1)) { if (isolatedDesktop) CloseDesktop(desktop); throw new Win32Exception(); }
        IntPtr output = CreateFileW(log, 0x40000000, 3, IntPtr.Zero, 1, 0, IntPtr.Zero);
        if (output == new IntPtr(-1)) { TestJob.CloseHandle(input); if (isolatedDesktop) CloseDesktop(desktop); throw new Win32Exception(); }
        try {
            if (!SetHandleInformation(input, 1, 1)) throw new Win32Exception();
            if (!SetHandleInformation(output, 1, 1)) throw new Win32Exception();
            if (isolatedDesktop && !SetHandleInformation(desktop, 1, 1)) throw new Win32Exception();
            Stage("token");
            var startup = new TestJob.StartupInfo {
                desktop = isolatedDesktop ? "winsta0\\" + name : null,
                input = input, output = output, error = output
            };
            using (var app = new TestJob()) {
                IntPtr level, token = IntPtr.Zero;
                if (!SaferCreateLevel(1, 0x20000, 1, out level, IntPtr.Zero)) throw new Win32Exception();
                try {
                    if (!SaferComputeTokenFromLevel(level, IntPtr.Zero, out token, 0, IntPtr.Zero)) throw new Win32Exception();
                    Stage("create-process");
                    app.Start(executable, command, token, startup);
                } finally { TestJob.CloseHandle(token); SaferCloseLevel(level); }
                Console.WriteLine("DESKTOP_START {\"name\":\"" + name + "\",\"pid\":" + app.Id + "}");
                Stage("running");
                WaitForClose(app, desktop);
                int code = app.ExitCode;
                Stage("release");
                app.Stop();
                return code;
            }
        } finally {
            TestJob.CloseHandle(input);
            TestJob.CloseHandle(output);
            if (isolatedDesktop && !CloseDesktop(desktop)) throw new Win32Exception();
        }
    }

    static void WaitForClose(TestJob app, IntPtr desktop) {
        // EOF also closes the owned application if the driver goes away.
        var request = new ManualResetEvent(false);
        ThreadPool.QueueUserWorkItem(delegate { Console.In.ReadLine(); request.Set(); });
        if (WaitHandle.WaitAny(new WaitHandle[] { app.Exited, request }) == 0) return;
        Stage("window-close");
        var closing = Stopwatch.StartNew();
        WindowCallback close = delegate(IntPtr window, IntPtr data) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner == app.Id) PostMessageW(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
            return true;
        };
        // An early close must reach windows created after the request as well.
        do {
            EnumDesktopWindows(desktop, close, IntPtr.Zero);
            if (closing.ElapsedMilliseconds >= 10000) {
                string active = app.Describe();
                app.Stop();
                throw new TimeoutException("Native window did not close: " + active);
            }
        } while (!app.Exited.WaitOne(50));
    }
}
