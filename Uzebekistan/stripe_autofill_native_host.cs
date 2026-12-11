using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32;

public static class StripeAutofillNativeHost
{
    private const int AddressLinesPerProfile = 6;
    private const int LinesPerProfile = AddressLinesPerProfile + 1;
    private const int ResultCardsPerImport = 1;
    private const int MaxMessageBytes = 1024 * 1024;
    private const int AUDIT_PREFIX_LEN = 12;
    private const string MutexName = @"Local\StripeAutofillUzbekistanImportLock";
    private const string ResultsMutexName = @"Local\StripeAutofillResultsCardImportLock";
    private const string SuccessCardsMutexName = @"Local\StripeAutofillSuccessCardWriteLock";
    private const string AttemptEventsMutexName = @"Local\StripeAutofillAttemptEventsWriteLock";
    private const string OaicsLinksMutexName = @"Local\StripeAutofillOaicsLinksLock";
    private static string OaicsLinksFile { get { return ResolveBundleDataFile("SAF_OAICS_LINKS_FILE", Path.Combine("Link_pay", "link_result.txt")); } }
    private static string ResultsCardFile { get { return ResolveBundleDataFile("SAF_RESULTS_CARD_FILE", Path.Combine("chkrr", "chrome-extension-project", "results.txt")); } }

    private static string ResolveBundleDataFile(string variable, string relativePath)
    {
        string configured = Environment.GetEnvironmentVariable(variable);
        return ResolveBundleDataFile(AppContext.BaseDirectory, configured, relativePath);
    }

    internal static string ResolveResultsCardFile(string moduleDirectory, string overridePath)
    {
        return ResolveBundleDataFile(moduleDirectory, overridePath, Path.Combine("chkrr", "chrome-extension-project", "results.txt"));
    }

    internal static string ResolveOaicsLinksFile(string moduleDirectory, string overridePath)
    {
        return ResolveBundleDataFile(moduleDirectory, overridePath, Path.Combine("Link_pay", "link_result.txt"));
    }

    private static string ResolveBundleDataFile(string moduleDirectory, string configured, string relativePath)
    {
        string root = Directory.GetParent(Path.GetFullPath(moduleDirectory).TrimEnd(Path.DirectorySeparatorChar)).FullName;
        string path = string.IsNullOrWhiteSpace(configured) ? relativePath : configured;
        return Path.GetFullPath(Path.IsPathRooted(path) ? path : Path.Combine(root, path));
    }
    private const string AddressProvenanceFileName = "address_pattern_log.txt";
    private const string AddressQueueTransactionFileName = ".address_queue_transaction.json";
    private const string AddressQueueBillingBackupFileName = ".address_queue_transaction.billing.bak";
    private const string AddressQueueProvenanceBackupFileName = ".address_queue_transaction.provenance.bak";
    private const string SuccessCardsFileName = "success_card.txt";
    private const string AttemptEventsFileName = "attempt_events.jsonl";
    private const string AttemptEventsHmacVariable = "ATTEMPT_EVENTS_HMAC_KEY";
    private const string SheetStatusConfigFileName = "google_sheet_status_config.json";
    private const string SheetStatusAction = "update_google_sheet_status";
    private const string SheetCounterAction = "increment_google_sheet_counter";
    private const int SheetStatusSchemaVersion = 1;
    private const int SheetStatusTimeoutSeconds = 10;
    private const int SheetStatusMaxRetries = 2;
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
    private static readonly JavaScriptSerializer JsonSerializer = new JavaScriptSerializer();

    private sealed class AddressQueueTransaction
    {
        public int schemaVersion { get; set; }
        public string billingFile { get; set; }
        public string provenanceFile { get; set; }
        public string billingBackupFile { get; set; }
        public string provenanceBackupFile { get; set; }
        public string afterBillingSha256 { get; set; }
        public string afterProvenanceSha256 { get; set; }
    }

    public static int Main(string[] args)
    {
        try
        {
            string messageJson = Encoding.UTF8.GetString(ReadNativeMessage(Console.OpenStandardInput()));
            WriteNativeMessage(HandleMessage(messageJson));
            return 0;
        }
        catch (Exception ex)
        {
            WriteNativeMessage(BuildError(ex.Message));
            return 1;
        }
    }

    internal static string HandleMessage(string messageJson)
    {
        string action = ReadJsonStringValue(messageJson, "action");
        if (string.Equals(action, "appendSuccessCard", StringComparison.Ordinal))
        {
            return AppendSuccessCard(messageJson);
        }
        if (string.Equals(action, "appendAttemptEvent", StringComparison.Ordinal))
        {
            return AppendAttemptEvent(messageJson);
        }
        if (string.Equals(action, "appendAttemptStarted", StringComparison.Ordinal))
        {
            return AppendAttemptStarted(messageJson);
        }
        if (string.Equals(action, "appendAttemptResult", StringComparison.Ordinal))
        {
            return AppendAttemptResult(messageJson);
        }
        if (string.Equals(action, "saveOaicsLink", StringComparison.Ordinal)
            || string.Equals(action, "markOaicsLink", StringComparison.Ordinal))
        {
            Dictionary<string, object> request;
            if (!TryDeserializeDictionary(messageJson, out request))
            {
                return BuildError("Invalid link request.");
            }
            return OperateOaicsLink(OaicsLinksFile, action,
                GetStringValue(request, action == "saveOaicsLink" ? "url" : "identifier"));
        }
        if (string.Equals(action, "consumeNextCard", StringComparison.Ordinal))
        {
            return ConsumeNextCard();
        }
        if (string.Equals(action, "consumeResultsCards", StringComparison.Ordinal))
        {
            return ConsumeResultsCards();
        }
        if (string.Equals(action, "consumeUzbekistan", StringComparison.Ordinal))
        {
            return ConsumeUzbekistan();
        }
        return BuildWorkflowResponse(false, "invalid_action", "", 0, null);
    }

