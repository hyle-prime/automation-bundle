using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

internal static class GlaChatGptNativeRelay
{
  private const int MaxNativeMessageBytes = 8 * 1024 * 1024;
  private const string AuthVersion = "1";
  private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
  private static readonly HashSet<string> AllowedPaths = new HashSet<string>(StringComparer.Ordinal)
  {
    "/extension-event",
    "/credential-request",
    "/registration-birthdate-input",
    "/registration-window-activation",
    "/totp-request",
    "/mfa-enrollment",
    "/mfa-enrollment-complete",
    "/login-result",
    "/claim-screenshot",
    "/student-workflow"
  };

  private static int Main()
  {
    var inputStream = Console.OpenStandardInput();
    var outputStream = Console.OpenStandardOutput();
    while (true)
    {
      try
      {
        Dictionary<string, object> input;
        if (!TryReadNativeMessage(inputStream, out input)) return 0;
        WriteNativeMessage(outputStream, ForwardToBridge(input));
      }
      catch
      {
        WriteNativeMessage(outputStream, new Dictionary<string, object>
        {
          { "ok", false },
          { "reason", "native_relay_error" }
        });
        return 0;
      }
    }
  }

  private static bool TryReadNativeMessage(Stream input, out Dictionary<string, object> message)
  {
    message = null;
    var first = input.ReadByte();
    if (first < 0) return false;
    var lengthBytes = new byte[4];
    lengthBytes[0] = (byte)first;
    if (!ReadExactly(input, lengthBytes, 1, 3)) throw new EndOfStreamException();
    var length = BitConverter.ToInt32(lengthBytes, 0);
    if (length <= 0 || length > MaxNativeMessageBytes) throw new InvalidDataException();
    var payloadBytes = new byte[length];
    if (!ReadExactly(input, payloadBytes, 0, length)) throw new EndOfStreamException();
    var json = Encoding.UTF8.GetString(payloadBytes);
    message = Json.DeserializeObject(json) as Dictionary<string, object>;
    if (message == null) throw new InvalidDataException();
    return true;
  }

  private static bool ReadExactly(Stream input, byte[] buffer, int offset, int count)
  {
    var end = offset + count;
    while (offset < end)
    {
      var read = input.Read(buffer, offset, end - offset);
      if (read <= 0) return false;
      offset += read;
    }
    return true;
  }

  private static Dictionary<string, object> ForwardToBridge(Dictionary<string, object> input)
  {
    var path = GetString(input, "path");
    if (!AllowedPaths.Contains(path))
    {
      return new Dictionary<string, object>
      {
        { "ok", false },
        { "reason", "unsupported_native_path" }
      };
    }

    var payload = GetObject(input, "payload") ?? new Dictionary<string, object>();
    var authState = ReadAuthState();
    if (authState == null)
    {
      return new Dictionary<string, object>
      {
        { "ok", false },
        { "reason", "native_auth_unavailable" }
      };
    }

    int port;
    long expiresAt;
    var secret = GetString(authState, "secret");
    if (!TryGetPort(authState, "port", out port)
      || !TryGetLong(authState, "expiresAt", out expiresAt)
      || expiresAt < CurrentUnixTimeMilliseconds()
      || string.IsNullOrWhiteSpace(secret))
    {
      return new Dictionary<string, object>
      {
        { "ok", false },
        { "reason", "native_auth_expired_or_invalid" }
      };
    }

    var url = "http://127.0.0.1:" + port + path;
    var body = Json.Serialize(payload);

    try
    {
      ServicePointManager.Expect100Continue = false;
      var request = (HttpWebRequest)WebRequest.Create(url);
      request.Method = "POST";
      request.ContentType = "application/json";
      var timeoutMs = RequestTimeoutMilliseconds(path);
      request.Timeout = timeoutMs;
      request.ReadWriteTimeout = timeoutMs;
      AddAuthenticationHeaders(request, secret, path, body);
      var bytes = Encoding.UTF8.GetBytes(body);
      request.ContentLength = bytes.Length;
      using (var stream = request.GetRequestStream())
      {
        stream.Write(bytes, 0, bytes.Length);
      }

      using (var response = (HttpWebResponse)request.GetResponse())
      {
        return ReadBridgeResponse(response);
      }
    }
    catch (WebException ex)
    {
      var response = ex.Response as HttpWebResponse;
      if (response != null) return ReadBridgeResponse(response);
      return new Dictionary<string, object>
      {
        { "ok", false },
        { "reason", "native_bridge_unreachable" }
      };
    }
    catch
    {
      return new Dictionary<string, object>
      {
        { "ok", false },
        { "reason", "native_bridge_error" }
      };
    }
  }

  private static int RequestTimeoutMilliseconds(string path)
  {
    return path == "/registration-window-activation"
      || path == "/registration-birthdate-input"
      || path == "/claim-screenshot"
      ? 30000
      : 10000;
  }

