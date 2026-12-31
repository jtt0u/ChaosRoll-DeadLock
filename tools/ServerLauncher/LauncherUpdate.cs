using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

internal static class LauncherUpdate
{
    internal enum Result { Current, Installed, Failed }
    internal sealed record Asset(string Tag, string Url, long Size, string Digest);
    const string Repo = "jtt0u/deadlock-chaos-roll-releases";
    const string Name = "ChaosRollServer.exe";
    const string Api = "https://api.github.com/repos/" + Repo + "/releases/latest";
    internal static readonly string VersionTag = "v" + Assembly.GetExecutingAssembly().GetName().Version!.ToString(3);

    internal static bool Enabled()
    {
        var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var path = Path.Combine(local, "ChaosRoll", "launcher-auto-update.txt");
        try { return File.ReadAllText(path).Trim() == "on"; }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }

    internal static Asset? SelectAsset(JsonElement release, Version current)
    {
        if (release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean()) return null;
        var tag = release.GetProperty("tag_name").GetString();
        if (tag is not ['v', ..] || !Version.TryParse(tag[1..], out var version) ||
            version.Build < 0 || version.Revision >= 0 || tag != "v" + version || version <= current) return null;

        var asset = release.GetProperty("assets").EnumerateArray().Single(item => item.GetProperty("name").GetString() == Name);
        var url = $"https://github.com/{Repo}/releases/download/{tag}/{Name}";
        var size = asset.GetProperty("size").GetInt64();
        var digest = asset.GetProperty("digest").GetString();
        if (asset.GetProperty("browser_download_url").GetString() != url ||
            asset.GetProperty("state").GetString() != "uploaded" || size is <= 0 or > 256 * 1024 * 1024 ||
            digest is not { Length: 71 } || !digest.StartsWith("sha256:", StringComparison.Ordinal) ||
            !digest[7..].All(char.IsAsciiHexDigit)) throw new InvalidDataException("Invalid launcher release");
        return new Asset(tag, url, size, digest[7..]);
    }

    internal static async Task<Result> RunAsync(bool restart, Action<string> announce)
    {
        var exe = Environment.ProcessPath!;
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
        {
            MaxResponseContentBufferSize = 1024 * 1024
        };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("ChaosRoll/" + VersionTag[1..]);
        using var check = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var metadata = JsonDocument.Parse(await http.GetByteArrayAsync(Api, check.Token));
        var release = SelectAsset(metadata.RootElement, Version.Parse(VersionTag[1..]));
        if (release is null) return Result.Current;

        // Only one process may update this copy. Recheck the file in case another instance won.
        using var gate = new FileStream(exe + ".update-lock", FileMode.CreateNew, FileAccess.Write,
            FileShare.None, 1, FileOptions.DeleteOnClose);
        if (File.GetAttributes(exe).HasFlag(FileAttributes.ReparsePoint) ||
            FileVersionInfo.GetVersionInfo(exe).ProductVersion != VersionTag[1..])
            throw new IOException("Launcher changed during update");

        announce(release.Tag);
        var staged = exe + "." + Guid.NewGuid().ToString("N") + ".exe";
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try
        {
            await DownloadAsync(http, release, staged, timeout.Token);
            using var launched = Install(exe, staged, release, restart);
            if (launched is not null)
            {
                // Keep the terminal attached to the new menu until it closes.
                gate.Dispose();
                ConsoleCancelEventHandler keepWindow = (_, cancel) => cancel.Cancel = true;
                Console.CancelKeyPress += keepWindow;
                try { await launched.WaitForExitAsync(); }
                finally { Console.CancelKeyPress -= keepWindow; }
            }
            return Result.Installed;
        }
        finally
        {
            try { File.Delete(staged); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    static async Task DownloadAsync(HttpClient client, Asset asset, string staged, CancellationToken token)
    {
        var url = new Uri(asset.Url);
        for (var redirects = 0; redirects < 4; redirects++)
        {
            using var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token);
            if ((int)response.StatusCode is 301 or 302 or 303 or 307 or 308)
            {
                var next = response.Headers.Location;
                if (next is not { IsAbsoluteUri: true, Scheme: "https", IsDefaultPort: true, UserInfo: "",
                    Host: "release-assets.githubusercontent.com" or "objects.githubusercontent.com" })
                    throw new InvalidDataException("Unexpected release redirect");
                url = next;
                continue;
            }
            response.EnsureSuccessStatusCode();
            await using var input = await response.Content.ReadAsStreamAsync(token);
            await using var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
            var buffer = new byte[81920];
            int count;
            while ((count = await input.ReadAsync(buffer, token)) > 0)
            {
                if (output.Position + count > asset.Size) throw new InvalidDataException("Oversized download");
                await output.WriteAsync(buffer.AsMemory(0, count), token);
            }
            return;
        }
        throw new InvalidDataException("Too many redirects");
    }

    static void VerifyHash(Stream file, Asset asset)
    {
        if (file.Length != asset.Size || !Convert.ToHexString(SHA256.HashData(file)).Equals(asset.Digest, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Launcher checksum mismatch");
    }

    internal static Process? Install(string exe, string staged, Asset asset, bool restart)
    {
        // Keep the previous executable beside the launcher for manual recovery.
        var backup = exe + ".previous";
        if (File.Exists(backup) && (File.GetAttributes(backup).HasFlag(FileAttributes.ReparsePoint) ||
            FileVersionInfo.GetVersionInfo(backup).ProductName != "Chaos Roll"))
            throw new IOException("Backup path in use");
        // Test the new bundle before touching the running file.
        using (var guard = File.OpenRead(staged))
        {
            VerifyHash(guard, asset);
            var info = FileVersionInfo.GetVersionInfo(staged);
            if (info.ProductName != "Chaos Roll" || info.ProductVersion != asset.Tag[1..])
                throw new InvalidDataException("Launcher version mismatch");
            var probe = new ProcessStartInfo(staged)
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
                ArgumentList = { "--help" }
            };
            using var child = Process.Start(probe) ?? throw new IOException("Launcher probe failed");
            var help = child.StandardOutput.ReadToEndAsync();
            if (!child.WaitForExit(30000))
            {
                child.Kill(entireProcessTree: true);
                throw new TimeoutException("Launcher probe timed out");
            }
            if (child.ExitCode != 0 || help.GetAwaiter().GetResult().Split('\n', 2)[0].TrimEnd() != "Chaos Roll " + asset.Tag)
                throw new InvalidDataException("Launcher probe failed");
        }

        // A scanner may briefly hold the staged image after the smoke test exits.
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                File.Replace(staged, exe, backup);
                break;
            }
            catch (IOException e) when ((e.HResult & 0xffff) is 32 or 33 && attempt < 12 &&
                File.Exists(staged) && File.Exists(exe))
            {
                Thread.Sleep(250);
            }
            catch
            {
                if (!File.Exists(exe) && File.Exists(backup)) File.Move(backup, exe);
                throw;
            }
        }
        try
        {
            using var guard = File.OpenRead(exe);
            VerifyHash(guard, asset);
            if (restart)
            {
                var start = new ProcessStartInfo(exe) { UseShellExecute = false };
                start.Environment["DLCR_UPDATED_TO"] = asset.Tag;
                return Process.Start(start) ?? throw new IOException("Launcher restart failed");
            }
            return null;
        }
        catch
        {
            // The old image is still mapped. Rename it back without opening it for writing.
            File.Move(backup, exe, overwrite: true);
            throw;
        }
    }
}
