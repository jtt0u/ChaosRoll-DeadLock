using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

internal static class LauncherUpdate
{
    internal enum Result { Current, Installed, Failed }
    internal sealed record Asset(string Tag, string Url, long? Size, string Digest);
    const string Repo = "jtt0u/deadlock-chaos-roll-releases";
    const string Name = "ChaosRollLauncher.exe";
    const string Api = "https://api.github.com/repos/" + Repo + "/releases/latest";
    const string Releases = "https://github.com/" + Repo + "/releases/";
    const long MaxSize = 256 * 1024 * 1024;
    internal static readonly string VersionTag = "v" + Assembly.GetExecutingAssembly().GetName().Version!.ToString(3);

    static FileStream LockUpdate(string exe) => new(exe + ".update-lock", FileMode.CreateNew,
        FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose);

    static bool IsLauncherBackup(string path) =>
        !File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint) &&
        FileVersionInfo.GetVersionInfo(path).ProductName == "Chaos Roll";

    internal static void RemovePrevious(string exe, int retries = 0)
    {
        var backup = exe + ".previous";
        while (File.Exists(backup))
        {
            try
            {
                // Never remove the rollback copy while an update is in progress.
                using var gate = LockUpdate(exe);
                if (File.Exists(exe) && IsLauncherBackup(backup)) File.Delete(backup);
                return;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                if (retries-- <= 0) return;
                Thread.Sleep(100);
            }
        }
    }

    // Windows keeps the old image mapped until the updater exits, including
    // the time it spends waiting for the restarted menu to close.
    internal static void ScheduleCleanup()
    {
        var exe = Environment.ProcessPath!;
        if (!File.Exists(exe + ".previous")) return;
        try
        {
            using var cleanup = Process.Start(new ProcessStartInfo(exe)
            {
                UseShellExecute = false, CreateNoWindow = true, ArgumentList = { "--cleanup-previous" }
            });
        }
        catch (System.ComponentModel.Win32Exception) { } // Retry on the next launch.
    }

    internal static bool Enabled()
    {
        var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ?? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var path = Path.Combine(local, "ChaosRoll", "launcher-auto-update.txt");
        try { return File.ReadAllText(path).Trim() == "on"; }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }

    static bool Newer(string? tag, Version current) =>
        tag is ['v', ..] && Version.TryParse(tag[1..], out var version) &&
        version.Build >= 0 && version.Revision < 0 && tag == "v" + version && version > current;

    internal static Asset? SelectAsset(JsonElement release, Version current)
    {
        if (release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean()) return null;
        var tag = release.GetProperty("tag_name").GetString();
        if (tag is null || !Newer(tag, current)) return null;

        var asset = release.GetProperty("assets").EnumerateArray().Single(item => item.GetProperty("name").GetString() == Name);
        var url = $"{Releases}download/{tag}/{Name}";
        var size = asset.GetProperty("size").GetInt64();
        var digest = asset.GetProperty("digest").GetString();
        if (asset.GetProperty("browser_download_url").GetString() != url ||
            asset.GetProperty("state").GetString() != "uploaded" || size is <= 0 or > MaxSize ||
            digest is not { Length: 71 } || !digest.StartsWith("sha256:", StringComparison.Ordinal) ||
            !digest[7..].All(char.IsAsciiHexDigit)) throw new InvalidDataException("Invalid launcher release");
        return new Asset(tag, url, size, digest[7..]);
    }

    // The public release link works even when an IP has exhausted its REST API quota.
    internal static async Task<Asset?> FindUpdateAsync(HttpClient http, Version current)
    {
        // Avoid replaying an old /latest redirect immediately after a release.
        var check = "?check=" + Guid.NewGuid().ToString("N");
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(6));
            using var request = new HttpRequestMessage(HttpMethod.Head, Releases + "latest" + check);
            using var response = await http.SendAsync(request, timeout.Token);
            const string prefix = Releases + "tag/";
            var location = response.Headers.Location?.OriginalString;
            if ((int)response.StatusCode is not (301 or 302 or 303 or 307 or 308) ||
                location == null || !location.StartsWith(prefix, StringComparison.Ordinal))
                throw new InvalidDataException("Unexpected release link");
            var tag = location[prefix.Length..];
            if (!Newer(tag, current)) return null;

            var html = await http.GetStringAsync(Releases + "expanded_assets/" + tag, timeout.Token);
            var url = $"{Releases}download/{tag}/{Name}";
            var link = $"href=\"{new Uri(url).AbsolutePath}\"";
            var rows = html.Split("</li>").Where(row => row.Contains(link, StringComparison.Ordinal)).ToArray();
            if (rows.Length != 1) throw new InvalidDataException("Missing or duplicate release asset");
            var hashes = Regex.Matches(rows[0], @">sha256:([a-fA-F0-9]{64})<");
            if (hashes.Count != 1) throw new InvalidDataException("Missing or ambiguous release digest");
            return new Asset(tag, url, null, hashes[0].Groups[1].Value);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or InvalidDataException)
        {
            // If GitHub changes the page format, require independent metadata from the API.
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var metadata = JsonDocument.Parse(await http.GetByteArrayAsync(Api + check, timeout.Token));
            return SelectAsset(metadata.RootElement, current);
        }
    }

    internal static async Task<Result> RunAsync(bool restart, Action<string> announce)
    {
        var exe = Environment.ProcessPath!;
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
        {
            MaxResponseContentBufferSize = 1024 * 1024
        };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("ChaosRoll/" + VersionTag[1..]);
        var release = await FindUpdateAsync(http, Version.Parse(VersionTag[1..]));
        if (release is null) return Result.Current;

        // Only one process may update this copy. Recheck the file in case another instance won.
        using var gate = LockUpdate(exe);
        if (File.GetAttributes(exe).HasFlag(FileAttributes.ReparsePoint) ||
            FileVersionInfo.GetVersionInfo(exe).ProductVersion != VersionTag[1..])
            throw new IOException("Launcher changed during update");

        announce(release.Tag);
        var staged = exe + "." + Guid.NewGuid().ToString("N") + ".exe";
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try
        {
            var length = await DownloadAsync(http, release, staged, timeout.Token);
            release = release with { Size = length };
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

    static async Task<long> DownloadAsync(HttpClient client, Asset asset, string staged, CancellationToken token)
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
            var size = asset.Size ?? response.Content.Headers.ContentLength;
            if (size is null or <= 0 or > MaxSize) throw new InvalidDataException("Invalid release size");
            await using var input = await response.Content.ReadAsStreamAsync(token);
            await using var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
            var buffer = new byte[81920];
            int count;
            while ((count = await input.ReadAsync(buffer, token)) > 0)
            {
                if (output.Position + count > size.Value) throw new InvalidDataException("Oversized download");
                await output.WriteAsync(buffer.AsMemory(0, count), token);
            }
            return size.Value;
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
        // Keep a rollback copy until the replacement passes verification and restart.
        var backup = exe + ".previous";
        if (File.Exists(backup) && !IsLauncherBackup(backup))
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
