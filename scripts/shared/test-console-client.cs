using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

internal static class ConsoleClient {
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint processId);

    // Hold only a fixture's hidden console. Keep the output pipe open after the original client exits.
    static int Main(string[] args) {
        try {
            if (args[0] == "worker") {
                Console.WriteLine("worker");
                Thread.Sleep(2500);
                return 0;
            }
            using (var target = Process.GetProcessById(int.Parse(args[0]))) {
                if (!FreeConsole() || !AttachConsole((uint)target.Id)) throw new Win32Exception();
                try {
                    Console.WriteLine("attached");
                    if (!target.WaitForExit(10000)) throw new TimeoutException("Client did not exit");
                    Thread.Sleep(args[1] == "hold" ? 30000 : 350);
                } finally {
                    if (!FreeConsole()) throw new Win32Exception();
                }
                Console.WriteLine("released");
                return 0;
            }
        } catch (Exception failure) {
            Console.Error.WriteLine(failure);
            return 1;
        }
    }
}
