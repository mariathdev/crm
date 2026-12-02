$ErrorActionPreference = 'Stop'
$fixture = ConvertFrom-Json $env:CRM_TEST_PRIVATE_STORAGE

if ($fixture.directory) {
    # The fixture simulates a DATA_DIR provisioned for just the CRM account.
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $acl.SetAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
        $owner, 'FullControl', $inherit, 'None', 'Allow'
    ))
    Set-Acl -LiteralPath $fixture.directory -AclObject $acl
    exit
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class StorageFileAccess
{
    [StructLayout(LayoutKind.Sequential)]
    private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct AccessRequest
    {
        public uint DesiredAccess;
        public IntPtr PrincipalSelfSid, ObjectTypeList;
        public uint ObjectTypeListLength;
        public IntPtr OptionalArguments;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AccessReply
    {
        public uint ResultListLength;
        public IntPtr GrantedAccessMask, SaclEvaluationResults, Error;
    }

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzInitializeResourceManager(uint flags, IntPtr accessCheck,
        IntPtr computeGroups, IntPtr freeGroups, IntPtr name, out IntPtr manager);

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzInitializeContextFromSid(uint flags, byte[] sid,
        IntPtr manager, IntPtr expiration, long identifier, IntPtr arguments, out IntPtr context);

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzAddSidsToContext(IntPtr context, SidAndAttributes[] groups,
        uint groupCount, IntPtr restrictedSids, uint restrictedCount, out IntPtr newContext);

    [DllImport("authz.dll", SetLastError = true)]
    private static extern bool AuthzAccessCheck(uint flags, IntPtr context, ref AccessRequest request,
        IntPtr audit, byte[] descriptor, IntPtr extraDescriptors, uint extraCount,
        ref AccessReply reply, IntPtr cache);

    [DllImport("authz.dll")]
    private static extern bool AuthzFreeContext(IntPtr context);

    [DllImport("authz.dll")]
    private static extern bool AuthzFreeResourceManager(IntPtr manager);

    private static byte[] SidBytes(string value)
    {
        var sid = new SecurityIdentifier(value);
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return bytes;
    }

    public static bool[] CanReadFiles(string principal, string[] groupSids, byte[][] descriptors)
    {
        const uint NoAudit = 1, SkipTokenGroups = 2, GroupEnabled = 4, ReadData = 1;
        const int AccessDenied = 5;
        var zero = IntPtr.Zero;
        IntPtr manager = zero, bareContext = zero, context = zero, buffer = zero;
        var pinnedGroups = new GCHandle[groupSids.Length];
        try
        {
            if (!AuthzInitializeResourceManager(NoAudit, zero, zero, zero, zero, out manager) ||
                !AuthzInitializeContextFromSid(SkipTokenGroups, SidBytes(principal), manager,
                    zero, 0, zero, out bareContext))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            var groups = new SidAndAttributes[groupSids.Length];
            for (int i = 0; i < groups.Length; i++)
            {
                pinnedGroups[i] = GCHandle.Alloc(SidBytes(groupSids[i]), GCHandleType.Pinned);
                groups[i] = new SidAndAttributes {
                    Sid = pinnedGroups[i].AddrOfPinnedObject(), Attributes = GroupEnabled
                };
            }
            if (!AuthzAddSidsToContext(bareContext, groups, (uint)groups.Length, zero, 0, out context))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            buffer = Marshal.AllocHGlobal(3 * sizeof(uint));
            var request = new AccessRequest { DesiredAccess = ReadData };
            var reply = new AccessReply {
                ResultListLength = 1, GrantedAccessMask = buffer,
                SaclEvaluationResults = IntPtr.Add(buffer, sizeof(uint)),
                Error = IntPtr.Add(buffer, 2 * sizeof(uint))
            };
            var result = new bool[descriptors.Length];
            for (int i = 0; i < descriptors.Length; i++)
            {
                if (!AuthzAccessCheck(0, context, ref request, zero, descriptors[i], zero, 0, ref reply, zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());

                int error = Marshal.ReadInt32(reply.Error);
                if (error != 0 && error != AccessDenied) throw new Win32Exception(error);
                result[i] = error == 0 && (Marshal.ReadInt32(reply.GrantedAccessMask) & ReadData) != 0;
            }
            return result;
        }
        finally
        {
            if (buffer != zero) Marshal.FreeHGlobal(buffer);
            if (context != zero) AuthzFreeContext(context);
            if (bareContext != zero) AuthzFreeContext(bareContext);
            foreach (var handle in pinnedGroups) if (handle.IsAllocated) handle.Free();
            if (manager != zero) AuthzFreeResourceManager(manager);
        }
    }
}
'@

# Standard authenticated local-user groups, with a disposable SID and no OS account.
$sidBytes = [Guid]::NewGuid().ToByteArray()
$principal = 'S-1-5-21-{0}-{1}-{2}-1001' -f [BitConverter]::ToUInt32($sidBytes, 0),
    [BitConverter]::ToUInt32($sidBytes, 4), [BitConverter]::ToUInt32($sidBytes, 8)
$groups = @('S-1-1-0', 'S-1-5-4', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-113')
$control = Join-Path (Split-Path -LiteralPath $fixture.files[0]) ('acl-control-' + [Guid]::NewGuid())
[IO.File]::WriteAllText($control, 'synthetic access check')
try {
    $acl = Get-Acl -LiteralPath $control
    $authenticatedUsers = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
        $authenticatedUsers, 'ReadData', 'Allow'
    ))
    Set-Acl -LiteralPath $control -AclObject $acl

    $targets = @($control) + @($fixture.files)
    $descriptors = [System.Collections.Generic.List[byte[]]]::new()
    foreach ($file in $targets) {
        $descriptors.Add((Get-Acl -LiteralPath $file).GetSecurityDescriptorBinaryForm())
    }
    $canRead = [StorageFileAccess]::CanReadFiles($principal, $groups, $descriptors.ToArray())
    if (!$canRead[0]) { throw 'NTFS Authz denied the readable control file.' }
    for ($i = 1; $i -lt $targets.Count; $i++) {
        if ($canRead[$i]) { throw "NTFS Authz granted the unprivileged principal read access to $($targets[$i])." }
    }
} finally {
    Remove-Item -LiteralPath $control
}
