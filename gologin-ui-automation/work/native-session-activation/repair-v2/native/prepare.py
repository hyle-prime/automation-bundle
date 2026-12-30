from pathlib import Path
src=Path('C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c/portable-e4b28bdc876f/desktop/NoiNativeHost.cs')
out=Path('C:/Users/HuyHaySuy/Downloads/gologin-ui-automation/work/native-session-activation/repair-v2/native')
import hashlib
assert hashlib.sha256(src.read_bytes()).hexdigest()=='a401ded157b37a24832346d3a245f0c190fa9d92611a36413f3cdd3b75a29a2e'
s=src.read_text(encoding='utf-8-sig'); (out/'NoiNativeHost.baseline.cs').write_text(s,encoding='utf-8')
def replace(a,b):
 global s
 assert s.count(a)==1, a[:80]
 s=s.replace(a,b)
replace('    private static class Kernel\n', '''    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessFileTime
    {
        internal uint Low, High;
    }
    private static class Kernel
''')
replace('        [DllImport("kernel32.dll", SetLastError=true)] internal static extern uint WaitForSingleObject', '''        [DllImport("kernel32.dll", SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetProcessTimes(SafeFileHandle process, out ProcessFileTime created,
            out ProcessFileTime exited, out ProcessFileTime kernel, out ProcessFileTime user);
        [DllImport("kernel32.dll", SetLastError=true)] internal static extern uint WaitForSingleObject''')
replace('        public void Dispose(){process.Dispose();}', '''        internal uint VerifiedPid { get { EnsureLive(); return pid; } }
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
        public void Dispose(){process.Dispose();}''')
replace('    private static Peer StandardPeer(string expected,string hash)', '''    private static string ProcessCreated(SafeFileHandle process)
    {
        ProcessFileTime created,exited,kernel,user;
        if(!Kernel.GetProcessTimes(process,out created,out exited,out kernel,out user))throw Reject();
        ulong ticks=((ulong)created.High<<32)|created.Low;
        if(ticks==0 || ticks>Int64.MaxValue)throw Reject();
        return ticks.ToString(CultureInfo.InvariantCulture);
    }
    private static Peer StandardPeer(string expected,string hash)''')
replace('    private static object Reply(object value)', '''    private static Dictionary<string,object> BrokerRequest(object value)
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
    private static object Reply(object value)''')
replace('                    Write(pipe,new {v=1,op="enroll",clientId=Str(d,"clientId"),hello=Str(d,"hello")});', '''                    // Identity comes only from the retained, verified browser handle.
                    uint browserPid=browser.VerifiedPid;
                    string browserCreated=browser.VerifiedCreated;
                    if(browserPid>Int32.MaxValue)throw Reject();
                    browser.EnsureLive();broker.EnsureLive();
                    Write(pipe,new {v=1,op="enroll",clientId=Str(d,"clientId"),hello=Str(d,"hello"),
                        browserPid=browserPid,browserCreated=browserCreated});''')
replace('                        var d=NativeRequest(Read(server));','                        var d=BrokerRequest(Read(server));')
replace('                        Write(output,new {v=1,op="verified-native",requestId=requestId,origin=Origin,clientId=Str(d,"clientId"),hello=Str(d,"hello")});', '''                        Write(output,new {v=1,op="verified-native",requestId=requestId,origin=Origin,
                            clientId=Str(d,"clientId"),hello=Str(d,"hello"),
                            browserPid=(int)d["browserPid"],browserCreated=Str(d,"browserCreated")});''')
replace('        if(!TestReleaseReceipt())return 10;', '''        if(!TestReleaseReceipt())return 10;
        if(!TestBrowserIdentity())return 11;''')
replace('    private static int SelfTest()', '''    private static bool TestBrowserIdentity()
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
    private static int SelfTest()''')
(out/'NoiNativeHost.cs').write_text(s,encoding='utf-8')
import difflib
(out/'native-session-identity.diff').write_text(''.join(difflib.unified_diff(src.read_text(encoding='utf-8-sig').splitlines(True),s.splitlines(True),fromfile='baseline',tofile='candidate')),encoding='utf-8')
