using System;
using System.IO;
using System.Text;
using System.Threading;

public static class PayPalSignupNativeHost
{
    private const int LinesPerProfile = 15;
    private const int MaxMessageBytes = 1024 * 1024;
    private const string MutexName = @"Local\PayPalSignupDataImportLock";
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);

    public static int Main(string[] args)
    {
        try
        {
            ReadNativeMessage(Console.OpenStandardInput());
            WriteNativeMessage(ConsumeData());
            return 0;
        }
        catch (Exception ex)
        {
            WriteNativeMessage(BuildError(ex.Message));
            return 1;
        }
    }

    private static string ConsumeData()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string dataPath = Path.Combine(root, "data.txt");
        DateTime waitStartedAt = DateTime.UtcNow;

        using (var mutex = new Mutex(false, MutexName))
        {
            bool locked = false;
            try
            {
                try
                {
                    locked = mutex.WaitOne(TimeSpan.FromSeconds(30));
                }
                catch (AbandonedMutexException)
                {
                    locked = true;
                }

                int lockWaitMs = (int)Math.Max(0, (DateTime.UtcNow - waitStartedAt).TotalMilliseconds);
                if (!locked)
                {
                    return BuildError("Timed out waiting for data.txt import lock.");
                }

                if (!File.Exists(dataPath))
                {
                    return BuildError("data.txt not found: " + dataPath);
                }

                string[] lines = ReadAllLinesWithRetry(dataPath);
                if (lines.Length < LinesPerProfile)
                {
                    return BuildError(string.Format("data.txt has only {0} line(s). Need {1}.", lines.Length, LinesPerProfile));
                }

                string[] profileLines = Take(lines, LinesPerProfile);
                string[] remainingLines = Skip(lines, LinesPerProfile);
                WriteAllLinesWithRetry(dataPath, remainingLines);

                string profileText = string.Join(Environment.NewLine, profileLines);
                return BuildSuccess(profileText, profileLines, remainingLines.Length, dataPath, lockWaitMs);
            }
            finally
            {
                if (locked)
                {
                    mutex.ReleaseMutex();
                }
            }
        }
    }

    private static byte[] ReadNativeMessage(Stream input)
    {
        byte[] lengthBytes = ReadExact(input, 4);
        if (lengthBytes.Length == 0)
        {
            throw new InvalidOperationException("No native message received.");
        }

        int length = BitConverter.ToInt32(lengthBytes, 0);
        if (length < 0 || length > MaxMessageBytes)
        {
            throw new InvalidOperationException("Invalid native message length.");
        }

        return ReadExact(input, length);
    }

    private static byte[] ReadExact(Stream stream, int length)
    {
        byte[] buffer = new byte[length];
        int offset = 0;
        while (offset < length)
        {
            int read = stream.Read(buffer, offset, length - offset);
            if (read <= 0)
            {
                if (offset == 0)
                {
                    return new byte[0];
                }
                throw new EndOfStreamException("Native message stream ended early.");
            }
            offset += read;
        }
        return buffer;
    }

    private static void WriteNativeMessage(string json)
    {
        byte[] payload = Encoding.UTF8.GetBytes(json);
        byte[] length = BitConverter.GetBytes(payload.Length);
        Stream output = Console.OpenStandardOutput();
        output.Write(length, 0, length.Length);
        output.Write(payload, 0, payload.Length);
        output.Flush();
    }

    private static string[] ReadAllLinesWithRetry(string path)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            try
            {
                return File.ReadAllLines(path, Encoding.UTF8);
            }
            catch (IOException ex)
            {
                last = ex;
                Thread.Sleep(100);
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
                Thread.Sleep(100);
            }
        }
        throw last ?? new IOException("Unable to read data.txt.");
    }

    private static void WriteAllLinesWithRetry(string path, string[] lines)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            try
            {
                File.WriteAllLines(path, lines, Utf8NoBom);
                return;
            }
            catch (IOException ex)
            {
                last = ex;
                Thread.Sleep(100);
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
                Thread.Sleep(100);
            }
        }
        throw last ?? new IOException("Unable to write data.txt.");
    }

    private static string[] Take(string[] lines, int count)
    {
        string[] result = new string[count];
        Array.Copy(lines, 0, result, 0, count);
        return result;
    }

    private static string[] Skip(string[] lines, int count)
    {
        int remaining = Math.Max(0, lines.Length - count);
        string[] result = new string[remaining];
        if (remaining > 0)
        {
            Array.Copy(lines, count, result, 0, remaining);
        }
        return result;
    }

    private static string BuildSuccess(string profileText, string[] profileLines, int remainingLines, string dataPath, int lockWaitMs)
    {
        var builder = new StringBuilder();
        builder.Append("{\"ok\":true");
        builder.Append(",\"profileText\":\"").Append(JsonEscape(profileText)).Append("\"");
        builder.Append(",\"profileLines\":[");
        for (int i = 0; i < profileLines.Length; i++)
        {
            if (i > 0) builder.Append(",");
            builder.Append("\"").Append(JsonEscape(profileLines[i])).Append("\"");
        }
        builder.Append("]");
        builder.Append(",\"remainingLines\":").Append(remainingLines);
        builder.Append(",\"dataFile\":\"").Append(JsonEscape(dataPath)).Append("\"");
        builder.Append(",\"lockWaitMs\":").Append(lockWaitMs);
        builder.Append("}");
        return builder.ToString();
    }

    private static string BuildError(string message)
    {
        return "{\"ok\":false,\"error\":\"" + JsonEscape(message) + "\"}";
    }

    private static string JsonEscape(string value)
    {
        if (value == null) return "";

        var builder = new StringBuilder(value.Length + 8);
        foreach (char ch in value)
        {
            switch (ch)
            {
                case '\\':
                    builder.Append("\\\\");
                    break;
                case '"':
                    builder.Append("\\\"");
                    break;
                case '\b':
                    builder.Append("\\b");
                    break;
                case '\f':
                    builder.Append("\\f");
                    break;
                case '\n':
                    builder.Append("\\n");
                    break;
                case '\r':
                    builder.Append("\\r");
                    break;
                case '\t':
                    builder.Append("\\t");
                    break;
                default:
                    if (ch < 32)
                    {
                        builder.Append("\\u").Append(((int)ch).ToString("x4"));
                    }
                    else
                    {
                        builder.Append(ch);
                    }
                    break;
            }
        }
        return builder.ToString();
    }
}
