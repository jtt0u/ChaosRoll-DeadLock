using System.Globalization;
using System.Text.Json;
using SteamDatabase.ValvePak;
using ValveKeyValue;
using ValveResourceFormat;
using ValveResourceFormat.ResourceTypes;

// Only the two client resources are generated. Never open a game archive for writing.
CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
if (args.Length != 3) throw new ArgumentException("Expected pak01_dir.vpk, session.json and a new output VPK path.");
using var session = JsonDocument.Parse(File.ReadAllBytes(args[1]));
var root = session.RootElement;
var stats = root.GetProperty("globalStats");
if (root.GetProperty("gameBuild").GetString() is not ("27678042" or "27800072") ||
    root.GetProperty("profile").GetString() != "match-stats" || stats.GetProperty("rollVersion").GetInt32() is not (9 or 10))
    throw new InvalidDataException("Expected a Random v9 or Balance v10 session for 6965 or 6968.");
using var package = new Package();
package.Read(args[0]);
using var overlay = new Package();
int count = 0;

void Set(KVObject parent, string key, JsonElement field)
{
    var stock = parent[key];
    var raw = stock.ToString();
    var units = raw.EndsWith('m') ? "m" : "";
    var expected = field.GetProperty("base").GetSingle();
    var value = field.GetProperty("value").GetSingle();
    if (!float.IsFinite(value) || !float.TryParse(raw.TrimEnd('m'), NumberStyles.Float, CultureInfo.InvariantCulture, out var actual)
        || MathF.Abs(actual - expected) > MathF.Abs(expected) * 1e-6f)
        throw new InvalidDataException($"Unexpected VData for {key}: {raw} vs {expected}.");
    // Ability text is in authored units. Source 2 converts it to the native cache on load.
    if (stock.ValueType == KVValueType.String) parent[key] = value.ToString("R") + units;
    else if (key == "m_iClipSize") parent[key] = field.GetProperty("value").GetInt32();
    else parent[key] = value;
    count++;
}

void WriteResource(string name, Action<KVDocument> change)
{
    var path = "scripts/" + name + ".vdata_c";
    var entry = package.FindEntry(path) ?? throw new InvalidDataException(path);
    package.ReadEntry(entry, out var bytes);
    using var resource = new Resource { FileName = path };
    resource.Read(new MemoryStream(bytes));
    var data = (BinaryKV3)resource.DataBlock!;
    change(data.Data);
    using var encoded = new MemoryStream();
    resource.Serialize(encoded);
    encoded.Position = 0;
    using var check = new Resource { FileName = path };
    check.Read(encoded);
    if (check.DataBlock?.ToString() != data.ToString()) throw new InvalidDataException($"Round trip failed for {path}.");
    overlay.AddFile(path, encoded.ToArray());
}

static string Name(JsonElement field) => field.GetProperty("name").GetString()!;
WriteResource("heroes", heroes =>
{
    foreach (var row in stats.GetProperty("heroStats").EnumerateArray())
    {
        var hero = heroes[row.GetProperty("hero").GetString()!];
        foreach (var field in row.GetProperty("starting").EnumerateArray())
            Set(hero["m_mapStartingStats"], Name(field), field);
        foreach (var field in row.GetProperty("level").EnumerateArray())
            Set(hero["m_mapStandardLevelUpUpgrades"], Name(field), field);
    }
});
var heroFields = count;
var abilityFields = 0;
WriteResource("abilities", abilities =>
{
    foreach (var row in stats.GetProperty("definitions").EnumerateArray())
    {
        var ability = abilities[row.GetProperty("ability").GetString()!];
        foreach (var field in row.GetProperty("fields").EnumerateArray())
            Set(ability["m_mapAbilityProperties"][Name(field)], "m_strValue", field);
    }
    foreach (var row in stats.GetProperty("abilityStats").EnumerateArray())
    {
        var ability = abilities[row.GetProperty("ability").GetString()!];
        foreach (var field in row.GetProperty("summons").EnumerateArray())
            Set(ability["m_mapAbilityProperties"][Name(field)], "m_strValue", field);
        foreach (var group in new[] { "spirit", "boons" })
            foreach (var field in row.GetProperty(group).EnumerateArray())
                Set(ability["m_mapAbilityProperties"][Name(field)]["m_subclassScaleFunction"], "m_flStatScale", field);
        foreach (var field in row.GetProperty("upgrades").EnumerateArray())
        {
            var tier = ability["m_vecAbilityUpgrades"][field.GetProperty("tier").GetInt32()];
            var upgrade = tier["m_vecPropertyUpgrades"][field.GetProperty("index").GetInt32()];
            if (upgrade["m_strPropertyName"].ToString() != Name(field)) throw new InvalidDataException(Name(field));
            Set(upgrade, "m_strBonus", field);
        }
    }
    abilityFields = count - heroFields;
    if (root.TryGetProperty("arsenal", out var arsenal))
    {
        foreach (var weapon in arsenal.GetProperty("weapons").EnumerateArray())
        {
            var primary = abilities[weapon.GetProperty("weapon").GetString()!]["m_mapWeaponInfos"]["primary"];
            Set(primary, "m_iClipSize", weapon);
            if (weapon.TryGetProperty("bulletDamage", out var damage)) Set(primary, "m_flBulletDamage", damage);
            if (weapon.TryGetProperty("ranges", out var ranges))
                foreach (var range in ranges.EnumerateArray()) Set(primary, Name(range), range);
            // EReloadSpeed is already applied in heroes.vdata. Keep m_reloadDuration in base seconds.
        }
        foreach (var item in arsenal.GetProperty("items").EnumerateArray())
        {
            var definition = abilities[item.GetProperty("item").GetString()!];
            foreach (var field in item.GetProperty("fields").EnumerateArray())
                Set(definition["m_mapAbilityProperties"][Name(field)], "m_strValue", field);
        }
        var health = root.GetProperty("itemStats");
        Set(abilities[health.GetProperty("item").GetString()!]["m_mapAbilityProperties"]["BonusHealth"],
            "m_strValue", health.GetProperty("health"));
    }
});
using (var output = File.Open(args[2], FileMode.CreateNew))
    overlay.Write(output);
Console.WriteLine($"heroFields={heroFields} abilityFields={abilityFields} arsenalFields={count - heroFields - abilityFields}");
