using System.Net;
using System.Text;
using System.Net.Sockets;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;

internal static class GuestJoin
{
    private const string CodePattern = "\\A[0-9]{4}\\z";

    public static async Task<int> RunAsync(string[] args)
    {
        if (args is ["--help"])
        {
            Console.WriteLine("ChaosRollLauncher.exe [--code CODE]");
            return 0;
        }

        var input = args switch
        {
            [] => ReadCode(),
            ["--code", var argument] => argument,
            ["--mode", "join", "--code", var argument] => argument,
            _ => throw new LauncherFailure("DLCR001", "Usage: ChaosRollLauncher.exe [--code CODE]"),
        };
        var code = input.Trim();
        if (!Regex.IsMatch(code, CodePattern))
            throw new LauncherFailure("DLCR201", "Expected a four-digit match code.");

        var relay = RelayOrigin();
        using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = !relay.IsLoopback })
        {
            Timeout = TimeSpan.FromSeconds(8),
            MaxResponseContentBufferSize = 4096,
        };
        client.DefaultRequestHeaders.Add("X-DLCR-Launcher-Version", LauncherUpdate.VersionTag[1..]);
        using var body = new StringContent("{\"code\":\"" + code + "\"}", Encoding.UTF8, "application/json");
        using var response = await client.PostAsync(new Uri(relay, "/v1/join"), body);
        if (response.StatusCode == HttpStatusCode.NotFound) throw new LauncherFailure("DLCR202", "Match not found.");
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
            throw new LauncherFailure("DLCR206", "Too many code attempts. Try again in a minute.");
        if (!response.IsSuccessStatusCode && response.StatusCode != HttpStatusCode.Conflict)
            throw new LauncherFailure("DLCR203", $"Relay error (HTTP {(int)response.StatusCode}).");

        using var payload = JsonDocument.Parse(await response.Content.ReadAsStreamAsync());
        var fields = payload.RootElement;
        if (fields.ValueKind == JsonValueKind.Object)
        {
            var host = fields.TryGetProperty("launcherVersion", out var version) && version.ValueKind == JsonValueKind.String
                ? version.GetString() : null;
            if (host != LauncherUpdate.VersionTag[1..] || response.StatusCode == HttpStatusCode.Conflict)
            {
                var label = host != null && Regex.IsMatch(host, @"\A[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z") ? "v" + host : "unknown";
                throw new LauncherFailure("DLCR208", $"Your launcher is {LauncherUpdate.VersionTag}, host version is {label}. Update both launchers to the same version.");
            }
        }
        if (fields.ValueKind != JsonValueKind.Object ||
            !fields.TryGetProperty("address", out var addressField) || addressField.ValueKind != JsonValueKind.String ||
            !IPAddress.TryParse(addressField.GetString(), out var address) || address.AddressFamily != AddressFamily.InterNetwork ||
            !fields.TryGetProperty("port", out var portField) || portField.ValueKind != JsonValueKind.Number ||
            !portField.TryGetInt32(out var port) || port is < 1024 or > 65535 ||
            !fields.TryGetProperty("password", out var password) || password.ValueKind != JsonValueKind.String ||
            !Regex.IsMatch(password.GetString()!, "\\A[0-9a-f]{24}\\z"))
            throw new LauncherFailure("DLCR205", "Invalid relay response.");

        Console.WriteLine($"password {password.GetString()}; connect {address}:{port}");
        return 0;
    }

    private static string ReadCode()
    {
        if (!Console.IsInputRedirected) Console.Write("Code: ");
        return Console.ReadLine() ?? "";
    }

    private static Uri RelayOrigin()
    {
        var origin = Environment.GetEnvironmentVariable("DLCR_RELAY_URL")?.Trim();
        if (string.IsNullOrEmpty(origin))
        {
            using var config = Assembly.GetExecutingAssembly().GetManifestResourceStream("relay-url.txt");
            if (config is null) throw new LauncherFailure("DLCR200", "Missing relay URL.");
            using var reader = new StreamReader(config);
            origin = reader.ReadToEnd().Trim();
        }
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var url) ||
            (url.Scheme != "https" && !(url.Scheme == "http" && url.Host is "localhost" or "127.0.0.1")) ||
            url.UserInfo.Length != 0 || url.AbsolutePath != "/" || url.Query.Length != 0 || url.Fragment.Length != 0)
            throw new LauncherFailure("DLCR200", "Invalid relay URL.");
        return url;
    }
}
