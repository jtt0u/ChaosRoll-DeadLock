import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'

export const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

export function powershellCommand(script: string) {
  const command = "$ProgressPreference = 'SilentlyContinue'\n" + script
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')]
}

const serverJob = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public static class DeadworksJob
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFile(string file, uint access, int share, IntPtr security, int disposition, int flags, IntPtr template);
    [DllImport("kernel32.dll")]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll")]
    private static extern bool SetStdHandle(int id, IntPtr handle);

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint KillOnJobClose = 0x2000;

    public static int Run(string binary, string arguments, string directory)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());

        var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = KillOnJobClose } };
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))) ||
            !AssignProcessToJobObject(job, GetCurrentProcess()))
        {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }

        // Keep the non-inheritable handle open until this helper exits. Deadworks
        // inherits job membership before any of its code runs.
        var ownerPipe = Console.OpenStandardInput();
        var owner = new Thread(() =>
        {
            try { ownerPipe.ReadByte(); }
            finally { Environment.Exit(0); }
        }) { IsBackground = true };
        owner.Start();

        // Source polls console input every tick. A pipe (even a closed one)
        // makes GetNumberOfConsoleInputEvents fail and floods the server log.
        // Share this hidden helper's console, keeping the lifetime pipe private.
        const int stdin = -10;
        var original = GetStdHandle(stdin);
        var input = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        bool haveConsole = input != new IntPtr(-1) && SetHandleInformation(input, 1, 1) && SetStdHandle(stdin, input);
        var start = new ProcessStartInfo(binary, arguments)
        {
            UseShellExecute = false,
            CreateNoWindow = !haveConsole,
            RedirectStandardInput = !haveConsole,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = directory
        };
        Process child;
        try { child = Process.Start(start); }
        finally
        {
            if (haveConsole) SetStdHandle(stdin, original);
            if (input != new IntPtr(-1)) CloseHandle(input);
        }
        using (var server = child)
        {
            if (!haveConsole) server.StandardInput.Close();
            var output = server.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
            var errors = server.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
            server.WaitForExit();
            Task.WaitAll(output, errors);
            return server.ExitCode;
        }
    }
}
'@
exit ([DeadworksJob]::Run($env:DLCR_JOB_BINARY, $env:DLCR_JOB_ARGUMENTS, $env:DLCR_JOB_DIRECTORY))
`

function quoteArgument(argument: string) {
  return '"' + argument.replace(/(\\*)"/g, (_, slashes: string) => slashes.repeat(2) + '\\"')
    .replace(/\\+$/, slashes => slashes.repeat(2)) + '"'
}

export function spawnServer(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(powershell, powershellCommand(serverJob), {
    cwd: dirname(binary), windowsHide: true,
    env: { ...env, DLCR_JOB_BINARY: binary, DLCR_JOB_ARGUMENTS: args.map(quoteArgument).join(' '), DLCR_JOB_DIRECTORY: dirname(binary) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})
  return child
}
