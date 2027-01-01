using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

if (args is ["--cleanup-previous"])
{
    LauncherUpdate.RemovePrevious(Environment.ProcessPath!, retries: 50);
    return 0;
}

Console.OutputEncoding = new UTF8Encoding(false);
var interactive = !Console.IsInputRedirected && !Console.IsOutputRedirected;
var cleanupOnExit = false;
var pause = interactive && (args.Length == 0 || (OperatingSystem.IsWindows() && GetConsoleProcessList(new uint[2], 2) == 1));
var debugSession = $"launcher-{DateTime.UtcNow:yyyyMMdd-HHmmss}-{Environment.ProcessId}.log";
using var catalogStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("launcher-messages.json")!;
using var catalog = JsonDocument.Parse(catalogStream);
var messages = catalog.RootElement.GetProperty("messages");
var language = LauncherLanguage(catalog.RootElement.GetProperty("languages"));
string Text(string key) => messages.GetProperty(key).GetProperty(language).GetString()!;

try
{
    WriteLauncherDebug(debugSession, "exe.start", Environment.Version.ToString());
    using var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("launcher.zip");
    string directory;
    if (payload is not null)
    {
        var manual = args is ["--update"];
        var justUpdated = Environment.GetEnvironmentVariable("DLCR_UPDATED_TO") == LauncherUpdate.VersionTag;
        Environment.SetEnvironmentVariable("DLCR_UPDATED_TO", null);
        if (justUpdated) cleanupOnExit = true;
        else LauncherUpdate.RemovePrevious(Environment.ProcessPath!);
        if (manual || (interactive && args.Length == 0 && !justUpdated && LauncherUpdate.Enabled()))
        {
            var result = await CheckForUpdatesAsync(manual, !manual, Text, debugSession);
            if (manual || result == LauncherUpdate.Result.Installed)
            {
                cleanupOnExit = manual && result == LauncherUpdate.Result.Installed;
                pause = false;
                return result == LauncherUpdate.Result.Failed ? 1 : 0;
            }
        }
        directory = ExtractLauncher(payload, interactive, debugSession, Text("nativePreparing"));
    }
    else
    {
        DirectoryInfo? project = new(AppContext.BaseDirectory);
        while (project is not null && !File.Exists(Path.Combine(project.FullName, "tools", "play.ts")))
            project = project.Parent;
        if (project is null) return await GuestJoin.RunAsync(args);
        directory = project.FullName;
    }
    WriteLauncherDebug(debugSession, "exe.payload-ready", directory);
    var status = await RunProjectLauncherAsync(directory, args, payload is not null, debugSession);
    // The menu exits first, so an update never replaces an active game session.
    while (status == 42 && interactive && payload is not null)
    {
        if (await CheckForUpdatesAsync(true, true, Text, debugSession) == LauncherUpdate.Result.Installed)
        {
            pause = false;
            return 0;
        }
        Console.WriteLine(Text("updateReturn"));
        Console.ReadKey(true);
        status = await RunProjectLauncherAsync(directory, args, true, debugSession);
    }
    WriteLauncherDebug(debugSession, "exe.exit", status.ToString(CultureInfo.InvariantCulture));
    if (status == 0 && args.Length == 0) pause = false;
    if (status != 0 && interactive)
        Console.Error.WriteLine(Text("nativeExitStatus").Replace("{value}", status.ToString(CultureInfo.InvariantCulture)));
    return status;
}
catch (Exception error)
{
    WriteLauncherDebug(debugSession, "exe.failed", error.ToString());
    Console.Error.WriteLine(error switch
    {
        LauncherFailure => error.Message,
        Win32Exception { NativeErrorCode: 2 } => "[DLCR002] " + Text("nativeNodeRequired"),
        HttpRequestException => "[DLCR203] " + Text("nativeRelayError"),
        TaskCanceledException => "[DLCR203] " + Text("nativeRelayTimeout"),
        JsonException => "[DLCR205] " + Text("relayInvalidResponse"),
        _ => $"[DLCR999] {error.Message.ReplaceLineEndings(" ")}",
    });
    return 1;
}

finally
{
    if (pause)
    {
        Console.Write("\n" + Text("nativeExitPrompt"));
        while (Console.ReadKey(true).Key != ConsoleKey.Enter) { }
    }
    if (cleanupOnExit) LauncherUpdate.ScheduleCleanup();
}

[DllImport("kernel32.dll")]
static extern uint GetConsoleProcessList([Out] uint[] ids, uint count);

static async Task<LauncherUpdate.Result> CheckForUpdatesAsync(bool manual, bool restart,
    Func<string, string> text, string session)
{
    Console.WriteLine(text("updateChecking"));
    try
    {
        var result = await LauncherUpdate.RunAsync(restart, version =>
            Console.WriteLine(text("updateInstalling").Replace("{value}", version)));
        if (manual && result == LauncherUpdate.Result.Current) Console.WriteLine(text("updateCurrent"));
        if (!restart && result == LauncherUpdate.Result.Installed) Console.WriteLine(text("updateInstalled"));
        return result;
    }
    catch (Exception error)
    {
        WriteLauncherDebug(session, "update.failed", error.ToString());
        var limited = error is HttpRequestException { StatusCode: System.Net.HttpStatusCode.Forbidden or System.Net.HttpStatusCode.TooManyRequests };
        Console.Error.WriteLine(text(limited ? "updateLimited" : "updateFailed"));
        if (!manual) await Task.Delay(1000);
        return LauncherUpdate.Result.Failed;
    }
}

