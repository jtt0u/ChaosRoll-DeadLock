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