    private static bool TryGetOaicsIdentifier(string value, bool allowIdentifier, out string identifier)
    {
        identifier = "";
        string candidate = (value ?? "").Trim();
        if (Regex.IsMatch(candidate, @"\s")) return false;
        if (allowIdentifier)
        {
            Match direct = Regex.Match(candidate, @"^(?:oaics_)?([0-9a-f]{32})$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            if (direct.Success)
            {
                identifier = direct.Groups[1].Value.ToLowerInvariant();
                return true;
            }
            if (candidate.StartsWith("chatgpt.com/", StringComparison.Ordinal))
                candidate = "https://" + candidate;
        }

        Uri uri;
        if (!Uri.TryCreate(candidate, UriKind.Absolute, out uri)
            || !string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(uri.Host, "chatgpt.com", StringComparison.OrdinalIgnoreCase)
            || !string.IsNullOrEmpty(uri.UserInfo)
            || uri.Port != 443)
        {
            return false;
        }
        Match path = Regex.Match(uri.AbsolutePath, @"^/checkout/openai_llc/oaics_([0-9a-fA-F]{32})/?$", RegexOptions.CultureInvariant);
        if (!path.Success) return false;
        identifier = path.Groups[1].Value.ToLowerInvariant();
        return true;
    }

    internal static string OperateOaicsLink(string path, string action, string value)
    {
        bool save = action == "saveOaicsLink";
        string identifier;
        if ((!save && action != "markOaicsLink") || !TryGetOaicsIdentifier(value, !save, out identifier))
            return BuildOaicsResponse(false, "invalid_link", "");

        try
        {
            using (var mutex = new Mutex(false, OaicsLinksMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildOaicsResponse(false, "lock_timeout", "");

                    // Deny concurrent writers until the atomic replacement is complete.
                    using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                    using (var bytes = new MemoryStream())
                    {
                        stream.CopyTo(bytes);
                        string text = new UTF8Encoding(false, true).GetString(bytes.ToArray());
                        Match matchedLine = null;
                        Match matchedFields = null;
                        foreach (Match line in Regex.Matches(text, @"(?m)^[^\r\n]+"))
                        {
                            Match fields = Regex.Match(line.Value,
                                @"^\uFEFF?\s*(?:(?:[-*•]\s+|\d+[.)]\s+))?(?<value>\S+?)(?:\s+(?<marker>X|SUCCESS|FAIL))?\s*$",
                                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
                            string lineId;
                            if (fields.Success && TryGetOaicsIdentifier(fields.Groups["value"].Value, true, out lineId)
                                && string.Equals(lineId, identifier, StringComparison.Ordinal))
                            {
                                matchedLine = line;
                                matchedFields = fields;
                                break;
                            }
                        }

                        if (save && matchedLine != null) return BuildOaicsResponse(true, "already_exists", identifier);
                        if (!save && matchedLine == null) return BuildOaicsResponse(false, "not_found", identifier);

                        string updated;
                        if (save)
                        {
                            string newline = text.Contains("\r\n") ? "\r\n" : (text.Contains("\n") ? "\n" : Environment.NewLine);
                            string separator = text.Length == 0 || text.EndsWith(newline + newline, StringComparison.Ordinal)
                                ? "" : (text.EndsWith(newline, StringComparison.Ordinal) ? newline : newline + newline);
                            updated = text + separator + value.Trim() + newline + newline;
                        }
                        else
                        {
                            Group marker = matchedFields.Groups["marker"];
                            if (marker.Success && !string.Equals(marker.Value, "FAIL", StringComparison.OrdinalIgnoreCase))
                                return BuildOaicsResponse(true, "already_marked", identifier);
                            if (marker.Success)
                            {
                                int index = matchedLine.Index + marker.Index;
                                updated = text.Substring(0, index) + "X" + text.Substring(index + marker.Length);
                            }
                            else
                            {
                                int end = matchedLine.Index + matchedLine.Length;
                                while (end > matchedLine.Index && (text[end - 1] == ' ' || text[end - 1] == '\t')) end--;
                                updated = text.Substring(0, end) + " X" + text.Substring(end);
                            }
                        }
                        WriteAllTextAtomicallyWithRetry(path, updated);
                        return BuildOaicsResponse(true, save ? "saved" : "marked", identifier);
                    }
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }
        }
        catch (Exception ex)
        {
            return JsonSerializer.Serialize(new Dictionary<string, object> {
                { "ok", false }, { "code", "file_error" }, { "error", ex.Message }
            });
        }
    }

    private static string BuildOaicsResponse(bool ok, string code, string identifier)
    {
        return JsonSerializer.Serialize(new Dictionary<string, object> {
            { "ok", ok }, { "code", code }, { "identifier", identifier }
        });
    }

    private static string AppendSuccessCard(string messageJson)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            string line;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId)
                || !TryBuildSuccessCardLine(
                    ReadJsonStringValue(messageJson, "cardNumber"),
                    ReadJsonStringValue(messageJson, "expiry"),
                    out line))
            {
                return BuildWorkflowResponse(false, "card_save_failed", requestId, 1, null);
            }

            request["outcome"] = "success";
            request["failureReasonRaw"] = null;
            request["failureClass"] = null;
            request["countsAsFailure"] = false;
            request["source"] = "live_attempt";

            string successPath = Path.Combine(AppContext.BaseDirectory, SuccessCardsFileName);
            string attemptPath = GetAttemptEventsPath();
            DateTime waitStartedAt = DateTime.UtcNow;

            using (var attemptMutex = new Mutex(false, AttemptEventsMutexName))
            {
                bool attemptLocked = false;
                try
                {
                    try { attemptLocked = attemptMutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { attemptLocked = true; }
                    if (!attemptLocked)
                    {
                        return BuildWorkflowResponse(false, "attempt_event_lock_timeout", requestId, 1, null);
                    }

                    string eventLine;
                    long eventSequence;
                    string eventError;
                    bool eventAlreadySaved;
                    if (!TryBuildAttemptEventLine(
                        request,
                        attemptPath,
                        out eventLine,
                        out eventSequence,
                        out eventError,
                        out eventAlreadySaved))
                    {
                        return BuildWorkflowResponse(false, eventError, requestId, 1, null);
                    }

                    bool lifecycleResult = !string.IsNullOrWhiteSpace(GetStringValue(request, "attemptId"));
                    if (eventAlreadySaved && !lifecycleResult)
                    {
                        var duplicateFields = new Dictionary<string, object>();
                        duplicateFields["successCardsFile"] = successPath;
                        duplicateFields["attemptEventsFile"] = attemptPath;
                        duplicateFields["eventSequence"] = eventSequence;
                        duplicateFields["attemptId"] = ResolveAttemptId(request, eventSequence);
                        duplicateFields["deduplicated"] = true;
                        duplicateFields["lockWaitMs"] = (int)Math.Max(0, (DateTime.UtcNow - waitStartedAt).TotalMilliseconds);
                        return BuildWorkflowResponse(true, "card_and_attempt_already_saved", requestId, 1, duplicateFields);
                    }

                    using (var successMutex = new Mutex(false, SuccessCardsMutexName))
                    {
                        bool successLocked = false;
                        try
                        {
                            try { successLocked = successMutex.WaitOne(TimeSpan.FromSeconds(30)); }
                            catch (AbandonedMutexException) { successLocked = true; }
                            if (!successLocked)
                            {
                                return BuildWorkflowResponse(false, "card_save_failed", requestId, 1, null);
                            }
                            if (eventAlreadySaved)
                            {
                                // Success was recorded as soon as checkout completed.
                                // F9 still saves the card, without another result event.
                                bool cardSaved = false;
                                if (File.Exists(successPath))
                                {
                                    foreach (string savedLine in ReadAllLinesWithRetry(successPath))
                                    {
                                        if (string.Equals(savedLine.Trim(), line, StringComparison.Ordinal))
                                        {
                                            cardSaved = true;
                                            break;
                                        }
                                    }
                                }
                                if (!cardSaved) AppendLineWithRetry(successPath, line);
                            }
                            else
                            {
                                AppendSuccessAndAttemptAtomically(successPath, line, attemptPath, eventLine);
                            }
                        }
                        finally { if (successLocked) successMutex.ReleaseMutex(); }
                    }

                    var fields = new Dictionary<string, object>();
                    fields["successCardsFile"] = successPath;
                    fields["attemptEventsFile"] = attemptPath;
                    fields["eventSequence"] = eventSequence;
                    fields["attemptId"] = ResolveAttemptId(request, eventSequence);
                    fields["lockWaitMs"] = (int)Math.Max(0, (DateTime.UtcNow - waitStartedAt).TotalMilliseconds);
                    return BuildWorkflowResponse(true, "card_and_attempt_saved", requestId, 1, fields);
                }
                finally { if (attemptLocked) attemptMutex.ReleaseMutex(); }
            }
        }
        catch (InvalidDataException)
        {
            return BuildWorkflowResponse(false, "attempt_event_log_invalid", requestId, 1, null);
        }
        catch (UnauthorizedAccessException)
        {
            return BuildWorkflowResponse(false, "local_write_access_denied", requestId, 1, null);
        }
        catch (IOException)
        {
            return BuildWorkflowResponse(false, "local_write_io_failed", requestId, 1, null);
        }
        catch (Exception)
        {
            return BuildWorkflowResponse(false, "card_save_failed", requestId, 1, null);
        }
    }

