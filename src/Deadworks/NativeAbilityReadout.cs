using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

internal sealed class NativeAbilityReadout
{
#if CHAOS_ROLL_6968
    private const string ServerHash = "3B8164AD23D299AFE5AB7CDC76BCF64DAC413B688D7B423720317C8A0EE5180D";
    private const int CacheCount = 0x3dbf858;
    private const int ValueGetter = 0x621610;
    private const int MaximumAmmoVtableOffset = 0xc20;
#elif CHAOS_ROLL_6965
    private const string ServerHash = "CA17DA04420939B6A752098B6C7EC4CFFDA152D620C510A1BA6CC426D82B6BBD";
    private const int CacheCount = 0x3dbb508;
    private const int ValueGetter = 0x621440;
    private const int MaximumAmmoVtableOffset = 0xc20;
#else
    private const string ServerHash = "283A9509A1457F7A4CE31BC5F60A4CB10A6598505B59476773AE04159F004A16";
    private const int CacheCount = 0x3bb9ca8;
    private const int ValueGetter = 0x54ef40;
    private const int MaximumAmmoVtableOffset = 0xc00;
#endif
    private const int OwnerOffset = 0x10;
    private const int NameOffset = 0x30;

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate float ReadCacheValue(nint cache, nint target);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int ReadWeaponCapacity(nint weapon);

    private readonly nint _registry;
    private readonly ReadCacheValue _readValue;
    private readonly nint _module;
    private readonly nint _moduleEnd;
    private readonly Dictionary<nint, ReadWeaponCapacity> _capacityGetters = [];

    private NativeAbilityReadout(nint module, int moduleSize)
    {
        _module = module;
        _moduleEnd = module + moduleSize;
        _registry = module + CacheCount;
        _readValue = Marshal.GetDelegateForFunctionPointer<ReadCacheValue>(module + ValueGetter);
    }

    internal static NativeAbilityReadout? Bind()
    {
        try
        {
            using var process = Process.GetCurrentProcess();
            var module = process.Modules.Cast<ProcessModule>().FirstOrDefault(candidate =>
                string.Equals(candidate.ModuleName, "server.dll", StringComparison.OrdinalIgnoreCase));
            if (module is null || module.ModuleMemorySize < CacheCount + 2 * IntPtr.Size) return null;
            using var file = File.OpenRead(module.FileName);
            return Convert.ToHexString(SHA256.HashData(file)) == ServerHash ? new(module.BaseAddress, module.ModuleMemorySize) : null;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or Win32Exception or PlatformNotSupportedException)
        {
            return null;
        }
    }

    internal int ReadMaximumAmmo(Schema.CCitadel_Ability_PrimaryWeapon weapon)
    {
        // The weapon uses this virtual getter to calculate its replicated ammo fraction.
        // It includes active capacity modifiers even when there are no rounds in the clip.
        var table = Marshal.ReadIntPtr(weapon.Handle);
        if (table < _module || table > _moduleEnd - MaximumAmmoVtableOffset - IntPtr.Size) return 0;
        var address = Marshal.ReadIntPtr(table, MaximumAmmoVtableOffset);
        if (address < _module || address >= _moduleEnd) return 0;
        if (!_capacityGetters.TryGetValue(address, out var getter))
        {
            getter = Marshal.GetDelegateForFunctionPointer<ReadWeaponCapacity>(address);
            _capacityGetters.Add(address, getter);
        }
        return getter(weapon.Handle);
    }

    internal Dictionary<string, float> Read(CCitadelBaseAbility ability, HashSet<string> properties)
    {
        var values = new Dictionary<string, float>(StringComparer.Ordinal);
        var count = Marshal.ReadInt32(_registry);
        var entries = Marshal.ReadIntPtr(_registry, IntPtr.Size);
        if (count is <= 0 or > 131072 || entries == 0) return values;

        var handle = unchecked((int)ability.EntityHandle);
        for (var index = 0; index < count; index++)
        {
            var entry = Marshal.ReadIntPtr(entries, index * IntPtr.Size);
            // Read only caches embedded in the live ability. Temporary modifier caches can share its handle.
            if (entry <= ability.Handle || entry - ability.Handle >= 0x10000 || Marshal.ReadInt32(entry, OwnerOffset) != handle) continue;
            var name = Marshal.PtrToStringUTF8(Marshal.ReadIntPtr(entry, NameOffset));
            if (name is null || !properties.Contains(name) || values.ContainsKey(name)) continue;
            var value = _readValue(entry, 0);
            if (float.IsFinite(value)) values.Add(name, value);
        }
        return values;
    }
}
