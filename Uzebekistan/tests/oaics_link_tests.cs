using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;

public static class OaicsLinkTests
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly string A = new string('a', 32);
    private static readonly string B = new string('b', 32);
    private static readonly string C = new string('c', 32);

    private static string Link(string id, string query = "")
    {
        return "https://chatgpt.com/checkout/openai_llc/oaics_" + id + query;
    }

    private static string Read(string path) { return Encoding.UTF8.GetString(File.ReadAllBytes(path)); }

    private static Dictionary<string, object> Call(string path, string action, string value)
    {
        return Json.Deserialize<Dictionary<string, object>>(
            StripeAutofillNativeHost.OperateOaicsLink(path, action, value));
    }

    private static void Expect(string expected, Dictionary<string, object> response)
    {
        if (!response.ContainsKey("code") || (string)response["code"] != expected)
            throw new Exception("Expected " + expected + ", got " + Json.Serialize(response));
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new Exception(message);
    }

    public static int Main(string[] args)
    {
        if (args.Length == 3 && args[0] == "worker")
        {
            try
            {
                Expect("saved", Call(args[1], "saveOaicsLink", Link(args[2])));
                Dictionary<string, object> duplicate = Call(args[1], "saveOaicsLink", Link(A, "?parallel=1"));
                Assert((bool)duplicate["ok"], "parallel duplicate failed");
                return 0;
            }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
        }

        string root = Path.Combine(args[0], "oaics-fixture-" + Guid.NewGuid().ToString("N"));
        string path = Path.Combine(root, "link_result.txt");
        Directory.CreateDirectory(root);
        try
        {
            var utf8 = new UTF8Encoding(false);
            string original = "\uFEFF" + Link(A, "?first=1") + " X \r\n\r\n"
                + Link(B) + "  \r\n\r\nunrelated line\r\n";
            File.WriteAllText(path, original, utf8);
            Expect("already_exists", Call(path, "saveOaicsLink", Link(A, "?different=1")));
            Assert(Read(path) == original, "duplicate changed the file");
            Expect("already_marked", Call(path, "markOaicsLink", A));
            Expect("invalid_link", Call(path, "saveOaicsLink",
                "https://chatgpt.com/checkout/openai_llc/cs_live_fixture"));
            Expect("invalid_link", Call(path, "saveOaicsLink",
                "https://evil.example/checkout/openai_llc/oaics_" + C));
            Expect("invalid_link", Call(path, "saveOaicsLink", Link(C) + "?x=1\nunexpected"));
            Assert(Read(path) == original, "invalid input changed the file");
            Expect("saved", Call(path, "saveOaicsLink", Link(C, "?new=1")));
            string appended = Read(path);
            Assert(appended == original + "\r\n" + Link(C, "?new=1") + "\r\n\r\n",
                "append did not preserve content and blank-line format");

            // Change positions after F8; marking must find the ID, not an old line number.
            string reordered = Link(C, "?new=1") + "\t\r\n\r\n" + original;
            File.WriteAllText(path, reordered, utf8);
            Expect("marked", Call(path, "markOaicsLink", C));
            string marked = Read(path);
            Assert(marked == Link(C, "?new=1") + " X\t\r\n\r\n" + original,
                "wrong line or formatting changed");
            Expect("already_marked", Call(path, "markOaicsLink", C));
            Assert(Read(path) == marked, "marking twice changed the file");
            Expect("not_found", Call(path, "markOaicsLink", new string('d', 32)));
            File.WriteAllText(path, "chatgpt.com/checkout/openai_llc/oaics_" + B + "\r\n", utf8);
            Expect("already_exists", Call(path, "saveOaicsLink", Link(B, "?different=1")));
            Expect("marked", Call(path, "markOaicsLink", B));
            Assert(File.ReadAllText(path, utf8).EndsWith(" X\r\n"), "bare-host record was not marked");
            File.WriteAllText(path, Link(B) + " FAIL  \r\n", utf8);
            Expect("marked", Call(path, "markOaicsLink", B));
            Assert(File.ReadAllText(path, utf8) == Link(B) + " X  \r\n", "FAIL was not replaced");

            File.WriteAllText(path, "", utf8);
            var processes = new List<Process>();
            string executable = Assembly.GetExecutingAssembly().Location;
            for (int i = 0; i < 8; i++)
            {
                string id = i.ToString("x").PadLeft(32, '0');
                var info = new ProcessStartInfo(executable, "worker \"" + path + "\" " + id);
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardError = true;
                processes.Add(Process.Start(info));
            }
            foreach (Process process in processes)
            {
                process.WaitForExit();
                string error = process.StandardError.ReadToEnd();
                Assert(process.ExitCode == 0, "concurrent process failed: " + error);
                process.Dispose();
            }
            string result = File.ReadAllText(path, utf8);
            Assert(result.Split(new[] { Link(A) }, StringSplitOptions.None).Length - 1 == 1,
                "concurrent duplicate was appended more than once");
            for (int i = 0; i < 8; i++)
                Assert(result.Contains(Link(i.ToString("x").PadLeft(32, '0'))), "concurrent link lost");

            Expect("file_error", Call(Path.Combine(root, "missing.txt"), "saveOaicsLink", Link(A)));
            Console.WriteLine("PASS OAICS file format, ID deduplication, marking, validation, and concurrent writers");
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine("FAIL " + ex); return 1; }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
            if (Directory.Exists(root)) Directory.Delete(root);
        }
    }
}