static string LauncherLanguage(JsonElement languages)
{
    var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    try
    {
        var stored = File.ReadAllText(Path.Combine(local, "ChaosRoll", "launcher-language.txt")).Trim();
        if (languages.TryGetProperty(stored, out _)) return stored;
    }
    catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    return "en";
}

static void WriteLauncherDebug(string session, string stage, string detail)
{
    try
    {
        var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var root = Path.Combine(local, "ChaosRoll");
        var preference = Path.Combine(root, "launcher-debug.txt");
        if (!File.Exists(preference) || File.ReadAllText(preference).Trim() != "on") return;
        var directory = Directory.CreateDirectory(Path.Combine(root, "logs"));
        var redacted = Regex.Replace(detail, @"\b(?:[a-f0-9]{64}|[a-f0-9]{24})\b", "[redacted]", RegexOptions.IgnoreCase);
        redacted = Regex.Replace(redacted, @"\b7656119\d{10}\b", "[steam-id]");
        redacted = Regex.Replace(redacted, @"\b(?:\d{1,3}\.){3}\d{1,3}\b", "[ip]");
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (home.Length > 0) redacted = redacted.Replace(home, "[home]", StringComparison.OrdinalIgnoreCase);
        File.AppendAllText(Path.Combine(directory.FullName, session),
            $"{DateTime.UtcNow:O} {stage} {{\"detail\":\"{JsonEncodedText.Encode(redacted)}\"}}\n");
    }
    catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
}

static string ExtractLauncher(Stream payload, bool interactive, string debugSession, string preparing)
{
    var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    var root = Path.Combine(local, "ChaosRoll", "launcher");
    var directory = Path.Combine(root, Convert.ToHexString(SHA256.HashData(payload))[..20]);
    if (Directory.Exists(directory)) return directory;
    if (interactive) Console.WriteLine("  Chaos Roll   ·   " + preparing);
    Directory.CreateDirectory(root);
    var staging = Directory.CreateDirectory(Path.Combine(root, "unpack-" + Guid.NewGuid().ToString("N")));
    try
    {
        payload.Position = 0;
        ZipFile.ExtractToDirectory(payload, staging.FullName);
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                Directory.Move(staging.FullName, directory);
                break;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                if (Directory.Exists(directory)) break;
                if (attempt == 8) throw;
                WriteLauncherDebug(debugSession, "exe.unpack-retry", error.Message);
                Thread.Sleep(250);
            }
        }
        return directory;
    }
    finally
    {
        try { if (Directory.Exists(staging.FullName)) Directory.Delete(staging.FullName, true); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            WriteLauncherDebug(debugSession, "exe.unpack-cleanup-failed", error.Message);
        }
    }
}

static async Task<int> RunProjectLauncherAsync(string directory, string[] arguments, bool portable, string debugSession)
{
    var cleanupRequest = Path.Combine(Path.GetTempPath(), $"chaos-roll-cleanup-request-{Guid.NewGuid():N}.json");
    var start = new ProcessStartInfo(portable ? Path.Combine(directory, "node.exe") : "node.exe")
    {
        WorkingDirectory = directory,
        UseShellExecute = false,
    };
    if (portable) start.Environment["DLCR_PORTABLE"] = "1";
    start.Environment["DLCR_LAUNCHER_PARENT_PID"] = Environment.ProcessId.ToString(CultureInfo.InvariantCulture);
    start.Environment["DLCR_DEBUG_SESSION"] = debugSession;
    start.Environment["DLCR_CLEANUP_REQUEST"] = cleanupRequest;
    start.ArgumentList.Add("tools/play.ts");
    foreach (var argument in arguments) start.ArgumentList.Add(argument);

    ConsoleCancelEventHandler keepWindow = (_, cancel) => cancel.Cancel = true;
    Console.CancelKeyPress += keepWindow;
    try
    {
        int status;
        using (var launcher = Process.Start(start) ?? throw new IOException("Could not start Node.js."))
        {
            await launcher.WaitForExitAsync();
            status = launcher.ExitCode;
        }
        if (status != 0 || !File.Exists(cleanupRequest)) return status;
        var plan = await File.ReadAllTextAsync(cleanupRequest);
        return await RemoveLauncherDataAsync(plan);
    }
    finally
    {
        Console.CancelKeyPress -= keepWindow;
        File.Delete(cleanupRequest);
    }
}

static async Task<int> RemoveLauncherDataAsync(string plan)
{
    using var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("cleanup.ps1") ??
        throw new IOException("Missing launcher cleanup script.");
    using var reader = new StreamReader(resource);
    var powerShell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
    var start = new ProcessStartInfo(powerShell) { UseShellExecute = false, CreateNoWindow = true };
    start.Environment["DLCR_CLEANUP_PLAN"] = plan;
    foreach (var argument in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Convert.ToBase64String(Encoding.Unicode.GetBytes(await reader.ReadToEndAsync())) })
        start.ArgumentList.Add(argument);
    using var cleanup = Process.Start(start) ?? throw new IOException("Could not start launcher cleanup.");
    await cleanup.WaitForExitAsync();
    return cleanup.ExitCode;
}

internal sealed class LauncherFailure(string code, string message) : InvalidOperationException($"[{code}] {message}");
