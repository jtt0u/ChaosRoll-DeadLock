using System.Net;
using System.Text.Json;

foreach (var useApi in new[] { false, true })
{
    var server = new CachedReleases(useApi);
    using var client = new HttpClient(server);
    var current = new Version(1, 0, 5);
    if (await LauncherUpdate.FindUpdateAsync(client, current) is not null)
        throw new Exception("Already up to date");
    server.Latest = "v1.0.6";
    if ((await LauncherUpdate.FindUpdateAsync(client, current))?.Tag != server.Latest)
        throw new Exception("A cached response hid the new release");
}

var dir = Directory.CreateTempSubdirectory("ChaosRoll-tests-");
try
{
    var exe = Path.Combine(dir.FullName, "ChaosRollLauncher.exe");
    File.WriteAllText(exe, "original");
    var backup = exe + ".previous";
    File.WriteAllText(backup, "unrelated");
    LauncherUpdate.RemovePrevious(exe);
    if (File.ReadAllText(backup) != "unrelated") throw new Exception("Removed an unrelated file");
    File.Copy(typeof(LauncherUpdate).Assembly.Location, backup, overwrite: true);
    using (File.Create(exe + ".update-lock", 1, FileOptions.DeleteOnClose))
    {
        LauncherUpdate.RemovePrevious(exe);
        if (!File.Exists(backup)) throw new Exception("Removed the rollback copy during an update");
    }
    LauncherUpdate.RemovePrevious(exe);
    if (File.Exists(backup) || File.ReadAllText(exe) != "original")
        throw new Exception("Previous launcher cleanup failed");
}
finally { dir.Delete(true); }

sealed class CachedReleases(bool useApi) : HttpMessageHandler
{
    public string Latest = "v1.0.5";
    readonly Dictionary<Uri, string> cache = new();

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        const string releases = "https://github.com/jtt0u/deadlock-chaos-roll-releases/releases/";
        const string name = "ChaosRollLauncher.exe";
        var uri = request.RequestUri!;
        cache.TryAdd(uri, Latest);
        var tag = cache[uri];
        var url = $"{releases}download/{tag}/{name}";
        var digest = "sha256:" + new string('a', 64);
        if (useApi && uri.Host == "api.github.com")
        {
            var file = new { name, browser_download_url = url, state = "uploaded", size = 123, digest };
            var metadata = new { tag_name = tag, draft = false, prerelease = false, assets = new[] { file } };
            return Task.FromResult(new HttpResponseMessage { Content = new StringContent(JsonSerializer.Serialize(metadata)) });
        }
        if (!useApi && request.Method == HttpMethod.Head && uri.GetLeftPart(UriPartial.Path) == releases + "latest")
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Found) { Headers = { Location = new Uri(releases + "tag/" + tag) } });
        if (!useApi && uri.AbsoluteUri == releases + "expanded_assets/" + tag)
            return Task.FromResult(new HttpResponseMessage {
                Content = new StringContent($"<li><a href=\"{new Uri(url).AbsolutePath}\">Launcher</a><span>{digest}</span></li>")
            });
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
    }
}
