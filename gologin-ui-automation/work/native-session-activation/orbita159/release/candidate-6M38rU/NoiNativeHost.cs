using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

internal static class NoiNativeHost
{
    private const string Origin = "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj";
    // Provision only at an authorized release build. These are compiled into
    // the helper, never obtained from the receipt, environment, registry, or IPC.
    private const string ReleaseSpki = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEpylYaCKgz2CAUpaayznfj_OPzicdxay785E1tTthqI4B3dUlXL5X8Nn7OSJJHYRIyx73V8m5tvKNMooOryQMDQ";
    private const string ReleaseId = "prod-noi-vault-01-portable-20261223T114600Z";
    private const string ReleaseBrowserPath = "C:\\Users\\HuyHaySuy\\.gologin\\browser\\orbita-browser-156\\chrome.exe";
    private const string ReleaseAppPath = "C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\gologin-ui-automation.exe";
    private const string ReleaseHelperPath = "C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\resources\\noi-native\\NoiNativeHost.exe";
    private const string ReleaseAsarPath = "C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\resources\\app.asar";
    private const int ReleaseReceiptLimit = 16384;
    private const int Limit = 1300;
    private const int Query = 0x1000;
    private const int Sync = 0x00100000;
    private const int TokenQuery = 8;
    private const uint StillRunning = 0x102;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