    private static string AppendAttemptStarted(string messageJson)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId))
            {
                return BuildWorkflowResponse(false, "invalid_attempt_event", requestId, 1, null);
            }

            string pan;
            Dictionary<string, object> identityFields;
            string errorCode;
            if (!TryBuildAttemptIdentityFields(request, out pan, out identityFields, out errorCode))
            {
                return BuildWorkflowResponse(false, errorCode, requestId, 1, null);
            }
            identityFields["event_type"] = "attempt_started";

            string path = GetAttemptEventsPath();
            using (var mutex = new Mutex(false, AttemptEventsMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildWorkflowResponse(false, "attempt_event_lock_timeout", requestId, 1, null);

                    long lastSequence;
                    long existingSequence;
                    string existingAttemptId;
                    bool requestConflict;
                    bool startedFound;
                    ReadAttemptEventLogState(
                        path,
                        requestId,
                        "",
                        identityFields,
                        out lastSequence,
                        out existingSequence,
                        out existingAttemptId,
                        out requestConflict,
                        out startedFound);
                    if (requestConflict)
                    {
                        return BuildWorkflowResponse(false, "request_id_conflict", requestId, 1, null);
                    }

                    bool alreadySaved = existingSequence > 0;
                    long sequence = alreadySaved ? existingSequence : checked(lastSequence + 1);
                    string attemptId = alreadySaved ? existingAttemptId : Guid.NewGuid().ToString("D");
                    if (!alreadySaved)
                    {
                        string timestamp = DateTimeOffset.Now.ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture);
                        var attemptEvent = new Dictionary<string, object>();
                        attemptEvent["schema_version"] = 1;
                        attemptEvent["event_sequence"] = sequence;
                        attemptEvent["attempt_id"] = attemptId;
                        attemptEvent["request_id"] = requestId;
                        attemptEvent["event_type"] = "attempt_started";
                        attemptEvent["timestamp"] = timestamp;
                        attemptEvent["occurred_at"] = timestamp;
                        foreach (KeyValuePair<string, object> field in identityFields)
                        {
                            if (field.Key != "event_type") attemptEvent[field.Key] = field.Value;
                        }

                        string line = JsonSerializer.Serialize(attemptEvent);
                        if (ContainsUnsafePanSequence(attemptEvent))
                        {
                            return BuildWorkflowResponse(false, "attempt_event_pan_leak_blocked", requestId, 1, null);
                        }
                        AppendLineWithRetry(path, line);
                    }

                    var fields = new Dictionary<string, object>();
                    fields["attemptEventsFile"] = path;
                    fields["eventSequence"] = sequence;
                    fields["attemptId"] = attemptId;
                    fields["deduplicated"] = alreadySaved;
                    return BuildWorkflowResponse(
                        true,
                        alreadySaved ? "attempt_started_already_saved" : "attempt_started_saved",
                        requestId,
                        1,
                        fields);
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }
        }
        catch (InvalidDataException)
        {
            return BuildWorkflowResponse(false, "attempt_event_log_invalid", requestId, 1, null);
        }
        catch (UnauthorizedAccessException)
        {
            return BuildWorkflowResponse(false, "attempt_event_access_denied", requestId, 1, null);
        }
        catch (IOException)
        {
            return BuildWorkflowResponse(false, "attempt_event_io_failed", requestId, 1, null);
        }
        catch (Exception)
        {
            return BuildWorkflowResponse(false, "attempt_event_write_failed", requestId, 1, null);
        }
    }

    private static string AppendAttemptEvent(string messageJson)
    {
        return AppendAttemptResult(messageJson, false);
    }

    private static string AppendAttemptResult(string messageJson, bool requireAttemptId = true)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId))
            {
                return BuildWorkflowResponse(false, "invalid_attempt_event", requestId, 1, null);
            }
            if (requireAttemptId && !IsValidAttemptId(GetStringValue(request, "attemptId").Trim()))
            {
                return BuildWorkflowResponse(false, "attempt_id_invalid", requestId, 1, null);
            }
            string path = GetAttemptEventsPath();
            using (var mutex = new Mutex(false, AttemptEventsMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildWorkflowResponse(false, "attempt_event_lock_timeout", requestId, 1, null);

                    string line;
                    long sequence;
                    string errorCode;
                    bool alreadySaved;
                    if (!TryBuildAttemptEventLine(
                        request,
                        path,
                        out line,
                        out sequence,
                        out errorCode,
                        out alreadySaved))
                    {
                        return BuildWorkflowResponse(false, errorCode, requestId, 1, null);
                    }
                    if (!alreadySaved) AppendLineWithRetry(path, line);
                    var fields = new Dictionary<string, object>();
                    fields["attemptEventsFile"] = path;
                    fields["eventSequence"] = sequence;
                    fields["attemptId"] = ResolveAttemptId(request, sequence);
                    fields["deduplicated"] = alreadySaved;
                    bool lifecycleResult = !string.IsNullOrWhiteSpace(GetStringValue(request, "attemptId"));
                    return BuildWorkflowResponse(
                        true,
                        alreadySaved
                            ? (lifecycleResult ? "attempt_result_already_saved" : "attempt_event_already_saved")
                            : (lifecycleResult ? "attempt_result_saved" : "attempt_event_saved"),
                        requestId,
                        1,
                        fields);
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }
        }
        catch (InvalidDataException)
        {
            return BuildWorkflowResponse(false, "attempt_event_log_invalid", requestId, 1, null);
        }
        catch (UnauthorizedAccessException)
        {
            return BuildWorkflowResponse(false, "attempt_event_access_denied", requestId, 1, null);
        }
        catch (IOException)
        {
            return BuildWorkflowResponse(false, "attempt_event_io_failed", requestId, 1, null);
        }
        catch (Exception)
        {
            return BuildWorkflowResponse(false, "attempt_event_write_failed", requestId, 1, null);
        }
    }

    private static string ReadJsonStringValue(string messageJson, string propertyName)
    {
        string pattern = "\"" + Regex.Escape(propertyName) + "\"\\s*:\\s*\"([^\"]*)\"";
        Match match = Regex.Match(messageJson ?? "", pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        return match.Success ? match.Groups[1].Value : "";
    }

    private static string GetAttemptEventsPath()
    {
        string overridePath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        return Path.GetFullPath(string.IsNullOrWhiteSpace(overridePath)
            ? Path.Combine(AppContext.BaseDirectory, AttemptEventsFileName)
            : overridePath);
    }

    private static string FormatAttemptId(long sequence)
    {
        return "att-" + sequence.ToString("D6", CultureInfo.InvariantCulture);
    }

    private static string ResolveAttemptId(IDictionary<string, object> request, long sequence)
    {
        string requested = GetStringValue(request, "attemptId").Trim().ToLowerInvariant();
        return requested.Length == 0 ? FormatAttemptId(sequence) : requested;
    }

    private static bool IsValidAttemptId(string value)
    {
        Guid parsed;
        return Guid.TryParseExact(value ?? "", "D", out parsed)
            && string.Equals(parsed.ToString("D"), value, StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryBuildAttemptIdentityFields(
        Dictionary<string, object> request,
        out string pan,
        out Dictionary<string, object> stableFields,
        out string errorCode)
    {
        pan = OnlyDigits(GetStringValue(request, "cardNumber"));
        stableFields = new Dictionary<string, object>();
        errorCode = "invalid_attempt_event";

        int schemaVersion;
        int routeLength = 0;
        string expiry = GetStringValue(request, "expiry").Trim();
        string routePrefix = GetStringValue(request, "routePrefix").Trim();
        string source = GetStringValue(request, "source").Trim();
        if (!TryGetIntValue(request, "schemaVersion", out schemaVersion)
            || schemaVersion != 1
            || source != "live_attempt")
        {
            return false;
        }
        if (pan.Length != 16
            || !Regex.IsMatch(pan, @"\A[0-9]{16}\z", RegexOptions.CultureInvariant))
        {
            errorCode = "attempt_card_invalid";
            return false;
        }
        if (!Regex.IsMatch(expiry, @"\A(0[1-9]|1[0-2])/[0-9]{2}\z", RegexOptions.CultureInvariant))
        {
            errorCode = "attempt_expiry_invalid";
            return false;
        }
        object rawRouteLength;
        object rawRoutePrefix;
        bool hasRouteLength = request.TryGetValue("routeLength", out rawRouteLength)
            && rawRouteLength != null
            && !string.IsNullOrWhiteSpace(Convert.ToString(rawRouteLength, CultureInfo.InvariantCulture));
        bool hasRoutePrefix = request.TryGetValue("routePrefix", out rawRoutePrefix)
            && rawRoutePrefix != null
            && !string.IsNullOrWhiteSpace(Convert.ToString(rawRoutePrefix, CultureInfo.InvariantCulture));
        bool hasRoute = hasRouteLength || hasRoutePrefix;
        if (hasRoute)
        {
            if (!hasRouteLength || !hasRoutePrefix)
            {
                errorCode = "attempt_route_missing";
                return false;
            }
            if (!TryGetIntValue(request, "routeLength", out routeLength)
                || (routeLength != 8 && routeLength != 9 && routeLength != 10 && routeLength != 11)
                || routePrefix.Length != routeLength
                || !Regex.IsMatch(routePrefix, @"\A[0-9]+\z", RegexOptions.CultureInvariant))
            {
                errorCode = "attempt_route_invalid";
                return false;
            }
            if (!pan.StartsWith(routePrefix, StringComparison.Ordinal))
            {
                errorCode = "attempt_route_mismatch";
                return false;
            }
        }

        string secret = ReadAttemptHmacSecret();
        byte[] key = Encoding.UTF8.GetBytes(secret ?? "");
        if (key.Length < 32)
        {
            errorCode = "attempt_hmac_key_unavailable";
            return false;
        }

        string token;
        using (var hmac = new HMACSHA256(key))
        {
            byte[] digest = hmac.ComputeHash(Encoding.ASCII.GetBytes("pan-token:v1|" + pan));
            token = "hmac-sha256:v1:" + BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
        }
        Array.Clear(key, 0, key.Length);

        stableFields["audit_prefix_12"] = pan.Substring(0, AUDIT_PREFIX_LEN);
        stableFields["route_length"] = hasRoute ? (object)routeLength : null;
        stableFields["route_prefix"] = hasRoute ? (object)routePrefix : null;
        stableFields["expiry"] = expiry;
        stableFields["credential_token"] = token;
        stableFields["token_key_version"] = "v1";
        stableFields["source"] = source;
        errorCode = "";
        return true;
    }

    private static bool TryBuildAttemptEventLine(
        Dictionary<string, object> request,
        string path,
        out string line,
        out long sequence,
        out string errorCode,
        out bool alreadySaved)
    {
        line = "";
        sequence = 0;
        errorCode = "invalid_attempt_event";
        alreadySaved = false;

        string outcome = GetStringValue(request, "outcome").Trim().ToLowerInvariant();
        if (outcome != "success" && outcome != "failure")
        {
            return false;
        }

        string pan;
        Dictionary<string, object> identityFields;
        if (!TryBuildAttemptIdentityFields(request, out pan, out identityFields, out errorCode)) return false;

        bool countsAsFailure = GetBooleanValue(request, "countsAsFailure", false);
        string failureClass = GetStringValue(request, "failureClass").Trim();
        object rawValue;
        string failureReason = request.TryGetValue("failureReasonRaw", out rawValue) && rawValue != null
            ? SanitizeFailureReason(Convert.ToString(rawValue, CultureInfo.InvariantCulture)) : "";
        if (outcome == "success")
        {
            if (countsAsFailure || failureClass.Length != 0 || failureReason.Length != 0) return false;
        }
        else
        {
            bool nonCountingOfferOutcome = failureClass == "offer_unavailable" && !countsAsFailure;
            if ((!countsAsFailure && !nonCountingOfferOutcome)
                || !new HashSet<string>(StringComparer.Ordinal) {
                    "issuer_decline", "payment_authentication_failed", "unknown_failure", "offer_unavailable"
                }.Contains(failureClass)
                || failureReason.Length == 0)
            {
                errorCode = "attempt_failure_invalid";
                return false;
            }
        }

        string requestId = GetStringValue(request, "requestId");
        string requestedAttemptId = GetStringValue(request, "attemptId").Trim().ToLowerInvariant();
        bool lifecycleResult = requestedAttemptId.Length > 0;
        if (lifecycleResult && !IsValidAttemptId(requestedAttemptId))
        {
            errorCode = "attempt_id_invalid";
            return false;
        }
        var stableFields = new Dictionary<string, object>();
        if (lifecycleResult)
        {
            stableFields["event_type"] = "attempt_result";
            stableFields["status"] = outcome == "success" ? "success" : "fail";
        }
        stableFields["outcome"] = outcome;
        stableFields["failure_reason_raw"] = outcome == "failure" ? (object)failureReason : null;
        stableFields["failure_class"] = outcome == "failure" ? (object)failureClass : null;
        stableFields["counts_as_failure"] = outcome == "failure" && countsAsFailure;
        foreach (KeyValuePair<string, object> field in identityFields)
        {
            stableFields[field.Key] = field.Value;
        }

        long lastSequence;
        long existingSequence;
        string existingAttemptId;
        bool requestConflict;
        bool startedFound;
        ReadAttemptEventLogState(
            path,
            requestId,
            requestedAttemptId,
            stableFields,
            out lastSequence,
            out existingSequence,
            out existingAttemptId,
            out requestConflict,
            out startedFound);
        if (requestConflict)
        {
            errorCode = "request_id_conflict";
            return false;
        }
        if (lifecycleResult && !startedFound)
        {
            errorCode = "attempt_started_missing";
            return false;
        }
        if (existingSequence > 0)
        {
            sequence = existingSequence;
            alreadySaved = true;
            errorCode = "";
            return true;
        }

        sequence = checked(lastSequence + 1);
        var attemptEvent = new Dictionary<string, object>();
        attemptEvent["schema_version"] = 1;
        attemptEvent["event_sequence"] = sequence;
        attemptEvent["attempt_id"] = lifecycleResult ? requestedAttemptId : FormatAttemptId(sequence);
        attemptEvent["request_id"] = requestId;
        string timestamp = DateTimeOffset.Now.ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture);
        if (lifecycleResult) attemptEvent["timestamp"] = timestamp;
        attemptEvent["occurred_at"] = timestamp;
        foreach (KeyValuePair<string, object> field in stableFields)
        {
            attemptEvent[field.Key] = field.Value;
        }
        line = JsonSerializer.Serialize(attemptEvent);
        if (ContainsUnsafePanSequence(attemptEvent))
        {
            line = "";
            errorCode = "attempt_event_pan_leak_blocked";
            return false;
        }
        errorCode = "";
        return true;
    }

    private static bool ContainsUnsafePanSequence(IDictionary<string, object> attemptEvent)
    {
        foreach (KeyValuePair<string, object> field in attemptEvent)
        {
            // Derived identifiers can legitimately contain a run of 13+ numeric
            // characters. They are not card data and are validated separately.
            if (field.Value == null
                || field.Key == "credential_token"
                || field.Key == "attempt_id"
                || field.Key == "request_id"
                || field.Key == "event_sequence"
                || field.Key == "timestamp"
                || field.Key == "occurred_at")
            {
                continue;
            }
            string value = Convert.ToString(field.Value, CultureInfo.InvariantCulture) ?? "";
            if (Regex.IsMatch(value, @"[0-9]{13,}", RegexOptions.CultureInvariant)) return true;
        }
        return false;
    }

    private static string ReadAttemptHmacSecret()
    {
        return ResolveAttemptHmacSecret(AppContext.BaseDirectory, ReadLegacyAttemptHmacSecret);
    }

    internal static string ResolveAttemptHmacSecret(string moduleDirectory, Func<string> legacySecret)
    {
        string path = Path.Combine(moduleDirectory, ".attempt_hmac_key");
        try { File.GetAttributes(path); }
        catch (FileNotFoundException) { return legacySecret(); }
        catch (DirectoryNotFoundException) { return legacySecret(); }
        catch { return ""; }
        try { return File.ReadAllText(path, Encoding.UTF8); }
        catch { return ""; }
    }

    private static string ReadLegacyAttemptHmacSecret()
    {
        string secret = Environment.GetEnvironmentVariable(AttemptEventsHmacVariable);
        if (!string.IsNullOrWhiteSpace(secret)) return secret;
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey("Environment", false))
            {
                return Convert.ToString(key == null ? null : key.GetValue(AttemptEventsHmacVariable, null, RegistryValueOptions.DoNotExpandEnvironmentNames), CultureInfo.InvariantCulture) ?? "";
            }
        }
        catch { return ""; }
    }

    private static void AppendSuccessAndAttemptAtomically(
        string successPath,
        string successLine,
        string attemptPath,
        string attemptLine)
    {
        long successLength = File.Exists(successPath) ? new FileInfo(successPath).Length : -1;
        long attemptLength = File.Exists(attemptPath) ? new FileInfo(attemptPath).Length : -1;
        try
        {
            AppendLineWithRetry(successPath, successLine);
            AppendLineWithRetry(attemptPath, attemptLine);
        }
        catch
        {
            RestoreFileLength(successPath, successLength);
            RestoreFileLength(attemptPath, attemptLength);
            throw;
        }
    }

    private static void RestoreFileLength(string path, long originalLength)
    {
        if (originalLength < 0)
        {
            if (File.Exists(path)) File.Delete(path);
            return;
        }
        using (var stream = new FileStream(path, FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read))
        {
            stream.SetLength(originalLength);
            stream.Flush(true);
        }
    }

    private static string SanitizeFailureReason(string value)
    {
        string normalized = Regex.Replace(value ?? "", @"\s+", " ").Trim();
        normalized = Regex.Replace(
            normalized,
            @"(?<![0-9])(?:[0-9][ -]?){13,}(?![0-9])",
            "[redacted-pan]",
            RegexOptions.CultureInvariant
        );
        return normalized.Length <= 500 ? normalized : normalized.Substring(0, 500);
    }

    private static void ReadAttemptEventLogState(
        string path,
        string requestId,
        string targetAttemptId,
        IDictionary<string, object> expectedFields,
        out long lastSequence,
        out long existingSequence,
        out string existingAttemptId,
        out bool requestConflict,
        out bool startedFound)
    {
        lastSequence = 0;
        existingSequence = 0;
        existingAttemptId = "";
        requestConflict = false;
        startedFound = false;
        if (!File.Exists(path)) return;

        var observedRequestIds = new HashSet<string>(StringComparer.Ordinal);
        var startedAttemptIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var lifecycleEventKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long previous = 0;
        foreach (string rawLine in ReadAllLinesWithRetry(path))
        {
            if (string.IsNullOrWhiteSpace(rawLine)) continue;
            Dictionary<string, object> parsed;
            if (!TryDeserializeDictionary(rawLine, out parsed))
                throw new InvalidDataException("attempt_events.jsonl contains invalid JSON.");
            int schemaVersion;
            object sequenceValue;
            long current;
            if (!TryGetIntValue(parsed, "schema_version", out schemaVersion)
                || schemaVersion != 1
                || !parsed.TryGetValue("event_sequence", out sequenceValue)
                || !long.TryParse(Convert.ToString(sequenceValue, CultureInfo.InvariantCulture), NumberStyles.None, CultureInfo.InvariantCulture, out current)
                || current <= previous)
            {
                throw new InvalidDataException("attempt_events.jsonl sequence is invalid.");
            }

            string storedAttemptId = GetStringValue(parsed, "attempt_id").Trim().ToLowerInvariant();
            string storedEventType = GetStringValue(parsed, "event_type").Trim();
            if (storedEventType.Length > 0)
            {
                if (!IsValidAttemptId(storedAttemptId)
                    || (storedEventType != "attempt_started" && storedEventType != "attempt_result")
                    || !lifecycleEventKeys.Add(storedAttemptId + "|" + storedEventType))
                {
                    throw new InvalidDataException("attempt_events.jsonl lifecycle is invalid.");
                }
                if (storedEventType == "attempt_started")
                {
                    startedAttemptIds.Add(storedAttemptId);
                }
                else if (!startedAttemptIds.Contains(storedAttemptId))
                {
                    throw new InvalidDataException("attempt_events.jsonl result has no started event.");
                }
            }

            string storedRequestId = GetStringValue(parsed, "request_id");
            if (storedRequestId.Length > 0)
            {
                if (!IsValidWorkflowRequestId(storedRequestId)
                    || !observedRequestIds.Add(storedRequestId))
                {
                    throw new InvalidDataException("attempt_events.jsonl request_id is invalid or duplicated.");
                }
                if (string.Equals(storedRequestId, requestId, StringComparison.Ordinal))
                {
                    existingSequence = current;
                    existingAttemptId = storedAttemptId;
                    requestConflict = requestConflict
                        || !AttemptEventFieldsMatch(parsed, expectedFields)
                        || (targetAttemptId.Length > 0 && !string.Equals(storedAttemptId, targetAttemptId, StringComparison.OrdinalIgnoreCase));
                }
            }

            if (targetAttemptId.Length > 0
                && string.Equals(storedAttemptId, targetAttemptId, StringComparison.OrdinalIgnoreCase))
            {
                if (storedEventType == "attempt_started")
                {
                    startedFound = AttemptIdentityFieldsMatch(parsed, expectedFields);
                    if (!startedFound) requestConflict = true;
                }
                else if (storedEventType == "attempt_result")
                {
                    existingSequence = current;
                    existingAttemptId = storedAttemptId;
                    if (!AttemptEventFieldsMatch(parsed, expectedFields)) requestConflict = true;
                }
            }
            previous = current;
        }
        lastSequence = previous;
    }

    private static bool AttemptIdentityFieldsMatch(
        IDictionary<string, object> stored,
        IDictionary<string, object> expected)
    {
        string[] keys = {
            "audit_prefix_12", "route_length", "route_prefix", "expiry",
            "credential_token", "token_key_version", "source"
        };
        var identity = new Dictionary<string, object>();
        foreach (string key in keys)
        {
            object value;
            if (!expected.TryGetValue(key, out value)) return false;
            identity[key] = value;
        }
        return AttemptEventFieldsMatch(stored, identity);
    }

    private static bool AttemptEventFieldsMatch(
        IDictionary<string, object> stored,
        IDictionary<string, object> expected)
    {
        foreach (KeyValuePair<string, object> field in expected)
        {
            object actual;
            if (!stored.TryGetValue(field.Key, out actual))
            {
                // Legacy records verify the same credential through the HMAC.
                if (field.Key == "audit_prefix_12" && GetStringValue(stored, "event_type").Length == 0) continue;
                return false;
            }
            if (field.Value == null)
            {
                if (actual != null) return false;
                continue;
            }
            if (field.Value is int)
            {
                int actualNumber;
                if (!TryGetIntValue(stored, field.Key, out actualNumber)
                    || actualNumber != (int)field.Value)
                {
                    return false;
                }
                continue;
            }
            if (field.Value is bool)
            {
                if (!(actual is bool) || (bool)actual != (bool)field.Value) return false;
                continue;
            }
            if (!string.Equals(
                Convert.ToString(actual, CultureInfo.InvariantCulture),
                Convert.ToString(field.Value, CultureInfo.InvariantCulture),
                StringComparison.Ordinal))
            {
                return false;
            }
        }
        return true;
    }

    private static string UpdateGoogleSheetStatus(string messageJson)
    {
        string configPath = Path.Combine(AppContext.BaseDirectory, SheetStatusConfigFileName);
        using (var transport = new HttpClientSheetStatusTransport())
        {
            return UpdateGoogleSheetStatusWithDependencies(
                messageJson,
                configPath,
                transport,
                delegate(int delayMs) { Thread.Sleep(delayMs); }
            );
        }
    }

    internal static string UpdateGoogleSheetStatusWithDependencies(
        string messageJson,
        string configPath,
        ISheetStatusTransport transport,
        Action<int> delay)
    {
        Dictionary<string, object> request;
        if (!TryDeserializeDictionary(messageJson, out request))
        {
            return BuildWorkflowResponse(false, "invalid_request", "", 0, null);
        }

        string requestId = GetStringValue(request, "requestId");
        string action = GetStringValue(request, "action");
        bool isStatusAction = string.Equals(action, SheetStatusAction, StringComparison.Ordinal);
        bool isCounterAction = string.Equals(action, SheetCounterAction, StringComparison.Ordinal);
        int schemaVersion;
        if (!TryGetIntValue(request, "schemaVersion", out schemaVersion)
            || schemaVersion != SheetStatusSchemaVersion
            || (!isStatusAction && !isCounterAction)
            || !IsValidWorkflowRequestId(requestId))
        {
            return BuildWorkflowResponse(false, "invalid_request", requestId, 0, null);
        }

        string email = "";
        if (isStatusAction && !TryNormalizeEmail(GetStringValue(request, "email"), out email))
        {
            return BuildWorkflowResponse(false, "invalid_email", requestId, 0, null);
        }

        bool counterPreincremented = false;
        object counterPreincrementedValue;
        if (request.TryGetValue("counterPreincremented", out counterPreincrementedValue))
        {
            if (!isStatusAction || !(counterPreincrementedValue is bool))
            {
                return BuildWorkflowResponse(false, "invalid_request", requestId, 0, null);
            }
            counterPreincremented = (bool)counterPreincrementedValue;
        }

        SheetStatusConfig config;
        string configErrorCode;
        if (!TryLoadSheetStatusConfig(configPath, out config, out configErrorCode))
        {
            return BuildWorkflowResponse(false, configErrorCode, requestId, 0, null);
        }

        if (transport == null || delay == null)
        {
            return BuildWorkflowResponse(false, "invalid_config", requestId, 0, null);
        }

        var appsScriptRequest = new Dictionary<string, object>();
        appsScriptRequest["schemaVersion"] = SheetStatusSchemaVersion;
        appsScriptRequest["action"] = action;
        appsScriptRequest["requestId"] = requestId;
        if (isStatusAction)
        {
            appsScriptRequest["email"] = email;
            if (counterPreincremented)
            {
                appsScriptRequest["counterPreincremented"] = true;
            }
        }
        appsScriptRequest["secret"] = config.sharedSecret;
        string requestBody = JsonSerializer.Serialize(appsScriptRequest);

        int totalAttempts = config.maxRetries + 1;
        for (int attempt = 1; attempt <= totalAttempts; attempt++)
        {
            SheetTransportResponse transportResponse;
            try
            {
                transportResponse = transport.Send(
                    config.webAppUrl,
                    requestBody,
                    config.timeoutSeconds * 1000
                );
            }
            catch (Exception ex)
            {
                bool timedOut = ex is TimeoutException || ex is TaskCanceledException;
                bool networkFailure = ex is HttpRequestException || ex is WebException || ex is IOException;
                if (!timedOut && !networkFailure)
                {
                    return BuildWorkflowResponse(false, "invalid_response", requestId, attempt, null);
                }

                // A timed-out counter POST is ambiguous: Apps Script may already
                // have incremented I1 and only its response was lost. Do not create
                // overlapping executions by retrying that side effect. The extension
                // continues immediately and the later status request reconciles the
                // same requestId through the server-side deduplication history.
                if (timedOut && isCounterAction)
                {
                    return BuildWorkflowResponse(false, "timeout", requestId, attempt, null);
                }

                if (attempt < totalAttempts)
                {
                    delay(config.retryDelaysMs[attempt - 1]);
                    continue;
                }

                return BuildWorkflowResponse(
                    false,
                    timedOut ? "timeout" : "network_error",
                    requestId,
                    attempt,
                    null
                );
            }

            if (transportResponse == null)
            {
                return BuildWorkflowResponse(false, "invalid_response", requestId, attempt, null);
            }

            if (IsRetryableHttpStatus(transportResponse.StatusCode))
            {
                if (attempt < totalAttempts)
                {
                    delay(config.retryDelaysMs[attempt - 1]);
                    continue;
                }
                return BuildWorkflowResponse(false, "network_error", requestId, attempt, null);
            }

            if (transportResponse.StatusCode < 200 || transportResponse.StatusCode > 299)
            {
                return BuildWorkflowResponse(false, "invalid_response", requestId, attempt, null);
            }

            Dictionary<string, object> appsScriptResponse;
            if (!TryValidateAppsScriptResponse(
                transportResponse.Body,
                requestId,
                out appsScriptResponse))
            {
                return BuildWorkflowResponse(false, "invalid_response", requestId, attempt, null);
            }

            bool ok = (bool)appsScriptResponse["ok"];
            string code = GetStringValue(appsScriptResponse, "code");
            bool retryable = GetBooleanValue(appsScriptResponse, "retryable", false);
            if (!ok
                && string.Equals(code, "busy", StringComparison.Ordinal)
                && retryable
                && attempt < totalAttempts)
            {
                delay(config.retryDelaysMs[attempt - 1]);
                continue;
            }

            return BuildAppsScriptProxyResponse(appsScriptResponse, attempt);
        }

        return BuildWorkflowResponse(false, "network_error", requestId, totalAttempts, null);
    }

    private static bool TryLoadSheetStatusConfig(
        string configPath,
        out SheetStatusConfig config,
        out string errorCode)
    {
        config = null;
        errorCode = "invalid_config";
        if (string.IsNullOrWhiteSpace(configPath) || !File.Exists(configPath))
        {
            errorCode = "sheet_config_missing";
            return false;
        }

        try
        {
            config = JsonSerializer.Deserialize<SheetStatusConfig>(
                File.ReadAllText(configPath, Encoding.UTF8)
            );
        }
        catch (Exception)
        {
            errorCode = "invalid_config";
            return false;
        }

        if (config == null || config.schemaVersion != SheetStatusSchemaVersion)
        {
            errorCode = "invalid_config";
            return false;
        }
        if (!config.enabled)
        {
            errorCode = "sheet_feature_disabled";
            return false;
        }
        if (string.IsNullOrWhiteSpace(config.webAppUrl)
            || config.webAppUrl.IndexOf("REPLACE_", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            errorCode = "sheet_endpoint_missing";
            return false;
        }
        if (string.IsNullOrWhiteSpace(config.sharedSecret)
            || config.sharedSecret.IndexOf("REPLACE_", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            errorCode = "sheet_secret_missing";
            return false;
        }

        Uri endpoint;
        if (!Uri.TryCreate(config.webAppUrl, UriKind.Absolute, out endpoint)
            || !string.Equals(endpoint.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            errorCode = "invalid_config";
            return false;
        }
        if (config.timeoutSeconds != SheetStatusTimeoutSeconds
            || config.maxRetries != SheetStatusMaxRetries
            || config.retryDelaysMs == null
            || config.retryDelaysMs.Length != SheetStatusMaxRetries
            || config.retryDelaysMs[0] != 500
            || config.retryDelaysMs[1] != 1500)
        {
            errorCode = "invalid_config";
            return false;
        }

        return true;
    }

    private static bool TryValidateAppsScriptResponse(
        string json,
        string requestId,
        out Dictionary<string, object> response)
    {
        response = null;
        if (!TryDeserializeDictionary(json, out response))
        {
            return false;
        }

        int schemaVersion;
        object okValue;
        return TryGetIntValue(response, "schemaVersion", out schemaVersion)
            && schemaVersion == SheetStatusSchemaVersion
            && response.TryGetValue("ok", out okValue)
            && okValue is bool
            && !string.IsNullOrWhiteSpace(GetStringValue(response, "code"))
            && string.Equals(GetStringValue(response, "requestId"), requestId, StringComparison.Ordinal);
    }

    private static string BuildAppsScriptProxyResponse(
        Dictionary<string, object> appsScriptResponse,
        int attempts)
    {
        var fields = new Dictionary<string, object>();
        CopySafeResponseField(appsScriptResponse, fields, "row");
        CopySafeResponseField(appsScriptResponse, fields, "previousStatus");
        CopySafeResponseField(appsScriptResponse, fields, "currentStatus");
        CopySafeResponseField(appsScriptResponse, fields, "matchCount");
        CopySafeResponseField(appsScriptResponse, fields, "counterCell");
        CopySafeResponseField(appsScriptResponse, fields, "counterValue");
        CopySafeResponseField(appsScriptResponse, fields, "counterIncremented");
        CopySafeResponseField(appsScriptResponse, fields, "counterDeduplicated");
        fields["retryable"] = GetBooleanValue(appsScriptResponse, "retryable", false);

        return BuildWorkflowResponse(
            (bool)appsScriptResponse["ok"],
            GetStringValue(appsScriptResponse, "code"),
            GetStringValue(appsScriptResponse, "requestId"),
            attempts,
            fields
        );
    }

    private static string BuildWorkflowResponse(
        bool ok,
        string code,
        string requestId,
        int attempts,
        IDictionary<string, object> fields)
    {
        var response = new Dictionary<string, object>();
        response["schemaVersion"] = SheetStatusSchemaVersion;
        response["ok"] = ok;
        response["code"] = code ?? "invalid_response";
        response["requestId"] = requestId ?? "";
        response["attempts"] = Math.Max(0, attempts);
        response["retryable"] = false;

        if (fields != null)
        {
            foreach (KeyValuePair<string, object> field in fields)
            {
                response[field.Key] = field.Value;
            }
        }
        return JsonSerializer.Serialize(response);
    }

    private static void CopySafeResponseField(
        IDictionary<string, object> source,
        IDictionary<string, object> target,
        string key)
    {
        object value;
        if (source.TryGetValue(key, out value) && value != null)
        {
            target[key] = value;
        }
    }

    private static bool TryDeserializeDictionary(
        string json,
        out Dictionary<string, object> value)
    {
        value = null;
        if (string.IsNullOrWhiteSpace(json)) return false;
        try
        {
            value = JsonSerializer.DeserializeObject(json) as Dictionary<string, object>;
            return value != null;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static string GetStringValue(IDictionary<string, object> data, string key)
    {
        object value;
        return data != null
            && data.TryGetValue(key, out value)
            && value is string
            ? (string)value
            : "";
    }

    private static bool TryGetIntValue(
        IDictionary<string, object> data,
        string key,
        out int result)
    {
        result = 0;
        object value;
        if (data == null || !data.TryGetValue(key, out value) || value == null || value is bool)
        {
            return false;
        }
        try
        {
            result = Convert.ToInt32(value);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool GetBooleanValue(
        IDictionary<string, object> data,
        string key,
        bool fallback)
    {
        object value;
        return data != null
            && data.TryGetValue(key, out value)
            && value is bool
            ? (bool)value
            : fallback;
    }

    private static bool TryNormalizeEmail(string value, out string normalizedEmail)
    {
        normalizedEmail = (value ?? "").Trim().ToLowerInvariant();
        return Regex.IsMatch(
            normalizedEmail,
            @"\A[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
        );
    }

    private static bool IsValidWorkflowRequestId(string value)
    {
        return Regex.IsMatch(
            value ?? "",
            @"\Af9-[A-Za-z0-9._:-]{8,120}\z",
            RegexOptions.CultureInvariant
        );
    }

    private static bool IsRetryableHttpStatus(int statusCode)
    {
        return statusCode == 429 || (statusCode >= 500 && statusCode <= 599);
    }

    private static string ConsumeUzbekistan()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string billingPath = Path.Combine(root, "UZBEKISTAN.txt");
        string provenancePath = Path.Combine(root, AddressProvenanceFileName);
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
                    return BuildError("Timed out waiting for import lock.");
                }

                try
                {
                    RecoverAddressQueueTransaction(root);
                }
                catch (Exception ex)
                {
                    return BuildError("Address queue transaction recovery failed: " + ex.Message);
                }

                if (!File.Exists(billingPath))
                {
                    return BuildError("UZBEKISTAN.txt not found: " + billingPath);
                }
                if (!File.Exists(provenancePath))
                {
                    return BuildError(
                        "Address provenance not found: " + provenancePath
                    );
                }

                string[] billingLines = ReadAllLinesWithRetry(billingPath);
                if (billingLines.Length < LinesPerProfile)
                {
                    return BuildError(string.Format("UZBEKISTAN.txt has only {0} line(s). Need {1}: country plus {2} address line(s).", billingLines.Length, LinesPerProfile, AddressLinesPerProfile));
                }

                string[] selectedLines = Take(billingLines, LinesPerProfile);
                string countryValue = (selectedLines[0] ?? "").Trim();
                if (string.IsNullOrWhiteSpace(countryValue))
                {
                    return BuildError("Country line is empty in UZBEKISTAN.txt.");
                }

                string[] provenanceLines = ReadAllLinesWithRetry(provenancePath);
                try
                {
                    ValidateAddressProvenanceQueue(billingLines, provenanceLines);
                }
                catch (Exception ex)
                {
                    return BuildError("Address provenance validation failed: " + ex.Message);
                }

                string[] addressLines = Skip(selectedLines, 1);
                string[] remainingLines = Skip(billingLines, LinesPerProfile);
                string[] remainingProvenanceLines = Skip(provenanceLines, 1);

                CommitAddressQueueTransaction(
                    root,
                    billingPath,
                    provenancePath,
                    remainingLines,
                    remainingProvenanceLines
                );

                string billingText = string.Join(Environment.NewLine, addressLines);
                return BuildSuccess(
                    countryValue,
                    billingText,
                    addressLines,
                    remainingLines.Length,
                    billingPath,
                    lockWaitMs
                );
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

    internal static void PrepareAddressQueueTransaction(
        string root,
        string billingPath,
        string provenancePath,
        string[] afterBilling,
        string[] afterProvenance)
    {
        if (!string.Equals(Path.GetFileName(billingPath), "UZBEKISTAN.txt", StringComparison.Ordinal)
            || !string.Equals(Path.GetFileName(provenancePath), AddressProvenanceFileName, StringComparison.Ordinal))
        {
            throw new InvalidDataException("Address queue transaction targets unexpected files.");
        }
        string journalPath = Path.Combine(root, AddressQueueTransactionFileName);
        string billingBackupPath = Path.Combine(root, AddressQueueBillingBackupFileName);
        string provenanceBackupPath = Path.Combine(root, AddressQueueProvenanceBackupFileName);
        if (File.Exists(journalPath))
        {
            throw new InvalidDataException("An address queue transaction is already pending recovery.");
        }

        try
        {
            DeleteFileWithRetry(billingBackupPath);
            DeleteFileWithRetry(provenanceBackupPath);
            CopyFileAtomicallyWithRetry(billingPath, billingBackupPath);
            CopyFileAtomicallyWithRetry(provenancePath, provenanceBackupPath);

            var transaction = new AddressQueueTransaction
            {
                schemaVersion = 2,
                billingFile = Path.GetFileName(billingPath),
                provenanceFile = Path.GetFileName(provenancePath),
                billingBackupFile = AddressQueueBillingBackupFileName,
                provenanceBackupFile = AddressQueueProvenanceBackupFileName,
                afterBillingSha256 = ComputeSerializedLinesSha256(afterBilling),
                afterProvenanceSha256 = ComputeSerializedLinesSha256(afterProvenance)
            };
            WriteAllTextAtomicallyWithRetry(journalPath, JsonSerializer.Serialize(transaction));
        }
        catch
        {
            if (!File.Exists(journalPath))
            {
                try { DeleteFileWithRetry(billingBackupPath); } catch { }
                try { DeleteFileWithRetry(provenanceBackupPath); } catch { }
            }
            throw;
        }
    }

    internal static void RecoverAddressQueueTransaction(string root)
    {
        string journalPath = Path.Combine(root, AddressQueueTransactionFileName);
        string defaultBillingBackupPath = Path.Combine(root, AddressQueueBillingBackupFileName);
        string defaultProvenanceBackupPath = Path.Combine(root, AddressQueueProvenanceBackupFileName);
        if (!File.Exists(journalPath))
        {
            DeleteFileWithRetry(defaultBillingBackupPath);
            DeleteFileWithRetry(defaultProvenanceBackupPath);
            return;
        }

        AddressQueueTransaction transaction;
        try
        {
            transaction = JsonSerializer.Deserialize<AddressQueueTransaction>(
                ReadAllTextWithRetry(journalPath)
            );
        }
        catch (Exception ex)
        {
            throw new InvalidDataException("Address queue transaction journal is unreadable.", ex);
        }
        if (transaction == null
            || transaction.schemaVersion != 2
            || !string.Equals(transaction.billingFile, "UZBEKISTAN.txt", StringComparison.Ordinal)
            || !string.Equals(transaction.provenanceFile, AddressProvenanceFileName, StringComparison.Ordinal)
            || !string.Equals(transaction.billingBackupFile, AddressQueueBillingBackupFileName, StringComparison.Ordinal)
            || !string.Equals(transaction.provenanceBackupFile, AddressQueueProvenanceBackupFileName, StringComparison.Ordinal)
            || !Regex.IsMatch(transaction.afterBillingSha256 ?? "", @"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant)
            || !Regex.IsMatch(transaction.afterProvenanceSha256 ?? "", @"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Address queue transaction journal has an unsupported schema.");
        }

        string billingPath = Path.Combine(root, transaction.billingFile);
        string provenancePath = Path.Combine(root, transaction.provenanceFile);
        string billingBackupPath = Path.Combine(root, transaction.billingBackupFile);
        string provenanceBackupPath = Path.Combine(root, transaction.provenanceBackupFile);
        bool committed = File.Exists(billingPath)
            && File.Exists(provenancePath)
            && string.Equals(ComputeFileSha256(billingPath), transaction.afterBillingSha256, StringComparison.Ordinal)
            && string.Equals(ComputeFileSha256(provenancePath), transaction.afterProvenanceSha256, StringComparison.Ordinal);

        if (committed)
        {
            DeleteFileWithRetry(billingBackupPath);
            DeleteFileWithRetry(provenanceBackupPath);
            DeleteFileWithRetry(journalPath);
            return;
        }

        if (!File.Exists(billingBackupPath) || !File.Exists(provenanceBackupPath))
        {
            throw new InvalidDataException("Address queue transaction backup is missing.");
        }
        CopyFileAtomicallyWithRetry(billingBackupPath, billingPath);
        CopyFileAtomicallyWithRetry(provenanceBackupPath, provenancePath);
        DeleteFileWithRetry(journalPath);
        DeleteFileWithRetry(billingBackupPath);
        DeleteFileWithRetry(provenanceBackupPath);
    }

    private static void CommitAddressQueueTransaction(
        string root,
        string billingPath,
        string provenancePath,
        string[] afterBilling,
        string[] afterProvenance)
    {
        PrepareAddressQueueTransaction(
            root,
            billingPath,
            provenancePath,
            afterBilling,
            afterProvenance
        );
        try
        {
            WriteAllLinesAtomicallyWithRetry(provenancePath, afterProvenance);
            WriteAllLinesAtomicallyWithRetry(billingPath, afterBilling);
        }
        catch
        {
            RecoverAddressQueueTransaction(root);
            throw;
        }
        RecoverAddressQueueTransaction(root);
    }

    internal static void ValidateAddressProvenanceQueue(
        string[] billingLines,
        string[] provenanceLines)
    {
        if (billingLines == null || billingLines.Length == 0)
        {
            throw new InvalidDataException("Address queue is empty.");
        }
        if (billingLines.Length % LinesPerProfile != 0)
        {
            throw new InvalidDataException(
                string.Format(
                    "Address queue has {0} line(s); expected a multiple of {1}.",
                    billingLines.Length,
                    LinesPerProfile
                )
            );
        }
        int expectedProvenanceRows = billingLines.Length / LinesPerProfile;
        if (provenanceLines == null || provenanceLines.Length != expectedProvenanceRows)
        {
            throw new InvalidDataException(
                string.Format(
                    "Provenance has {0} row(s); expected {1} for the address queue.",
                    provenanceLines == null ? 0 : provenanceLines.Length,
                    expectedProvenanceRows
                )
            );
        }

        Dictionary<string, object> provenance;
        if (!TryDeserializeDictionary(provenanceLines[0], out provenance))
        {
            throw new InvalidDataException(
                "First provenance row is not a valid JSON object. Regenerate the address queue."
            );
        }

        int schemaVersion;
        if (!TryGetIntValue(provenance, "schema_version", out schemaVersion)
            || schemaVersion != 2)
        {
            throw new InvalidDataException("Unsupported provenance schema_version.");
        }
        if (!string.Equals(
            GetStringValue(provenance, "data_kind").Trim(),
            "synthetic_consistent",
            StringComparison.Ordinal))
        {
            throw new InvalidDataException("Unsupported provenance data_kind.");
        }
        string recordId = GetStringValue(provenance, "record_id").Trim();
        string expectedHash = GetStringValue(provenance, "block_sha256").Trim();
        if (!Regex.IsMatch(
            recordId,
            @"\Asyn-[0-9a-f]{16}-[0-9]{5,}\z",
            RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance record_id is invalid.");
        }
        if (!Regex.IsMatch(expectedHash, @"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance block_sha256 is invalid.");
        }

        string seed = GetStringValue(provenance, "seed").Trim();
        string pattern = GetStringValue(provenance, "pattern").Trim();
        string locationCode = GetStringValue(provenance, "location_code").Trim();
        string catalogHash = GetStringValue(provenance, "catalog_sha256").Trim();
        int sequence;
        if (!Regex.IsMatch(seed, @"\A[0-9]+\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance seed is invalid.");
        }
        if (!Regex.IsMatch(pattern, @"\A[UR][0-9]_[A-Z0-9_]+\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance pattern is invalid.");
        }
        if (!Regex.IsMatch(locationCode, @"\A[0-9]{6}\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance location_code is invalid.");
        }
        if (!Regex.IsMatch(catalogHash, @"\A[0-9a-f]{64}\z", RegexOptions.CultureInvariant))
        {
            throw new InvalidDataException("Provenance catalog_sha256 is invalid.");
        }
        if (!TryGetIntValue(provenance, "sequence", out sequence) || sequence <= 0)
        {
            throw new InvalidDataException("Provenance sequence is invalid.");
        }

        string[] selectedLines = Take(billingLines, LinesPerProfile);
        string actualHash = ComputeAddressBlockSha256(selectedLines);
        if (!string.Equals(expectedHash, actualHash, StringComparison.Ordinal))
        {
            throw new InvalidDataException(
                "First provenance row does not match the first seven-line address block."
            );
        }
    }

    internal static string ComputeAddressBlockSha256(string[] lines)
    {
        if (lines == null || lines.Length != LinesPerProfile)
        {
            throw new InvalidDataException(
                string.Format("Address block must contain exactly {0} lines.", LinesPerProfile)
            );
        }
        for (int index = 0; index < lines.Length; index++)
        {
            if (string.IsNullOrEmpty(lines[index])
                || lines[index].IndexOf('\r') >= 0
                || lines[index].IndexOf('\n') >= 0)
            {
                throw new InvalidDataException(
                    string.Format("Address block line {0} is empty or contains a newline.", index + 1)
                );
            }
        }

        byte[] payload = Encoding.UTF8.GetBytes(string.Join("\n", lines) + "\n");
        using (SHA256 sha256 = SHA256.Create())
        {
            byte[] hash = sha256.ComputeHash(payload);
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        }
    }

    private static string ConsumeResultsCards()
    {
        return ConsumeNextCard();
    }

    private static string ConsumeNextCard()
    {
        string resultsCardFile = GetResultsCardFile();
        DateTime waitStartedAt = DateTime.UtcNow;

        using (var mutex = new Mutex(false, ResultsMutexName))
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
                    return BuildError("Timed out waiting for card import lock.");
                }

                string normalizedCard;
                int routeLength;
                string routePrefix;
                int remainingLines;
                if (TryConsumeFirstValidResultsCard(
                    resultsCardFile,
                    out normalizedCard,
                    out routeLength,
                    out routePrefix,
                    out remainingLines))
                {
                    return BuildCardsSuccess(
                        normalizedCard,
                        1,
                        ResultCardsPerImport,
                        remainingLines,
                        resultsCardFile,
                        lockWaitMs,
                        "results.txt",
                        "",
                        "",
                        routeLength,
                        routePrefix
                    );
                }

                // Queue exhaustion must stop the caller; importing a card never
                // starts a generator or reads the audit log as a side effect.
                return BuildError(remainingLines > 0
                    ? "results.txt has no valid card data. Import stopped: " + resultsCardFile
                    : "results.txt is missing or empty. Import stopped: " + resultsCardFile);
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

    private static string GetResultsCardFile()
    {
        return ResultsCardFile;
    }

    internal static bool TryConsumeFirstValidResultsCard(
        string resultsCardFile,
        out string normalizedCard,
        out int routeLength,
        out string routePrefix,
        out int remainingLines)
    {
        normalizedCard = "";
        routeLength = 0;
        routePrefix = "";
        remainingLines = 0;

        if (!File.Exists(resultsCardFile))
        {
            return false;
        }

        string[] allLines = CompactNonEmptyLines(ReadAllLinesWithRetry(resultsCardFile));
        if (allLines.Length == 0)
        {
            WriteAllLinesWithRetry(resultsCardFile, new string[0]);
            return false;
        }

        for (int i = 0; i < allLines.Length; i++)
        {
            int candidateLength;
            string candidatePrefix;
            if (TryNormalizeCardLine(
                allLines[i],
                out normalizedCard,
                out candidateLength,
                out candidatePrefix))
            {
                var remaining = new List<string>(allLines);
                remaining.RemoveAt(i);
                WriteAllLinesWithRetry(resultsCardFile, remaining.ToArray());
                remainingLines = remaining.Count;
                routeLength = candidateLength;
                routePrefix = candidatePrefix;
                return true;
            }
        }

        // Preserve malformed rows for correction instead of silently deleting them.
        remainingLines = allLines.Length;
        return false;
    }

    private static bool TryNormalizeCardLine(string line, out string normalizedCard)
    {
        int routeLength;
        string routePrefix;
        return TryNormalizeCardLine(line, out normalizedCard, out routeLength, out routePrefix);
    }

    internal static bool TryNormalizeCardLine(
        string line,
        out string normalizedCard,
        out int routeLength,
        out string routePrefix)
    {
        normalizedCard = "";
        routeLength = 0;
        routePrefix = "";
        string raw = (line ?? "").Trim();
        if (raw.Length == 0)
        {
            return false;
        }

        string[] parts = raw.Split('|');
        // A fourth raw card field may be followed by both routing fields,
        // never a partial route that would otherwise be silently discarded.
        if (parts.Length == 5) return false;
        if (parts.Length >= 4)
        {
            if (!TryBuildNormalizedCard(parts[0], parts[1], parts[2], parts[3], out normalizedCard)) return false;
            if (parts.Length >= 6)
            {
                string pan = OnlyDigits(parts[0]);
                if (!int.TryParse(parts[4], NumberStyles.None, CultureInfo.InvariantCulture, out routeLength)
                    || (routeLength != 8 && routeLength != 9 && routeLength != 10 && routeLength != 11)
                    || parts[5].Length != routeLength
                    || !Regex.IsMatch(parts[5], @"\A[0-9]+\z", RegexOptions.CultureInvariant)
                    || !pan.StartsWith(parts[5], StringComparison.Ordinal))
                {
                    normalizedCard = "";
                    routeLength = 0;
                    return false;
                }
                routePrefix = parts[5];
            }
            return true;
        }

        if (parts.Length >= 3)
        {
            string[] expiryParts = (parts[1] ?? "").Trim().Split('/');
            if (expiryParts.Length != 2)
            {
                return false;
            }
            return TryBuildNormalizedCard(parts[0], expiryParts[0], expiryParts[1], parts[2], out normalizedCard);
        }

        return false;
    }

    private static bool TryBuildNormalizedCard(string number, string month, string year, string cvv, out string normalizedCard)
    {
        normalizedCard = "";

        string numberDigits = OnlyDigits(number);
        string monthDigits = OnlyDigits(month);
        string yearDigits = OnlyDigits(year);
        string cvvDigits = OnlyDigits(cvv);

        int monthNumber;
        if (numberDigits.Length < 12 || numberDigits.Length > 19)
        {
            return false;
        }
        if (!int.TryParse(monthDigits, out monthNumber) || monthNumber < 1 || monthNumber > 12)
        {
            return false;
        }
        if (yearDigits.Length == 4)
        {
            yearDigits = yearDigits.Substring(2, 2);
        }
        if (yearDigits.Length != 2)
        {
            return false;
        }
        if (cvvDigits.Length < 3 || cvvDigits.Length > 4)
        {
            return false;
        }

        normalizedCard = numberDigits + "|" + monthNumber.ToString("00") + "/" + yearDigits + "|" + cvvDigits;
        return true;
    }

    private static bool TryBuildSuccessCardLine(string number, string expiry, out string line)
    {
        line = "";
        string rawNumber = (number ?? "").Trim();
        string rawExpiry = (expiry ?? "").Trim();
        if (rawNumber.IndexOfAny(new char[] { '\r', '\n' }) >= 0
            || rawExpiry.IndexOfAny(new char[] { '\r', '\n' }) >= 0
            || !Regex.IsMatch(rawNumber, @"\A[0-9 ]+\z", RegexOptions.CultureInvariant)
            || !Regex.IsMatch(rawExpiry, @"\A(0[1-9]|1[0-2])/[0-9]{2}\z", RegexOptions.CultureInvariant))
        {
            return false;
        }

        string numberDigits = OnlyDigits(rawNumber);
        if (numberDigits.Length < 12 || numberDigits.Length > 19)
        {
            return false;
        }

        string monthDigits = rawExpiry.Substring(0, 2);
        string yearDigits = rawExpiry.Substring(3, 2);
        int monthNumber;
        if (!int.TryParse(monthDigits, out monthNumber) || monthNumber < 1 || monthNumber > 12)
        {
            return false;
        }

        var groupedNumber = new StringBuilder(numberDigits.Length + (numberDigits.Length / 4));
        for (int i = 0; i < numberDigits.Length; i++)
        {
            if (i > 0 && i % 4 == 0)
            {
                groupedNumber.Append(' ');
            }
            groupedNumber.Append(numberDigits[i]);
        }

        line = groupedNumber.ToString() + " " + monthNumber.ToString("00") + "/" + yearDigits;
        return true;
    }

    private static string OnlyDigits(string value)
    {
        string raw = value ?? "";
        var builder = new StringBuilder(raw.Length);
        for (int i = 0; i < raw.Length; i++)
        {
            if (char.IsDigit(raw[i]))
            {
                builder.Append(raw[i]);
            }
        }
        return builder.ToString();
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
        throw last ?? new IOException("Unable to read file: " + path);
    }

    private static string ReadAllTextWithRetry(string path)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            try
            {
                return File.ReadAllText(path, Encoding.UTF8);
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
        throw last ?? new IOException("Unable to read file: " + path);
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
        throw last ?? new IOException("Unable to write file: " + path);
    }

    private static void WriteAllLinesAtomicallyWithRetry(string path, string[] lines)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            string tempPath = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllLines(tempPath, lines ?? new string[0], Utf8NoBom);
                ReplaceFileAtomically(tempPath, path);
                return;
            }
            catch (IOException ex)
            {
                last = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
            }
            finally
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
            }
            Thread.Sleep(100);
        }
        throw last ?? new IOException("Unable to atomically write file: " + path);
    }

    private static void WriteAllTextAtomicallyWithRetry(string path, string text)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            string tempPath = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tempPath, text ?? "", Utf8NoBom);
                ReplaceFileAtomically(tempPath, path);
                return;
            }
            catch (IOException ex)
            {
                last = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
            }
            finally
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
            }
            Thread.Sleep(100);
        }
        throw last ?? new IOException("Unable to atomically write file: " + path);
    }

    private static void CopyFileAtomicallyWithRetry(string sourcePath, string destinationPath)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            string tempPath = destinationPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.Copy(sourcePath, tempPath, true);
                ReplaceFileAtomically(tempPath, destinationPath);
                return;
            }
            catch (IOException ex)
            {
                last = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
            }
            finally
            {
                try { if (File.Exists(tempPath)) File.Delete(tempPath); } catch { }
            }
            Thread.Sleep(100);
        }
        throw last ?? new IOException("Unable to atomically copy file: " + destinationPath);
    }

    private static string ComputeSerializedLinesSha256(string[] lines)
    {
        string[] safeLines = lines ?? new string[0];
        string text = safeLines.Length == 0
            ? ""
            : string.Join(Environment.NewLine, safeLines) + Environment.NewLine;
        using (SHA256 sha256 = SHA256.Create())
        {
            return BitConverter.ToString(sha256.ComputeHash(Utf8NoBom.GetBytes(text)))
                .Replace("-", "")
                .ToLowerInvariant();
        }
    }

    private static string ComputeFileSha256(string path)
    {
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (SHA256 sha256 = SHA256.Create())
        {
            return BitConverter.ToString(sha256.ComputeHash(stream))
                .Replace("-", "")
                .ToLowerInvariant();
        }
    }

    private static void ReplaceFileAtomically(string tempPath, string path)
    {
        if (File.Exists(path))
        {
            File.Replace(tempPath, path, null);
        }
        else
        {
            File.Move(tempPath, path);
        }
    }

    private static void DeleteFileWithRetry(string path)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
                return;
            }
            catch (IOException ex)
            {
                last = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                last = ex;
            }
            Thread.Sleep(100);
        }
        throw last ?? new IOException("Unable to delete file: " + path);
    }

    private static void AppendLineWithRetry(string path, string line)
    {
        Exception last = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            try
            {
                string directory = Path.GetDirectoryName(Path.GetFullPath(path));
                if (string.IsNullOrWhiteSpace(directory) || !Directory.Exists(directory))
                {
                    throw new DirectoryNotFoundException("The local log directory does not exist.");
                }
                using (var stream = new FileStream(
                    path,
                    FileMode.OpenOrCreate,
                    FileAccess.ReadWrite,
                    FileShare.Read | FileShare.Delete,
                    4096,
                    FileOptions.WriteThrough))
                {
                    string prefix = "";
                    if (stream.Length > 0)
                    {
                        stream.Seek(-1, SeekOrigin.End);
                        int lastByte = stream.ReadByte();
                        if (lastByte != '\n' && lastByte != '\r')
                        {
                            prefix = Environment.NewLine;
                        }
                    }
                    byte[] payload = Utf8NoBom.GetBytes(prefix + line + Environment.NewLine);
                    stream.Seek(0, SeekOrigin.End);
                    stream.Write(payload, 0, payload.Length);
                    stream.Flush(true);
                }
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
        throw last ?? new IOException("Unable to append local log file: " + path);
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

    private static string[] CompactNonEmptyLines(string[] lines)
    {
        List<string> result = new List<string>();
        for (int i = 0; i < lines.Length; i++)
        {
            string line = (lines[i] ?? "").Trim();
            if (line.Length > 0)
            {
                result.Add(line);
            }
        }
        return result.ToArray();
    }

    private static string BuildSuccess(
        string countryValue,
        string billingText,
        string[] billingLines,
        int remainingLines,
        string billingFile,
        int lockWaitMs)
    {
        var builder = new StringBuilder();
        builder.Append("{\"ok\":true");
        builder.Append(",\"countryKey\":\"").Append(JsonEscape(BuildCountryKey(countryValue))).Append("\"");
        builder.Append(",\"countryValue\":\"").Append(JsonEscape(countryValue)).Append("\"");
        builder.Append(",\"billingText\":\"").Append(JsonEscape(billingText)).Append("\"");
        builder.Append(",\"billingLines\":[");
        for (int i = 0; i < billingLines.Length; i++)
        {
            if (i > 0) builder.Append(",");
            builder.Append("\"").Append(JsonEscape(billingLines[i])).Append("\"");
        }
        builder.Append("]");
        builder.Append(",\"cardText\":\"\"");
        builder.Append(",\"remainingLines\":").Append(remainingLines);
        builder.Append(",\"remainingEntries\":").Append(remainingLines / LinesPerProfile);
        builder.Append(",\"billingFileName\":\"UZBEKISTAN.txt\"");
        builder.Append(",\"cardFileName\":\"\"");
        builder.Append(",\"scriptName\":\"\"");
        builder.Append(",\"billingFile\":\"").Append(JsonEscape(billingFile)).Append("\"");
        builder.Append(",\"cardFile\":\"\"");
        builder.Append(",\"scriptStdout\":\"\"");
        builder.Append(",\"scriptStderr\":\"\"");
        builder.Append(",\"lockWaitMs\":").Append(lockWaitMs);
        builder.Append("}");
        return builder.ToString();
    }

    private static string BuildCardsSuccess(
        string cardText,
        int importedLines,
        int requestedLines,
        int remainingLines,
        string resultsFile,
        int lockWaitMs,
        string source,
        string scriptStdout,
        string scriptStderr,
        int routeLength,
        string routePrefix)
    {
        var builder = new StringBuilder();
        builder.Append("{\"ok\":true");
        builder.Append(",\"cardText\":\"").Append(JsonEscape(cardText)).Append("\"");
        builder.Append(",\"importedLines\":").Append(importedLines);
        builder.Append(",\"requestedLines\":").Append(requestedLines);
        builder.Append(",\"remainingLines\":").Append(remainingLines);
        builder.Append(",\"resultsFile\":\"").Append(JsonEscape(resultsFile)).Append("\"");
        builder.Append(",\"source\":\"").Append(JsonEscape(source)).Append("\"");
        builder.Append(",\"scriptStdout\":\"").Append(JsonEscape(scriptStdout)).Append("\"");
        builder.Append(",\"scriptStderr\":\"").Append(JsonEscape(scriptStderr)).Append("\"");
        builder.Append(",\"lockWaitMs\":").Append(lockWaitMs);
        builder.Append(",\"routeLength\":").Append(routeLength > 0 ? routeLength.ToString(CultureInfo.InvariantCulture) : "null");
        builder.Append(",\"routePrefix\":").Append(routeLength > 0 ? "\"" + JsonEscape(routePrefix) + "\"" : "null");
        builder.Append("}");
        return builder.ToString();
    }

    private static string BuildCountryKey(string countryValue)
    {
        string raw = (countryValue ?? "").Trim().ToLowerInvariant();
        if (raw.Length == 0) return "imported-country";

        var builder = new StringBuilder(raw.Length);
        bool previousDash = false;
        foreach (char ch in raw)
        {
            if (char.IsLetterOrDigit(ch))
            {
                builder.Append(ch);
                previousDash = false;
                continue;
            }

            if (!previousDash)
            {
                builder.Append('-');
                previousDash = true;
            }
        }

        string key = builder.ToString().Trim('-');
        return key.Length == 0 ? "imported-country" : key;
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

    internal interface ISheetStatusTransport
    {
        SheetTransportResponse Send(string url, string jsonBody, int timeoutMs);
    }

    internal sealed class SheetTransportResponse
    {
        public SheetTransportResponse(int statusCode, string body)
        {
            StatusCode = statusCode;
            Body = body ?? "";
        }

        public int StatusCode { get; private set; }
        public string Body { get; private set; }
    }

    private sealed class HttpClientSheetStatusTransport : ISheetStatusTransport, IDisposable
    {
        private readonly HttpClient client;

        public HttpClientSheetStatusTransport()
        {
            var handler = new HttpClientHandler();
            handler.AllowAutoRedirect = true;
            client = new HttpClient(handler, true);
            client.Timeout = Timeout.InfiniteTimeSpan;
        }

        public SheetTransportResponse Send(string url, string jsonBody, int timeoutMs)
        {
            using (var cancellation = new CancellationTokenSource(timeoutMs))
            using (var content = new StringContent(jsonBody, Encoding.UTF8, "application/json"))
            {
                try
                {
                    using (HttpResponseMessage response = client
                        .PostAsync(url, content, cancellation.Token)
                        .GetAwaiter()
                        .GetResult())
                    {
                        string body = response.Content
                            .ReadAsStringAsync()
                            .GetAwaiter()
                            .GetResult();
                        return new SheetTransportResponse((int)response.StatusCode, body);
                    }
                }
                catch (TaskCanceledException ex)
                {
                    throw new TimeoutException("Google Apps Script request timed out.", ex);
                }
            }
        }

        public void Dispose()
        {
            client.Dispose();
        }
    }

    private sealed class SheetStatusConfig
    {
        public int schemaVersion { get; set; }
        public bool enabled { get; set; }
        public string webAppUrl { get; set; }
        public string sharedSecret { get; set; }
        public int timeoutSeconds { get; set; }
        public int maxRetries { get; set; }
        public int[] retryDelaysMs { get; set; }
    }

}