  private static Dictionary<string, object> ReadBridgeResponse(HttpWebResponse response)
  {
    string text;
    using (var stream = response.GetResponseStream())
    using (var reader = new StreamReader(stream ?? Stream.Null, Encoding.UTF8))
    {
      text = reader.ReadToEnd();
    }

    Dictionary<string, object> body = null;
    try
    {
      body = Json.DeserializeObject(text) as Dictionary<string, object>;
    }
    catch
    {
      body = null;
    }

    if (body == null) body = new Dictionary<string, object>();
    body["ok"] = ((int)response.StatusCode >= 200 && (int)response.StatusCode < 300);
    // Keep any endpoint-specific `status` value (for example "activated").
    // The relay transport status must not overwrite the bridge response schema.
    body["httpStatus"] = (int)response.StatusCode;
    body["transport"] = "native";
    return body;
  }

  private static void WriteNativeMessage(Stream output, Dictionary<string, object> message)
  {
    var json = Json.Serialize(message ?? new Dictionary<string, object>());
    var bytes = Encoding.UTF8.GetBytes(json);
    var length = BitConverter.GetBytes(bytes.Length);
    output.Write(length, 0, length.Length);
    output.Write(bytes, 0, bytes.Length);
    output.Flush();
  }

  private static Dictionary<string, object> ReadAuthState()
  {
    try
    {
      var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
#if AUTO_CREATE_NOI_COMPANION
      // The companion relay has a distinct identity and must never inherit a
      // legacy bridge's override from the browser process environment.
      var path = Path.Combine(localAppData, "GLA ChatGPT Login Helper", "bridge-auth-noi-companion.json");
#else
      var configuredPath = Environment.GetEnvironmentVariable("GLA_CHATGPT_BRIDGE_AUTH_PATH");
      var path = string.IsNullOrWhiteSpace(configuredPath)
        ? Path.Combine(localAppData, "GLA ChatGPT Login Helper", "bridge-auth.json")
        : configuredPath;
#endif
      // Read a single immutable generation. Share delete with the atomic
      // publisher and release the handle before parsing or doing any IPC.
      for (int attempt = 0; ; attempt++)
      {
        string snapshot;
        try
        {
          // Older publishers have no gate. For those, retain the atomic
          // snapshot path. A gate's mere existence never means it is held.
          using (var gate = File.Exists(path + ".gate")
            // Concurrent readers may share this handle. A publisher opens
            // for write, which is incompatible in either acquisition order.
            ? new FileStream(path + ".gate", FileMode.Open, FileAccess.Read, FileShare.Read)
            : null)
          using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
          using (var reader = new StreamReader(file, Encoding.UTF8))
            snapshot = reader.ReadToEnd();
        }
        catch (IOException error)
        {
          int code = error.HResult & 0xffff;
          if ((code != 32 && code != 33) || attempt >= 3) return null;
          System.Threading.Thread.Sleep(10 << attempt);
          continue;
        }
        return Json.DeserializeObject(snapshot) as Dictionary<string, object>;
      }
    }
    catch
    {
      return null;
    }
  }

  private static void AddAuthenticationHeaders(HttpWebRequest request, string secret, string path, string body)
  {
    var timestamp = CurrentUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture);
    var requestNonce = Guid.NewGuid().ToString("N");
    var canonical = string.Join("\n", new[]
    {
      AuthVersion,
      timestamp,
      requestNonce,
      "POST",
      path,
      Sha256Hex(body)
    });
    string signature;
    using (var hmac = new HMACSHA256(Convert.FromBase64String(secret)))
    {
      signature = Convert.ToBase64String(hmac.ComputeHash(Encoding.UTF8.GetBytes(canonical)));
    }
    request.Headers["X-GLA-Auth-Version"] = AuthVersion;
    request.Headers["X-GLA-Timestamp"] = timestamp;
    request.Headers["X-GLA-Request-Nonce"] = requestNonce;
    request.Headers["X-GLA-Signature"] = signature;
  }

  private static string Sha256Hex(string value)
  {
    byte[] hash;
    using (var sha = SHA256.Create())
    {
      hash = sha.ComputeHash(Encoding.UTF8.GetBytes(value ?? ""));
    }
    var result = new StringBuilder(hash.Length * 2);
    foreach (var item in hash) result.Append(item.ToString("x2", CultureInfo.InvariantCulture));
    return result.ToString();
  }

  private static long CurrentUnixTimeMilliseconds()
  {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
  }

  private static object GetValue(Dictionary<string, object> obj, string key)
  {
    object value;
    return obj != null && obj.TryGetValue(key, out value) ? value : null;
  }

  private static string GetString(Dictionary<string, object> obj, string key)
  {
    return Convert.ToString(GetValue(obj, key)) ?? "";
  }

  private static Dictionary<string, object> GetObject(Dictionary<string, object> obj, string key)
  {
    return GetValue(obj, key) as Dictionary<string, object>;
  }

  private static bool TryGetPort(Dictionary<string, object> obj, string key, out int port)
  {
    port = 0;
    var value = GetValue(obj, key);
    return value != null
      && int.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), out port)
      && port > 0
      && port <= 65535;
  }

  private static bool TryGetLong(Dictionary<string, object> obj, string key, out long value)
  {
    value = 0;
    var raw = GetValue(obj, key);
    return raw != null && long.TryParse(Convert.ToString(raw, CultureInfo.InvariantCulture), out value);
  }
}