    private sealed class PinSet
    {
        internal string BrowserPath, BrowserHash, AppPath, AppHash, HelperPath, HelperHash, AsarPath, AsarHash;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessFileTime
    {
        internal uint Low, High;
    }
    private static class Kernel
    {
        [DllImport("kernel32.dll", SetLastError=true)] internal static extern IntPtr GetStdHandle(int which);
        [DllImport("kernel32.dll", SetLastError=true)] internal static extern uint GetFileType(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("kernel32.dll", SetLastError=true)] internal static extern SafeFileHandle OpenProcess(int access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetProcessTimes(SafeFileHandle process, out ProcessFileTime created,
            out ProcessFileTime exited, out ProcessFileTime kernel, out ProcessFileTime user);
        [DllImport("kernel32.dll", SetLastError=true)] internal static extern uint WaitForSingleObject(SafeFileHandle process, uint wait);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool QueryFullProcessImageName(SafeFileHandle process, int flags, StringBuilder name, ref int size);
        [DllImport("advapi32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool OpenProcessToken(SafeFileHandle process, int desired, out SafeFileHandle token);
        [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
        [DllImport("kernel32.dll")] internal static extern IntPtr LocalFree(IntPtr memory);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        internal static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint max, uint output, uint input, uint timeout, ref SecurityAttributes security);
    }

    private static InvalidOperationException Reject()
    {
        // Never include process data, paths, SID, user data or request contents.
        return new InvalidOperationException("Unverified native context.");
    }
    private static bool Same(string a,string b) {return String.Equals(a,b,StringComparison.OrdinalIgnoreCase);}
    private static bool ValidHex(string value,int length)
    {
        if(value==null || value.Length!=length)return false;
        foreach(char ch in value) if(!(ch>='0'&&ch<='9') && !(ch>='a'&&ch<='f'))return false;
        return true;
    }
    private static string Hex(byte[] bytes) {return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant();}
    private static string Fresh()
    {
        byte[] bytes=new byte[16];
        using(var rng=RandomNumberGenerator.Create())rng.GetBytes(bytes);
        return Hex(bytes);
    }
    private static JavaScriptSerializer Codec()
    {
        return new JavaScriptSerializer { MaxJsonLength=Limit, RecursionLimit=5 };
    }
    private static Dictionary<string,object> Fields(object value, params string[] names)
    {
        var data=value as Dictionary<string,object>;
        if(data==null || data.Count!=names.Length)throw Reject();
        foreach(string key in names)if(!data.ContainsKey(key))throw Reject();
        return data;
    }
    private static string Str(Dictionary<string,object> data,string key)
    {
        var s=data[key] as string;
        if(s==null)throw Reject();
        return s;
    }
    private static void Version(Dictionary<string,object> data)
    {
        if(!(data["v"] is int) || (int)data["v"]!=1)throw Reject();
    }
    private static void Fill(Stream stream, byte[] buffer)
    {
        int count=0;
        while(count<buffer.Length)
        {
            int got=stream.Read(buffer,count,buffer.Length-count);
            if(got<=0)throw Reject();
            count+=got;
        }
    }
    private static object Read(Stream stream)
    {
        var h=new byte[4];Fill(stream,h);
        uint n=(uint)h[0] | (uint)h[1]<<8 | (uint)h[2]<<16 | (uint)h[3]<<24;
        if(n==0 || n>Limit)throw Reject();
        var payload=new byte[(int)n];Fill(stream,payload);
        return Codec().DeserializeObject(Utf8.GetString(payload));
    }
    private static void Write(Stream stream,object record)
    {
        var b=Utf8.GetBytes(Codec().Serialize(record));
        if(b.Length==0 || b.Length>Limit)throw Reject();
        var h=new byte[] {(byte)b.Length,(byte)(b.Length>>8),0,0};
        stream.Write(h,0,h.Length);
        stream.Write(b,0,b.Length);
        stream.Flush();
    }
    private static string CanonicalLocalFile(string path)
    {
        if(String.IsNullOrEmpty(path) || path.Length>512 || path.Length<4 ||
           path[1]!=':' || path[2]!='\\' || path.Substring(2).IndexOf(':')>=0 ||
           !Same(Path.GetFullPath(path),path))throw Reject();
        if(new DriveInfo(Path.GetPathRoot(path)).DriveType!=DriveType.Fixed || !File.Exists(path))throw Reject();
        string item=path;
        for(;;)
        {
            FileAttributes a=File.GetAttributes(item);
            if((a&FileAttributes.ReparsePoint)!=0)throw Reject();
            var parent=Path.GetDirectoryName(item);
            if(String.IsNullOrEmpty(parent))break;
            item=parent;
        }
        return path;
    }
    private static string HashFile(string file)
    {
        using(var input=new FileStream(CanonicalLocalFile(file),FileMode.Open,FileAccess.Read,FileShare.Read))
        using(var hash=SHA256.Create())return Hex(hash.ComputeHash(input));
    }
    private static readonly string[] ReceiptFields = {"v","releaseId","extensionId","browserPath","browserSha256",
         "appPath","appSha256","helperPath","helperSha256","asarPath","asarSha256"};
    private static JavaScriptSerializer ReceiptCodec()
    {
        return new JavaScriptSerializer { MaxJsonLength=ReleaseReceiptLimit, RecursionLimit=3 };
    }
    private static void ReceiptVersion(Dictionary<string,object> data)
    {
        if(!(data["v"] is int) || (int)data["v"]!=2)throw Reject();
    }
    private static bool Letters(string value,int low,int high)
    {
        if(value==null || value.Length!=32)return false;
        foreach(char c in value)if(c<low || c>high)return false;
        return true;
    }
    private static bool ReleaseToken(string value)
    {
        if(String.IsNullOrEmpty(value) || value.Length>64)return false;
        foreach(char c in value) if(!((c>='a'&&c<='z') || (c>='A'&&c<='Z') || (c>='0'&&c<='9') ||
         c=='.' || c=='_' || c=='-'))return false;
        return true;
    }
    private static byte[] Unhex(string value,int length)
    {
        if(!ValidHex(value,length*2))throw Reject();
        var bytes=new byte[length];
        for(int i=0;i<length;i++)bytes[i]=Convert.ToByte(value.Substring(i*2,2),16);
        return bytes;
    }
    private static byte[] Unbase64Url(string value,int max)
    {
        if(String.IsNullOrEmpty(value) || value.Length>max || value.Length%4==1)throw Reject();
        foreach(char c in value)if(!((c>='a'&&c<='z') || (c>='A'&&c<='Z') || (c>='0'&&c<='9') || c=='_' || c=='-'))throw Reject();
        var bytes=Convert.FromBase64String(value.Replace('-','+').Replace('_','/')+new string('=',(4-value.Length%4)%4));
        if(Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_')!=value)throw Reject();
        return bytes;
    }
    private static string CheckedReceiptPath(string file)
    {
        if(String.IsNullOrEmpty(file) || file.Length<4 || file.Length>480 ||
           !((file[0]>='A'&&file[0]<='Z') || (file[0]>='a'&&file[0]<='z')) || file[1]!=':' || file[2]!='\\')throw Reject();
        foreach(var part in file.Substring(3).Split('\\'))
        {
            if(part.Length==0 || part.Length>128 || part.StartsWith(" ") || part.EndsWith(".") || part.EndsWith(" "))throw Reject();
            foreach(char c in part)if(!((c>='a'&&c<='z') || (c>='A'&&c<='Z') || (c>='0'&&c<='9') ||
                c==' ' || c=='.' || c=='_' || c=='-' || c=='(' || c==')'))throw Reject();
            var stem=part.Split('.')[0].ToUpperInvariant();
            if(stem=="CON" || stem=="PRN" || stem=="AUX" || stem=="NUL" ||
               (stem.Length==4 && (stem.StartsWith("COM",StringComparison.Ordinal)||stem.StartsWith("LPT",StringComparison.Ordinal))
                && stem[3]>='0'&&stem[3]<='9'))throw Reject();
        }
        return file;
    }
    private static string FixedPath(Dictionary<string,object> data,string field,string expected)
    {
        var actual=CheckedReceiptPath(Str(data,field));
        if(!Same(actual,CheckedReceiptPath(expected)))throw Reject();
        return actual;
    }
    private static void CheckReceiptSignature(byte[] body,string encodedSignature,string encodedSpki)
    {
        var raw=Unbase64Url(encodedSpki,160);
        // Exact canonical DER P-256 id-ecPublicKey/prime256v1 SPKI prefix,
        // through the uncompressed-point marker. Then exactly 32B X, 32B Y.
        byte[] prefix=Unhex("3059301306072a8648ce3d020106082a8648ce3d03010703420004",27);
        if(raw.Length!=prefix.Length+64)throw Reject();
        for(int i=0;i<prefix.Length;i++)if(raw[i]!=prefix[i])throw Reject();
        // BCRYPT_ECDSA_PUBLIC_P256_MAGIC ("ECS1"), cbKey little-endian 32.
        var blob=new byte[72];
        blob[0]=0x45; blob[1]=0x43; blob[2]=0x53; blob[3]=0x31; blob[4]=32;
        Buffer.BlockCopy(raw,prefix.Length,blob,8,64);
        byte[] label=Encoding.ASCII.GetBytes("noi-native-install-pins-v2\0");
        var signed=new byte[label.Length+body.Length];
        Buffer.BlockCopy(label,0,signed,0,label.Length);
        Buffer.BlockCopy(body,0,signed,label.Length,body.Length);
        var sig=Unhex(encodedSignature,64); // IEEE-P1363 r||s, never ASN.1 DER
        using(var hash=SHA256.Create())
        using(var key=CngKey.Import(blob,CngKeyBlobFormat.EccPublicBlob))
        using(var verifier=new ECDsaCng(key))
            if(!verifier.VerifyHash(hash.ComputeHash(signed),sig))throw Reject();
    }
    private static PinSet ParseReleaseReceipt(byte[] receipt,string spki,string releaseId,string extensionId,
        string browserPath,string appPath,string helperPath,string asarPath)
    {
        if(receipt==null || receipt.Length<1 || receipt.Length>ReleaseReceiptLimit ||
           !ReleaseToken(releaseId) || !Letters(extensionId,'a','p'))throw Reject();
        string wrapper=Utf8.GetString(receipt);
        var packet=Fields(ReceiptCodec().DeserializeObject(wrapper),"v","body","signature");
        ReceiptVersion(packet);
        string encoded=Str(packet,"body"), sig=Str(packet,"signature");
        if(!ValidHex(sig,128) || wrapper!="{\"v\":2,\"body\":\""+encoded+"\",\"signature\":\""+sig+"\"}")throw Reject();
        var body=Unbase64Url(encoded,ReleaseReceiptLimit);
        CheckReceiptSignature(body,sig,spki);
        string raw=Utf8.GetString(body);
        var data=Fields(ReceiptCodec().DeserializeObject(raw),ReceiptFields);
        ReceiptVersion(data);
        if(Str(data,"releaseId")!=releaseId || Str(data,"extensionId")!=extensionId)throw Reject();
        var pins=new PinSet {
            BrowserPath=FixedPath(data,"browserPath",browserPath), BrowserHash=Str(data,"browserSha256"),
            AppPath=FixedPath(data,"appPath",appPath), AppHash=Str(data,"appSha256"),
            HelperPath=FixedPath(data,"helperPath",helperPath), HelperHash=Str(data,"helperSha256"),
            AsarPath=FixedPath(data,"asarPath",asarPath), AsarHash=Str(data,"asarSha256")
        };
        if(!ValidHex(pins.BrowserHash,64) || !ValidHex(pins.AppHash,64) || !ValidHex(pins.HelperHash,64) || !ValidHex(pins.AsarHash,64) ||
           new HashSet<string>(new[]{pins.BrowserPath,pins.AppPath,pins.HelperPath,pins.AsarPath},StringComparer.OrdinalIgnoreCase).Count!=4)throw Reject();
        // All fields are restricted to safe ASCII after validation. Only
        // paths contain a character requiring an escape (backslash).
        var canonical=new StringBuilder("{\"v\":2");
        for(int i=1;i<ReceiptFields.Length;i++)
        {
            var key=ReceiptFields[i];
            canonical.Append(",\"").Append(key).Append("\":\"").Append(Str(data,key).Replace("\\","\\\\")).Append('"');
        }
        if(raw!=canonical.Append('}').ToString())throw Reject();
        return pins;
    }
    private static PinSet Pins(string ownPath,string ownHash)
    {
        // An unsigned/v1 file cannot authorize anything. Explicit protected
        // provisioning is a prerequisite even to read the receipt.
        if(String.IsNullOrEmpty(ReleaseSpki) || !ReleaseToken(ReleaseId) ||
           !Same(CheckedReceiptPath(ReleaseHelperPath),ownPath))throw Reject();
        string file=CanonicalLocalFile(Path.Combine(Path.GetDirectoryName(ReleaseHelperPath),"noi-native-pins.json"));
        using(var input=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read))
        {
            if(input.Length<1 || input.Length>ReleaseReceiptLimit)throw Reject();
            var b=new byte[(int)input.Length];Fill(input,b);
            if(input.ReadByte()!=-1)throw Reject();
            const string scheme="chrome-extension://";
            var pins=ParseReleaseReceipt(b,ReleaseSpki,ReleaseId,Origin.Substring(scheme.Length),
                ReleaseBrowserPath,ReleaseAppPath,ReleaseHelperPath,ReleaseAsarPath);
            if(!Same(pins.HelperPath,ownPath) || pins.HelperHash!=ownHash)throw Reject();
            // The device app has already checked the four exact artifacts
            // once; no grant nonetheless relies on that caller's claim.
            // StandardPeer checks the actual browser for a one-shot host
            // and the actual app for a broker. Broker checks ASAR once.
            return pins;
        }
    }
    private static string CurrentSid()
    {
        using(var identity=WindowsIdentity.GetCurrent())
        {
            if(identity.User==null)throw Reject();
            return identity.User.Value;
        }
    }
    private static uint ServerPid(IntPtr pipe)
    {
        uint pid;
        if(pipe==IntPtr.Zero || Kernel.GetFileType(pipe)!=3 ||
          !Kernel.GetNamedPipeServerProcessId(pipe,out pid) || pid==0)throw Reject();
        return pid;
    }
    private static uint ClientPid(IntPtr pipe)
    {
        uint pid;
        if(pipe==IntPtr.Zero || Kernel.GetFileType(pipe)!=3 ||
          !Kernel.GetNamedPipeClientProcessId(pipe,out pid) || pid==0)throw Reject();
        return pid;
    }
    private sealed class Peer : IDisposable
    {
        private readonly SafeFileHandle process;
        private readonly Func<uint> identify;
        private readonly uint pid;
        // The helper digest in the signed v2 receipt covers this exact second pin.
        internal const string SecondaryPath=@"C:\Users\HuyHaySuy\.gologin\browser\orbita-browser-159\chrome.exe";
        internal const string SecondaryHash="cc17c1e5ebe6acfd51cb6d75c0ad556e12b4d5d02e9ef351ce88ccf078687f77";
        internal static string RequiredHash(string actual,string expected,string hash,bool browser)
        {
            if(Same(actual,expected))return hash;
            if(browser && Same(expected,SecondaryPath.Replace("browser-159","browser-156")) &&
               Same(actual,SecondaryPath))return SecondaryHash;
            throw Reject();
        }
        internal Peer(Func<uint> identify,string expectedPath,string expectedHash,bool browser=false)
        {
            this.identify=identify;
            pid=identify();
            uint peerSession,ownSession;
            if(!Kernel.ProcessIdToSessionId(pid,out peerSession) ||
               !Kernel.ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id,out ownSession) ||
               peerSession!=ownSession || ownSession==0)throw Reject();
            process=Kernel.OpenProcess(Query|Sync,false,pid);
            try
            {
                if(process==null || process.IsInvalid)throw Reject();
                EnsureLive();
                SafeFileHandle token;
                if(!Kernel.OpenProcessToken(process,TokenQuery,out token))throw Reject();
                using(token)
                using(var identity=new WindowsIdentity(token.DangerousGetHandle()))
                    if(identity.User==null || identity.User.Value!=CurrentSid())throw Reject();
                var path=new StringBuilder(1024);int capacity=path.Capacity;
                if(!Kernel.QueryFullProcessImageName(process,0,path,ref capacity))throw Reject();
                string actual=CanonicalLocalFile(path.ToString());
                string required=RequiredHash(actual,expectedPath,expectedHash,browser);
                if(!String.Equals(HashFile(actual),required,StringComparison.Ordinal))throw Reject();
                EnsureLive();
            }
            catch {if(process!=null)process.Dispose();throw;}
        }
        internal uint Id {get{return pid;}}
        internal long CreatedAt(){return SignerParentGate.Creation(process);}
        internal void EnsureLive()
        {
            // Holding the process handle plus a liveness/endpoint recheck
            // rejects a recycled PID after the original process has exited.
            if(identify()!=pid || Kernel.WaitForSingleObject(process,0)!=StillRunning)throw Reject();
        }
        internal uint VerifiedPid { get { EnsureLive(); return pid; } }
        internal string VerifiedCreated
        {
            get
            {
                EnsureLive();
                string created=ProcessCreated(process);
                EnsureLive();
                return created;
            }
        }
        public void Dispose(){process.Dispose();}
    }
    private static string ProcessCreated(SafeFileHandle process)
    {
        ProcessFileTime created,exited,kernel,user;
        if(!Kernel.GetProcessTimes(process,out created,out exited,out kernel,out user))throw Reject();
        ulong ticks=((ulong)created.High<<32)|created.Low;
        if(ticks==0 || ticks>Int64.MaxValue)throw Reject();
        return ticks.ToString(CultureInfo.InvariantCulture);
    }
    private static Peer StandardPeer(string expected,string hash,bool browser=false)
    {
        var input=Kernel.GetStdHandle(-10);
        var output=Kernel.GetStdHandle(-11);
        return new Peer(()=> {
            uint first=ServerPid(input),second=ServerPid(output);
            if(first!=second)throw Reject();
            return first;
        },expected,hash,browser);
    }
    // A one-shot, no-I/O check for the packaged, proof-only signer. Never
    // authorize from a claimed parent, path, named pipe, argv value or IPC.
    private static class SignerParentGate
    {
        internal const int DeadlineMs=9000;
        // This exact retained context is sealed by the signed helper digest.
        // An unrelated provisioner folder or missing Local State is NOT a
        // reason to create a new context, search the disk or change an ACL.
        private const string ContextRoot=@"C:\Users\HuyHaySuy\Noi-Release-Staging-67aca65c\release-tools\provision-final\ProvisionPack-USckYH\packages\gologin-ui-automation-win32-x64";
        private const string Session=ContextRoot+@"\provision-runtime\session";
        private const string LocalState=Session+@"\Local State";
        private const int BasicQuery=0x0400;
        private const uint ReadAttributesAndControl=0x00020080;
        private const uint OpenReparseWithDirectorySupport=0x02200000;
        private const uint OwnerAndDacl=0x00000005;

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicProcess
        {
            internal int ExitStatus;
            internal IntPtr Peb;
            internal UIntPtr Affinity;
            internal int Priority;
            internal UIntPtr Pid, Parent;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct FileInfoByHandle
        {
            internal uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh;
            internal uint WrittenLow, WrittenHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }
        [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetNamedPipeInfo(IntPtr pipe,out uint flags,IntPtr output,IntPtr input,IntPtr instances);
        [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetProcessTimes(SafeFileHandle process,out long created,out long exit,out long kernel,out long user);
        [DllImport("ntdll.dll",ExactSpelling=true)]
        private static extern int NtQueryInformationProcess(SafeFileHandle process,int kind,
            out BasicProcess info,uint length,out uint actual);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        private static extern SafeFileHandle CreateFileW(string path,uint mask,uint share,IntPtr security,
            uint disposition,uint flags,IntPtr template);
        [DllImport("kernel32.dll",SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle handle,out FileInfoByHandle info);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,ExactSpelling=true,SetLastError=true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,StringBuilder path,uint capacity,uint flags);
        [DllImport("advapi32.dll",ExactSpelling=true)]
        private static extern uint GetSecurityInfo(SafeFileHandle handle,uint kind,uint flags,out IntPtr owner,
            IntPtr group,out IntPtr dacl,IntPtr sacl,out IntPtr descriptor);
        [DllImport("advapi32.dll",ExactSpelling=true)]
        private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);

        internal static long Creation(SafeFileHandle handle)
        {
            long created,exit,kernel,user;
            if(handle==null || handle.IsInvalid ||
               !GetProcessTimes(handle,out created,out exit,out kernel,out user) || created<=0 ||
               Kernel.WaitForSingleObject(handle,0)!=StillRunning)throw Reject();
            return created;
        }
        private static uint Parent(SafeFileHandle process,uint expected)
        {
            var size=(uint)Marshal.SizeOf(typeof(BasicProcess));
            BasicProcess info;uint actual;
            if(process==null || process.IsInvalid || size!=6*IntPtr.Size ||
               NtQueryInformationProcess(process,0,out info,size,out actual)!=0 || actual!=size ||
               info.Pid.ToUInt64()!=expected || info.Parent.ToUInt64()==0 ||
               info.Parent.ToUInt64()>UInt32.MaxValue || info.Parent.ToUInt64()==expected)throw Reject();
            return (uint)info.Parent.ToUInt64();
        }
        private static void CheckLineage(uint helper,uint signer,uint desktop,uint helperParent,uint signerParent,
            long helperStart,long signerStart,long desktopStart)
        {
            if(helper==0 || signer==0 || desktop==0 || helper==signer || signer==desktop || desktop==helper ||
               helperParent!=signer || signerParent!=desktop || desktopStart<=0 ||
               !(desktopStart<signerStart && signerStart<helperStart))throw Reject();
        }
        private static void CheckPipeOwners(uint desktop,uint inputServer,uint outputServer,uint inputClient,
            uint outputClient,uint inputFlags,uint outputFlags)
        {
            // Electron creates both ends of each libuv pipe in the desktop
            // process. The signer forwards only the two inherited client ends.
            if(desktop==0 || inputServer!=desktop || outputServer!=desktop ||
               inputClient!=desktop || outputClient!=desktop || ((inputFlags|outputFlags)&1)!=0)throw Reject();
        }
        private static void Pipes(uint desktop)
        {
            var input=Kernel.GetStdHandle(-10);
            var output=Kernel.GetStdHandle(-11);
            uint a,b;
            if(input==output || !GetNamedPipeInfo(input,out a,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero) ||
               !GetNamedPipeInfo(output,out b,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero))throw Reject();
            CheckPipeOwners(desktop,ServerPid(input),ServerPid(output),ClientPid(input),ClientPid(output),a,b);
        }

        private static bool Allowed(string sid,string user)
        {
            return sid==user || sid=="S-1-5-18" || sid=="S-1-5-32-544" ||
                   sid=="S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
        }
        private static void CheckAcl(RawSecurityDescriptor raw,bool folder,bool dependency,bool personal,string user)
        {
            if(raw==null || String.IsNullOrEmpty(user) || raw.Owner==null ||
               !Allowed(raw.Owner.Value,user) || (personal && raw.Owner.Value!=user) ||
               (raw.ControlFlags&ControlFlags.DiscretionaryAclPresent)==0 ||
               raw.DiscretionaryAcl==null || raw.DiscretionaryAcl.Count==0)throw Reject();
            // Match the provisioner's public-metadata rules. Creating a
            // sibling in an ancestor is not permission to replace the target.
            int mask=dependency ? 0x500D0156 : 0x500D0150;
            foreach(GenericAce entry in raw.DiscretionaryAcl)
            {
                if((entry.AceFlags&AceFlags.InheritOnly)!=0)continue;
                var ace=entry as CommonAce;
                if(ace==null || ace.IsCallback || ace.SecurityIdentifier==null ||
                   (ace.AceQualifier!=AceQualifier.AccessAllowed && ace.AceQualifier!=AceQualifier.AccessDenied))
                    throw Reject();
                if(ace.AceQualifier==AceQualifier.AccessAllowed &&
                   !Allowed(ace.SecurityIdentifier.Value,user) && (ace.AccessMask&mask)!=0)throw Reject();
            }
            if(!new CommonSecurityDescriptor(folder,false,raw).IsDiscretionaryAclCanonical)throw Reject();
        }
        private static void MetadataAcl(SafeFileHandle file,bool folder,bool dependency,bool personal,string user)
        {
            IntPtr owner,dacl,descriptor;
            if(GetSecurityInfo(file,1,OwnerAndDacl,out owner,IntPtr.Zero,out dacl,IntPtr.Zero,out descriptor)!=0)
                throw Reject();
            try
            {
                if(owner==IntPtr.Zero || dacl==IntPtr.Zero || descriptor==IntPtr.Zero)throw Reject();
                uint n=GetSecurityDescriptorLength(descriptor);
                if(n<20 || n>131072)throw Reject();
                var bytes=new byte[(int)n];
                Marshal.Copy(descriptor,bytes,0,bytes.Length);
                CheckAcl(new RawSecurityDescriptor(bytes,0),folder,dependency,personal,user);
            }
            finally{if(descriptor!=IntPtr.Zero)Kernel.LocalFree(descriptor);}
        }
        private static void CheckMetadata(string expected,string actual,bool folder,uint flags,uint links,
            uint sizeHigh,uint sizeLow)
        {
            // FILE_ATTRIBUTE_REPARSE_POINT | DEVICE; no alternate path or
            // directory as file. One nonempty ordinary file, no hard links.
            if(!Same(actual,@"\\?\"+expected) || (flags&0x440)!=0 ||
               ((flags&0x10)!=0)!=folder ||
               (!folder && (links!=1 || sizeHigh!=0 || sizeLow==0 || sizeLow>1073741824)))throw Reject();
        }
        private static void SessionMetadata()
        {
            string root=Path.GetPathRoot(CheckedReceiptPath(LocalState));
            var volume=new DriveInfo(root);
            if(volume.DriveType!=DriveType.Fixed || !Same(volume.DriveFormat,"NTFS") ||
               !Same(Path.GetFullPath(LocalState),LocalState))throw Reject();
            string cursor=root,user=CurrentSid();
            string[] parts=LocalState.Substring(root.Length).Split('\\');
            var handles=new Stack<SafeFileHandle>();
            try
            {
                // Keep each existing component open without FILE_SHARE_DELETE
                // until the leaf's handle, physical path and ACL are checked.
                // READ_CONTROL | FILE_READ_ATTRIBUTES, never FILE_READ_DATA.
                for(int i=-1;i<parts.Length;i++)
                {
                    if(i>=0)cursor=Path.Combine(cursor,parts[i]);
                    bool folder=i!=parts.Length-1;
                    var handle=CreateFileW(cursor,ReadAttributesAndControl,folder?3u:1u,IntPtr.Zero,
                        3,OpenReparseWithDirectorySupport,IntPtr.Zero);
                    if(handle==null || handle.IsInvalid){if(handle!=null)handle.Dispose();throw Reject();}
                    handles.Push(handle);
                    FileInfoByHandle meta;
                    var name=new StringBuilder(550);
                    uint length=GetFinalPathNameByHandleW(handle,name,(uint)name.Capacity,0);
                    if(Kernel.GetFileType(handle.DangerousGetHandle())!=1 ||
                       !GetFileInformationByHandle(handle,out meta) || length==0 || length>=name.Capacity ||
                       length!=name.Length)throw Reject();
                    CheckMetadata(cursor,name.ToString(),folder,meta.Attributes,meta.Links,meta.SizeHigh,meta.SizeLow);
                    bool dependency=Same(cursor,ContextRoot) || cursor.StartsWith(ContextRoot+"\\",StringComparison.OrdinalIgnoreCase);
                    MetadataAcl(handle,folder,dependency,Same(cursor,Session) || !folder,user);
                }
            }
            finally{while(handles.Count>0)handles.Pop().Dispose();}
        }
        internal static void Verify(PinSet pins)
        {
            // Existing signed self/receipt gate ran first, before opening
            // either endpoint or this single immutable provisioning context.
            uint me=(uint)Process.GetCurrentProcess().Id;
            using(var self=Kernel.OpenProcess(BasicQuery|Sync,false,me))
            {
                uint signerId=Parent(self,me);
                using(var signerHandle=Kernel.OpenProcess(BasicQuery|Sync,false,signerId))
                {
                    uint desktopId=Parent(signerHandle,signerId);
                    Pipes(desktopId);
                    using(var desktop=StandardPeer(pins.AppPath,pins.AppHash))
                    using(var signer=new Peer(()=>Parent(self,me),pins.AppPath,pins.AppHash))
                    {
                        if(desktop.Id!=desktopId || signer.Id!=signerId)throw Reject();
                        CheckLineage(me,signerId,desktopId,Parent(self,me),Parent(signerHandle,signerId),
                            Creation(self),Creation(signerHandle),desktop.CreatedAt());
                        if(HashFile(pins.AsarPath)!=pins.AsarHash)throw Reject();
                        SessionMetadata();
                        CheckLineage(me,signerId,desktopId,Parent(self,me),Parent(signerHandle,signerId),
                            Creation(self),Creation(signerHandle),desktop.CreatedAt());
                        Pipes(desktopId);
                        signer.EnsureLive();desktop.EnsureLive();
                    }
                }
            }
        }
    }

    private static string PipeName()
    {
        using(var hash=SHA256.Create())
            return "noi.orbita.session."+Hex(hash.ComputeHash(Utf8.GetBytes(CurrentSid()))).Substring(0,32);
    }
    private static NamedPipeServerStream PrivateServer()
    {
        IntPtr descriptor;
        // Protected ACL, own Windows SID only, and kernel rejection of remote
        // pipe clients. Do not use an inherited Everyone-readable pipe ACL.
        if(!Kernel.ConvertStringSecurityDescriptorToSecurityDescriptor(
           "D:P(A;;GA;;;"+CurrentSid()+")",1,out descriptor,IntPtr.Zero))throw Reject();
        SafePipeHandle pipe;
        try
        {
            var sa=new SecurityAttributes {Length=Marshal.SizeOf(typeof(SecurityAttributes)),Descriptor=descriptor,Inherit=0};
            pipe=Kernel.CreateNamedPipe(@"\\.\pipe\"+PipeName(),0x00080003,0x00000008,1,2048,2048,1500,ref sa);
            if(pipe==null || pipe.IsInvalid){if(pipe!=null)pipe.Dispose();throw Reject();}
        }
        finally {Kernel.LocalFree(descriptor);}
        try{return new NamedPipeServerStream(PipeDirection.InOut,false,false,pipe);}
        catch {pipe.Dispose();throw;}
    }
    private static Dictionary<string,object> NativeRequest(object value)
    {
        var d=Fields(value,"v","op","clientId","hello");
        Version(d);
        string cid=Str(d,"clientId"),hello=Str(d,"hello");
        if(Str(d,"op")!="enroll" || !ValidHex(cid,32) || !ValidHex(hello,130) || !hello.StartsWith("04",StringComparison.Ordinal))throw Reject();
        return d;
    }

    private static Dictionary<string,object> BrokerRequest(object value)
    {
        var d=Fields(value,"v","op","clientId","hello","browserPid","browserCreated");
        NativeRequest(new Dictionary<string,object>{{"v",d["v"]},{"op",d["op"]},
            {"clientId",d["clientId"]},{"hello",d["hello"]}});
        if(!(d["browserPid"] is int) || (int)d["browserPid"]<=0)throw Reject();
        string created=Str(d,"browserCreated");
        long ticks;
        if(created.Length<1 || created.Length>19 || created[0]=='0' ||
           !Int64.TryParse(created,NumberStyles.None,CultureInfo.InvariantCulture,out ticks) || ticks<=0 ||
           ticks.ToString(CultureInfo.InvariantCulture)!=created)throw Reject();
        return d;
    }
    private static object Reply(object value)
    {
        var d=value as Dictionary<string,object>;
        if(d==null || !d.ContainsKey("ok") || !(d["ok"] is bool))throw Reject();
        if(!(bool)d["ok"]){
            Fields(d,"ok","error");
            // Never relay arbitrary app-provided strings to the extension.
            return new {ok=false,error=Str(d,"error")=="BRIDGE_OFF"?"BRIDGE_OFF":"UNAVAILABLE"};
        }
        Fields(d,"ok","hello","fingerprint","installationProof");
        string hello=Str(d,"hello"), fingerprint=Str(d,"fingerprint"), installationProof=Str(d,"installationProof");
        if(!ValidHex(hello,130) || !hello.StartsWith("04",StringComparison.Ordinal) ||
           !ValidHex(fingerprint,12) || !ValidHex(installationProof,128))throw Reject();
        return new {ok=true,hello=hello,fingerprint=fingerprint,installationProof=installationProof};
    }
    private static void Native(PinSet pins, Stream input, Stream output, string ownPath, string ownHash)
    {
        using(var limit=new Timer(_=>Environment.Exit(7),null,5500,Timeout.Infinite))
        using(var browser=StandardPeer(pins.BrowserPath,pins.BrowserHash,true))
        {
            var d=NativeRequest(Read(input));
            using(var pipe=new NamedPipeClientStream(".",PipeName(),PipeDirection.InOut,PipeOptions.None,TokenImpersonationLevel.Identification))
            {
                pipe.Connect(750);
                using(var broker=new Peer(()=>ServerPid(pipe.SafePipeHandle.DangerousGetHandle()),ownPath,ownHash))
                {
                    browser.EnsureLive();broker.EnsureLive();
                    // Identity comes only from the retained, verified browser handle.
                    uint browserPid=browser.VerifiedPid;
                    string browserCreated=browser.VerifiedCreated;
                    if(browserPid>Int32.MaxValue)throw Reject();
                    browser.EnsureLive();broker.EnsureLive();
                    Write(pipe,new {v=1,op="enroll",clientId=Str(d,"clientId"),hello=Str(d,"hello"),
                        browserPid=browserPid,browserCreated=browserCreated});
                    object reply=Reply(Read(pipe));
                    broker.EnsureLive();browser.EnsureLive();
                    Write(output,reply);
                }
            }
        }
    }
    private static void Broker(PinSet pins, Stream input, Stream output, string ownPath, string ownHash)
    {
        using(var app=StandardPeer(pins.AppPath,pins.AppHash))
        using(var watch=new Timer(_=>{try{app.EnsureLive();}catch{Environment.Exit(0);}},null,1200,1200))
        {
            // Before the pipe listens, verify the approved actual ASAR once
            // on this independently authenticated broker startup.
            if(HashFile(pins.AsarPath)!=pins.AsarHash)throw Reject();
            app.EnsureLive();
            for(;;)
            using(var server=PrivateServer())
            {
                server.WaitForConnection();
                try
                {
                    using(var client=new Peer(()=>ClientPid(server.SafePipeHandle.DangerousGetHandle()),ownPath,ownHash))
                    using(var deadline=new Timer(_=>Environment.Exit(8),null,5000,Timeout.Infinite))
                    {
                        // This endpoint has no browser-facing origin-only path.
                        // Its kernel client is the pinned native helper, which
                        // already authenticated both inherited Orbita pipes.
                        var d=BrokerRequest(Read(server));
                        app.EnsureLive();client.EnsureLive();
                        string requestId=Fresh();
                        Write(output,new {v=1,op="verified-native",requestId=requestId,origin=Origin,
                            clientId=Str(d,"clientId"),hello=Str(d,"hello"),
                            browserPid=(int)d["browserPid"],browserCreated=Str(d,"browserCreated")});
                        var response=Fields(Read(input),"requestId","response");
                        if(Str(response,"requestId")!=requestId)throw Reject();
                        app.EnsureLive();client.EnsureLive();
                        Write(server,Reply(response["response"]));
                    }
                }
                catch
                {
                    // Invalid/missing process provenance never becomes a grant.
                    // No diagnostics contain request content or system identity.
                }

            }
        }
    }
#if NOI_TEST
    private static bool TestReleaseReceipt()
    {
        // Public interoperability fixture from Node, with synthetic paths.
        const string publicSpki = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyiEp5Qo_GT0tOZADCkGi1FAbaXOfLLy6hwgoR5EGaDKYodtuLUuh-_UL_eaMSWmomjVZ8ci1iQJLmHKINw0Dmw";
        var receipt=Convert.FromBase64String("eyJ2IjoyLCJib2R5IjoiZXlKMklqb3lMQ0p5Wld4bFlYTmxTV1FpT2lKcGMyOXNZWFJsWkMxMFpYTjBMVEl6SWl3aVpYaDBaVzV6YVc5dVNXUWlPaUpoWVdGaFlXRmhZV0ZoWVdGaFlXRmhZV0ZoWVdGaFlXRmhZV0ZoWVdGaFlTSXNJbUp5YjNkelpYSlFZWFJvSWpvaVF6cGNYRlJsYzNSY1hFOXlZbWwwWVM1bGVHVWlMQ0ppY205M2MyVnlVMmhoTWpVMklqb2lNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNakl5TWpJeU1qSXlNaUlzSW1Gd2NGQmhkR2dpT2lKRE9seGNWR1Z6ZEZ4Y1lYQndMbVY0WlNJc0ltRndjRk5vWVRJMU5pSTZJak16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek16TXpNek1pTENKb1pXeHdaWEpRWVhSb0lqb2lRenBjWEZSbGMzUmNYSEpsYzI5MWNtTmxjMXhjVG05cFRtRjBhWFpsU0c5emRDNWxlR1VpTENKb1pXeHdaWEpUYUdFeU5UWWlPaUkwTkRRME5EUTBORFEwTkRRME5EUTBORFEwTkRRME5EUTBORFEwTkRRME5EUTBORFEwTkRRME5EUTBORFEwTkRRME5EUTBORFEwTkRRME5EUTBORFEwSWl3aVlYTmhjbEJoZEdnaU9pSkRPbHhjVkdWemRGeGNjbVZ6YjNWeVkyVnpYRnhoY0hBdVlYTmhjaUlzSW1GellYSlRhR0V5TlRZaU9pSTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFOVFUxTlRVMU5UVTFJbjAiLCJzaWduYXR1cmUiOiI2MmI0YTRmMWI5NzRmMzdmMGJkMWFiN2M0ODdjZWEwYzVhZjU3OGJkZDU0OTNhYjk1MDZjNDg0Nzc1ZjAzZGQ4NTU5OGYwNDVmYTNkY2Q5ZTMwOGIwZGMyNmMwZTY2YzYwOTYwMTI0YWQ5MzIyZDk0NmE1ZmQzZGE1YzM1MWRlMSJ9");
        var pins=ParseReleaseReceipt(receipt,publicSpki,"isolated-test-23",new string('a',32),
            @"C:\Test\Orbita.exe",@"C:\Test\app.exe",@"C:\Test\resources\NoiNativeHost.exe",@"C:\Test\resources\app.asar");
        if(pins.BrowserHash!=new string('2',64) || pins.HelperHash!=new string('4',64))return false;
        int rejected=0;
        try { ParseReleaseReceipt(receipt,publicSpki,"old-release",new string('a',32),
            @"C:\Test\Orbita.exe",@"C:\Test\app.exe",@"C:\Test\resources\NoiNativeHost.exe",@"C:\Test\resources\app.asar"); } catch { rejected++; }
        try { ParseReleaseReceipt(receipt,publicSpki,"isolated-test-23",new string('a',32),
            @"C:\Wrong\Orbita.exe",@"C:\Test\app.exe",@"C:\Test\resources\NoiNativeHost.exe",@"C:\Test\resources\app.asar"); } catch { rejected++; }
        receipt[receipt.Length-3]=(byte)(receipt[receipt.Length-3]=='9'?'8':'9');
        try { ParseReleaseReceipt(receipt,publicSpki,"isolated-test-23",new string('a',32),
            @"C:\Test\Orbita.exe",@"C:\Test\app.exe",@"C:\Test\resources\NoiNativeHost.exe",@"C:\Test\resources\app.asar"); } catch { rejected++; }
        try { ParseReleaseReceipt(Utf8.GetBytes("{\"v\":1}"),publicSpki,"isolated-test-23",new string('a',32),
            @"C:\Test\Orbita.exe",@"C:\Test\app.exe",@"C:\Test\resources\NoiNativeHost.exe",@"C:\Test\resources\app.asar"); } catch { rejected++; }
        return rejected==4;
    }
    private static bool TestBrowserIdentity()
    {
        string id=new string('a',32),hello="04"+new string('b',128);
        Func<object,object,Dictionary<string,object>> packet=(pid,created)=>
            new Dictionary<string,object>{{"v",1},{"op","enroll"},{"clientId",id},{"hello",hello},
                {"browserPid",pid},{"browserCreated",created}};
        BrokerRequest(packet(1,"133000000000000001"));
        BrokerRequest(packet(Int32.MaxValue,Int64.MaxValue.ToString(CultureInfo.InvariantCulture)));
        int rejected=0;
        foreach(object bad in new object[]{0,-1,"1",1.0,2147483648L})
            try{BrokerRequest(packet(bad,"133000000000000001"));}catch{rejected++;}
        foreach(object bad in new object[]{"0","01","-1","+1"," 1","1 ","1.0","9223372036854775808",1,null})
            try{BrokerRequest(packet(1,bad));}catch{rejected++;}
        try{NativeRequest(packet(1,"133000000000000001"));}catch{rejected++;}
        var missing=packet(1,"133000000000000001");missing.Remove("browserCreated");
        try{BrokerRequest(missing);}catch{rejected++;}
        var extra=packet(1,"133000000000000001");extra.Add("origin",Origin);
        try{BrokerRequest(extra);}catch{rejected++;}
        using(var wire=new MemoryStream())
        {
            Write(wire,packet(42,"133000000000000001"));wire.Position=0;
            var restored=BrokerRequest(Read(wire));
            if((int)restored["browserPid"]!=42 || Str(restored,"browserCreated")!="133000000000000001")return false;
        }
        // Inspect only the test's own process; no live browser/user inventory.
        using(var own=Process.GetCurrentProcess())
        using(var handle=Kernel.OpenProcess(Query|Sync,false,(uint)own.Id))
        {
            string actual=ProcessCreated(handle);
            if(actual!=own.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(CultureInfo.InvariantCulture))return false;
        }
        Console.WriteLine("PASS retained-handle FILETIME identity, broker framing and 18 invalid identity/schema cases");
        return rejected==18;
    }
    private static int SelfTest()
    {
        string primary=Peer.SecondaryPath.Replace("browser-159","browser-156");
        string hash=new string('a',64);
        if(Peer.RequiredHash(primary,primary,hash,true)!=hash ||
           Peer.RequiredHash(Peer.SecondaryPath,primary,hash,true)!=Peer.SecondaryHash)return 12;
        int denied=0;
        try{Peer.RequiredHash(Peer.SecondaryPath,primary,hash,false);}catch{denied++;}
        try{Peer.RequiredHash(Peer.SecondaryPath.Replace("-159","-158"),primary,hash,true);}catch{denied++;}
        try{Peer.RequiredHash(Peer.SecondaryPath,primary+".other",hash,true);}catch{denied++;}
        if(denied!=3)return 13;
        Console.WriteLine("PASS Orbita 156 and 159 restricted to exact browser peer paths and separate digests");
        if(!TestReleaseReceipt())return 10;
        if(!TestBrowserIdentity())return 11;
        int rejects=0;
        string id=new string('a',32),p="04"+new string('b',128);
        object valid=new Dictionary<string,object>{{"v",1},{"op","enroll"},{"clientId",id},{"hello",p}};
        NativeRequest(valid);
        try{NativeRequest(new Dictionary<string,object>{{"v",1},{"op","enroll"},{"clientId",id},{"hello",p},{"origin",Origin}});}catch{rejects++;}
        try{NativeRequest(new Dictionary<string,object>{{"v",1},{"op","start"},{"clientId",id},{"hello",p}});}catch{rejects++;}
        try{Reply(new Dictionary<string,object>{{"ok",true},{"hello","x"},{"fingerprint","000000000000"}});}catch{rejects++;}
        try{Read(new MemoryStream(new byte[]{255,255,255,255}));}catch{rejects++;}
        try{StandardPeer(@"C:\not-installed\Orbita.exe",new string('0',64));}catch{rejects++;}
        if(rejects!=5)return 9;
        Console.WriteLine("PASS native framing, exact app-only schema, unsigned action refusal, and non-browser stdio denied");
        return 0;
    }
#endif
    private static int Main(string[] args)
    {
#if NOI_TEST
        if(args.Length==1 && args[0]=="--self-test")return SelfTest();
#endif
        if(args.Length==1 && args[0]=="--verify-signer-parent")
        {
            try
            {
                using(var limit=new Timer(_=>Environment.Exit(7),null,SignerParentGate.DeadlineMs,Timeout.Infinite))
                {
                    if(String.IsNullOrEmpty(ReleaseSpki))throw Reject();
                    string path=CanonicalLocalFile(typeof(NoiNativeHost).Assembly.Location);
                    PinSet approved=Pins(path,HashFile(path));
                    SignerParentGate.Verify(approved);
                    return 0;
                }
            }
            catch{return 3;}
        }
        bool broker=args.Length==1 && args[0]=="--broker";
        if(!broker && (args.Length<1 || args.Length>2 || (args[0]!=Origin && args[0]!=Origin+"/")))return 2;
        try
        {
            if(String.IsNullOrEmpty(ReleaseSpki))throw Reject();
            string ownPath=CanonicalLocalFile(typeof(NoiNativeHost).Assembly.Location);
            string ownHash=HashFile(ownPath);
            PinSet pins=Pins(ownPath,ownHash);
            using(var input=Console.OpenStandardInput())using(var output=Console.OpenStandardOutput())
            {
                if(broker)Broker(pins,input,output,ownPath,ownHash);
                else Native(pins,input,output,ownPath,ownHash);
            }
            return 0;
        }
        catch
        {
            // Missing pins, unknown pipe, unsupported Orbita, or stopped app:
            // exit without trust. Never try HTTP/argv/path-only as fallback.
            return 3;
        }
    }
}
