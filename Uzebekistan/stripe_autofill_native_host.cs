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
    private const string SuccessfulPaymentCardsMutexName = @"Local\StripeAutofillSuccessfulPaymentCardWriteLock";
    private const string AttemptEventsMutexName = @"Local\StripeAutofillAttemptEventsWriteLock";
    private const string OaicsLinksMutexName = @"Local\StripeAutofillOaicsLinksLock";
    private const string AutoCreateBindingsMutexName = @"Local\StripeAutofillAutoCreateBindingsLock";
    private const string AutoCreateSuccessAccountsMutexName = @"Local\StripeAutofillAutoCreateSuccessAccountsLock";
    private const string OaicsLinksFile = @"C:\New_folder\Code\python\Link_pay\link_result.txt";
    private const string ResultsCardFile = @"C:\New_folder\Code\python\chkrr\chrome-extension-project\results.txt";
    private const string AddressProvenanceFileName = "address_pattern_log.txt";
    private const string AddressQueueTransactionFileName = ".address_queue_transaction.json";
    private const string AddressQueueBillingBackupFileName = ".address_queue_transaction.billing.bak";
    private const string AddressQueueProvenanceBackupFileName = ".address_queue_transaction.provenance.bak";
    private const string SuccessCardsFileName = "success_card.txt";
    private const string SuccessfulPaymentCardsFileName = "the_thanh_cong.txt";
    private const string AttemptEventsFileName = "attempt_events.jsonl";
    private const string AutoCreateBindingsFileName = "auto_create_account_bindings.jsonl";
    private const string AutoCreateSuccessAccountsFileName = "success_accounts.txt";
    private const string AutoCreateSuccessPendingFileName = "auto_create_success_pending.jsonl";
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
        if (string.Equals(action, "appendSuccessfulPaymentCard", StringComparison.Ordinal))
        {
            return AppendSuccessfulPaymentCard(messageJson);
        }
        if (string.Equals(action, "persistAutoCreateAccountBinding", StringComparison.Ordinal))
        {
            return PersistAutoCreateAccountBindingAtPath(messageJson,
                Path.Combine(AppContext.BaseDirectory, AutoCreateBindingsFileName));
        }
        if (string.Equals(action, "appendAutoCreateSuccessAccount", StringComparison.Ordinal))
        {
            return AppendAutoCreateSuccessAccountAtPaths(messageJson,
                Path.Combine(AppContext.BaseDirectory, AutoCreateBindingsFileName),
                Path.Combine(AppContext.BaseDirectory, AutoCreateSuccessAccountsFileName),
                Path.Combine(AppContext.BaseDirectory, AutoCreateSuccessPendingFileName));
        }
        if (string.Equals(action, "reconcileAutoCreateSuccessAccounts", StringComparison.Ordinal))
        {
            return ReconcileAutoCreateSuccessAccountsAtPaths(messageJson,
                Path.Combine(AppContext.BaseDirectory, AutoCreateBindingsFileName),
                Path.Combine(AppContext.BaseDirectory, AutoCreateSuccessAccountsFileName),
                Path.Combine(AppContext.BaseDirectory, AutoCreateSuccessPendingFileName));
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
        if (action == "consumeThaiAddress" || action == "listThaiProvinces")
        {
            string database = Environment.GetEnvironmentVariable("SAF_THAI_ADDRESS_DB");
            if (string.IsNullOrWhiteSpace(database))
                database = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "thai_addresses.sqlite3");
            return HandleThaiAddressAction(messageJson, database);
        }
        if (string.Equals(action, "consumeUzbekistan", StringComparison.Ordinal))
        {
            return ConsumeUzbekistan();
        }
        return BuildWorkflowResponse(false, "invalid_action", "", 0, null);
    }

    private static bool IsValidAutoCreateJobId(string value)
    {
        return Regex.IsMatch(value ?? "", @"\A[A-Za-z0-9_-]{8,100}\z", RegexOptions.CultureInvariant);
    }

    private static bool IsValidAutoCreateProfileId(string value)
    {
        return Regex.IsMatch(value ?? "", @"\A[0-9a-f]{24}\z", RegexOptions.CultureInvariant);
    }

    private static bool TryValidateAutoCreateEmail(string value, out string email)
    {
        email = (value ?? "").Trim();
        string normalized;
        return TryNormalizeEmail(email, out normalized);
    }

    private static bool TryReadAutoCreateBindings(
        string path,
        out Dictionary<string, string> bindings)
    {
        bindings = new Dictionary<string, string>(StringComparer.Ordinal);
        var profileEmails = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (!File.Exists(path)) return true;
        foreach (string rawLine in ReadAllLinesWithRetry(path))
        {
            if (string.IsNullOrWhiteSpace(rawLine)) continue;
            Dictionary<string, object> parsed;
            int schemaVersion;
            string email;
            string jobId;
            string profileId;
            if (!TryDeserializeDictionary(rawLine, out parsed)
                || !TryGetIntValue(parsed, "schemaVersion", out schemaVersion)
                || schemaVersion != 1
                || !IsValidAutoCreateJobId(jobId = GetStringValue(parsed, "jobId"))
                || !IsValidAutoCreateProfileId(profileId = GetStringValue(parsed, "profileId"))
                || !TryValidateAutoCreateEmail(GetStringValue(parsed, "email"), out email))
            {
                bindings = null;
                return false;
            }
            string existing;
            string boundValue = profileId + ":" + email;
            string profileEmail;
            if (profileEmails.TryGetValue(profileId, out profileEmail)
                && !string.Equals(profileEmail, email, StringComparison.OrdinalIgnoreCase))
            {
                bindings = null;
                return false;
            }
            profileEmails[profileId] = email;
            if (bindings.TryGetValue(jobId, out existing)
                && !string.Equals(existing, boundValue, StringComparison.OrdinalIgnoreCase))
            {
                bindings = null;
                return false;
            }
            bindings[jobId] = boundValue;
        }
        return true;
    }

    private static bool TryReadAutoCreatePending(string path, out Dictionary<string, string> pending)
    {
        pending = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!File.Exists(path)) return true;
        foreach (string rawLine in ReadAllLinesWithRetry(path))
        {
            if (string.IsNullOrWhiteSpace(rawLine)) continue;
            Dictionary<string, object> record;
            int schemaVersion;
            string jobId;
            string profileId;
            if (!TryDeserializeDictionary(rawLine, out record)
                || !TryGetIntValue(record, "schemaVersion", out schemaVersion) || schemaVersion != 1
                || !IsValidAutoCreateJobId(jobId = GetStringValue(record, "jobId"))
                || !IsValidAutoCreateProfileId(profileId = GetStringValue(record, "profileId")))
            {
                pending = null;
                return false;
            }
            string existing;
            if (pending.TryGetValue(jobId, out existing)
                && !string.Equals(existing, profileId, StringComparison.Ordinal))
            {
                pending = null;
                return false;
            }
            pending[jobId] = profileId;
        }
        return true;
    }

    private static void WriteAutoCreatePending(string path, IDictionary<string, string> pending)
    {
        var lines = new List<string>();
        foreach (KeyValuePair<string, string> item in pending)
        {
            var record = new Dictionary<string, object>();
            record["schemaVersion"] = 1;
            record["jobId"] = item.Key;
            record["profileId"] = item.Value;
            lines.Add(JsonSerializer.Serialize(record));
        }
        WriteAllLinesAtomicallyWithRetry(path, lines.ToArray());
    }

    internal static string PersistAutoCreateAccountBindingAtPath(string messageJson, string bindingPath)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            string email;
            string jobId;
            string profileId;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId)
                || !IsValidAutoCreateJobId(jobId = GetStringValue(request, "jobId"))
                || !IsValidAutoCreateProfileId(profileId = GetStringValue(request, "profileId"))
                || !TryValidateAutoCreateEmail(GetStringValue(request, "email"), out email))
            {
                return BuildWorkflowResponse(false, "invalid_account_binding", requestId, 1, null);
            }

            using (var mutex = new Mutex(false, AutoCreateBindingsMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildWorkflowResponse(false, "account_binding_lock_timeout", requestId, 1, null);

                    Dictionary<string, string> bindings;
                    if (!TryReadAutoCreateBindings(bindingPath, out bindings))
                    {
                        return BuildWorkflowResponse(false, "account_binding_log_invalid", requestId, 1, null);
                    }
                    string existing;
                    if (bindings.TryGetValue(jobId, out existing))
                    {
                        if (!string.Equals(existing, profileId + ":" + email, StringComparison.OrdinalIgnoreCase))
                        {
                            return BuildWorkflowResponse(false, "account_binding_conflict", requestId, 1, null);
                        }
                        var existingFields = new Dictionary<string, object>();
                        existingFields["jobId"] = jobId;
                        existingFields["profileId"] = profileId;
                        existingFields["deduplicated"] = true;
                        return BuildWorkflowResponse(true, "account_binding_already_saved", requestId, 1, existingFields);
                    }

                    // A persistent browser profile must not silently switch to a
                    // different account after a proxy/login retry.
                    foreach (string known in bindings.Values)
                    {
                        if (known.StartsWith(profileId + ":", StringComparison.OrdinalIgnoreCase)
                            && !string.Equals(known, profileId + ":" + email, StringComparison.OrdinalIgnoreCase))
                        {
                            return BuildWorkflowResponse(false, "account_profile_conflict", requestId, 1, null);
                        }
                    }

                    var record = new Dictionary<string, object>();
                    record["schemaVersion"] = 1;
                    record["jobId"] = jobId;
                    record["profileId"] = profileId;
                    record["email"] = email;
                    record["boundAtUtc"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                    var lines = new List<string>();
                    if (File.Exists(bindingPath)) lines.AddRange(ReadAllLinesWithRetry(bindingPath));
                    lines.Add(JsonSerializer.Serialize(record));
                    WriteAllLinesAtomicallyWithRetry(bindingPath, lines.ToArray());

                    var fields = new Dictionary<string, object>();
                    fields["jobId"] = jobId;
                    fields["profileId"] = profileId;
                    fields["bindingsFile"] = bindingPath;
                    fields["deduplicated"] = false;
                    return BuildWorkflowResponse(true, "account_binding_saved", requestId, 1, fields);
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }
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
            return BuildWorkflowResponse(false, "account_binding_write_failed", requestId, 1, null);
        }
    }

    internal static string AppendAutoCreateSuccessAccountAtPaths(
        string messageJson,
        string bindingPath,
        string successPath,
        string pendingPath)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            string email = "";
            string jobId;
            string profileId;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId)
                || !IsValidAutoCreateJobId(jobId = GetStringValue(request, "jobId"))
                || !IsValidAutoCreateProfileId(profileId = GetStringValue(request, "profileId")))
            {
                return BuildWorkflowResponse(false, "invalid_success_account", requestId, 1, null);
            }

            using (var bindingMutex = new Mutex(false, AutoCreateBindingsMutexName))
            {
                bool bindingLocked = false;
                try
                {
                    try { bindingLocked = bindingMutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { bindingLocked = true; }
                    if (!bindingLocked) return BuildWorkflowResponse(false, "account_binding_lock_timeout", requestId, 1, null);
                    Dictionary<string, string> bindings;
                    if (!TryReadAutoCreateBindings(bindingPath, out bindings))
                    {
                        return BuildWorkflowResponse(false, "account_binding_log_invalid", requestId, 1, null);
                    }
                    string boundEmail;
                    if (!bindings.TryGetValue(jobId, out boundEmail))
                    {
                        return BuildWorkflowResponse(false, "account_binding_not_found", requestId, 1, null);
                    }
                    string expectedPrefix = profileId + ":";
                    if (!boundEmail.StartsWith(expectedPrefix, StringComparison.OrdinalIgnoreCase)
                        || !TryValidateAutoCreateEmail(boundEmail.Substring(expectedPrefix.Length), out email))
                    {
                        return BuildWorkflowResponse(false, "account_binding_mismatch", requestId, 1, null);
                    }
                }
                finally { if (bindingLocked) bindingMutex.ReleaseMutex(); }
            }

            bool alreadySaved = false;
            using (var successMutex = new Mutex(false, AutoCreateSuccessAccountsMutexName))
            {
                bool successLocked = false;
                try
                {
                    try { successLocked = successMutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { successLocked = true; }
                    if (!successLocked) return BuildWorkflowResponse(false, "success_account_lock_timeout", requestId, 1, null);
                    Dictionary<string, string> pending;
                    if (!TryReadAutoCreatePending(pendingPath, out pending))
                    {
                        return BuildWorkflowResponse(false, "success_pending_log_invalid", requestId, 1, null);
                    }
                    string pendingProfile;
                    if (pending.TryGetValue(jobId, out pendingProfile)
                        && !string.Equals(pendingProfile, profileId, StringComparison.Ordinal))
                    {
                        return BuildWorkflowResponse(false, "success_pending_conflict", requestId, 1, null);
                    }
                    if (!pending.ContainsKey(jobId))
                    {
                        pending[jobId] = profileId;
                        // Record the success before writing the target file. A
                        // later process can reconcile even if the profile is gone.
                        WriteAutoCreatePending(pendingPath, pending);
                    }
                    if (File.Exists(successPath))
                    {
                        foreach (string line in ReadAllLinesWithRetry(successPath))
                        {
                            string savedEmail;
                            if (TryNormalizeEmail(line, out savedEmail)
                                && string.Equals(savedEmail, email, StringComparison.OrdinalIgnoreCase))
                            {
                                alreadySaved = true;
                                break;
                            }
                        }
                    }
                    if (!alreadySaved) AppendLineWithRetry(successPath, email);
                    pending.Remove(jobId);
                    WriteAutoCreatePending(pendingPath, pending);
                }
                finally { if (successLocked) successMutex.ReleaseMutex(); }
            }

            var fields = new Dictionary<string, object>();
            fields["jobId"] = jobId;
            fields["profileId"] = profileId;
            fields["successAccountsFile"] = successPath;
            fields["deduplicated"] = alreadySaved;
            return BuildWorkflowResponse(true,
                alreadySaved ? "success_account_already_saved" : "success_account_saved",
                requestId, 1, fields);
        }
        catch (InvalidDataException)
        {
            return BuildWorkflowResponse(false, "account_binding_log_invalid", requestId, 1, null);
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
            return BuildWorkflowResponse(false, "success_account_write_failed", requestId, 1, null);
        }
    }

    internal static string ReconcileAutoCreateSuccessAccountsAtPaths(
        string messageJson, string bindingPath, string successPath, string pendingPath)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        if (!IsValidWorkflowRequestId(requestId))
            return BuildWorkflowResponse(false, "invalid_request", requestId, 1, null);
        try
        {
            Dictionary<string, string> snapshot;
            using (var mutex = new Mutex(false, AutoCreateSuccessAccountsMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildWorkflowResponse(false, "success_account_lock_timeout", requestId, 1, null);
                    if (!TryReadAutoCreatePending(pendingPath, out snapshot))
                        return BuildWorkflowResponse(false, "success_pending_log_invalid", requestId, 1, null);
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }
            int failed = 0;
            foreach (KeyValuePair<string, string> item in snapshot)
            {
                var input = new Dictionary<string, object>();
                input["requestId"] = "f9-success-account-" + item.Key;
                input["jobId"] = item.Key;
                input["profileId"] = item.Value;
                Dictionary<string, object> result;
                if (!TryDeserializeDictionary(AppendAutoCreateSuccessAccountAtPaths(
                    JsonSerializer.Serialize(input), bindingPath, successPath, pendingPath), out result)
                    || !GetBooleanValue(result, "ok", false)) failed++;
            }
            var fields = new Dictionary<string, object>();
            fields["pendingCount"] = failed;
            fields["reconciledCount"] = snapshot.Count - failed;
            return BuildWorkflowResponse(failed == 0,
                failed == 0 ? "success_accounts_reconciled" : "success_accounts_pending", requestId, 1, fields);
        }
        catch (Exception)
        {
            return BuildWorkflowResponse(false, "success_reconcile_failed", requestId, 1, null);
        }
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

    private static string AppendSuccessfulPaymentCard(string messageJson)
    {
        string requestId = ReadJsonStringValue(messageJson, "requestId");
        try
        {
            Dictionary<string, object> request;
            string line;
            if (!TryDeserializeDictionary(messageJson, out request)
                || !IsValidWorkflowRequestId(requestId)
                || !IsValidAttemptId(GetStringValue(request, "attemptId").Trim())
                || !TryBuildSuccessCardLine(
                    ReadJsonStringValue(messageJson, "cardNumber"),
                    ReadJsonStringValue(messageJson, "expiry"),
                    out line))
            {
                return BuildWorkflowResponse(false, "successful_card_save_failed", requestId, 1, null);
            }

            request["source"] = "live_attempt";
            string pan;
            Dictionary<string, object> identityFields;
            string identityError;
            if (!TryBuildAttemptIdentityFields(request, out pan, out identityFields, out identityError))
            {
                return BuildWorkflowResponse(false, identityError, requestId, 1, null);
            }

            string attemptPath = GetAttemptEventsPath();
            using (var attemptMutex = new Mutex(false, AttemptEventsMutexName))
            {
                bool attemptLocked = false;
                try
                {
                    try { attemptLocked = attemptMutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { attemptLocked = true; }
                    if (!attemptLocked) return BuildWorkflowResponse(false, "attempt_event_lock_timeout", requestId, 1, null);
                    if (!HasSuccessfulAttempt(attemptPath, GetStringValue(request, "attemptId").Trim(), identityFields))
                    {
                        return BuildWorkflowResponse(false, "successful_attempt_not_found", requestId, 1, null);
                    }
                }
                finally { if (attemptLocked) attemptMutex.ReleaseMutex(); }
            }

            string path = Path.Combine(AppContext.BaseDirectory, SuccessfulPaymentCardsFileName);
            bool alreadySaved = false;
            using (var mutex = new Mutex(false, SuccessfulPaymentCardsMutexName))
            {
                bool locked = false;
                try
                {
                    try { locked = mutex.WaitOne(TimeSpan.FromSeconds(30)); }
                    catch (AbandonedMutexException) { locked = true; }
                    if (!locked) return BuildWorkflowResponse(false, "successful_card_save_failed", requestId, 1, null);
                    if (File.Exists(path))
                    {
                        foreach (string saved in ReadAllLinesWithRetry(path))
                        {
                            if (string.Equals(saved.Trim(), line, StringComparison.Ordinal))
                            {
                                alreadySaved = true;
                                break;
                            }
                        }
                    }
                    if (!alreadySaved) AppendLineWithRetry(path, line);
                }
                finally { if (locked) mutex.ReleaseMutex(); }
            }

            var fields = new Dictionary<string, object>();
            fields["successfulCardsFile"] = path;
            fields["attemptId"] = GetStringValue(request, "attemptId").Trim().ToLowerInvariant();
            fields["deduplicated"] = alreadySaved;
            return BuildWorkflowResponse(true,
                alreadySaved ? "successful_card_already_saved" : "successful_card_saved",
                requestId, 1, fields);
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
            return BuildWorkflowResponse(false, "successful_card_save_failed", requestId, 1, null);
        }
    }

    private static bool HasSuccessfulAttempt(
        string path,
        string attemptId,
        IDictionary<string, object> expectedFields)
    {
        long lastSequence;
        long existingSequence;
        string existingAttemptId;
        bool requestConflict;
        bool startedFound;
        ReadAttemptEventLogState(
            path,
            "",
            attemptId,
            expectedFields,
            out lastSequence,
            out existingSequence,
            out existingAttemptId,
            out requestConflict,
            out startedFound);
        if (requestConflict || !startedFound || existingSequence <= 0) return false;
        foreach (string rawLine in ReadAllLinesWithRetry(path))
        {
            if (string.IsNullOrWhiteSpace(rawLine)) continue;
            Dictionary<string, object> parsed;
            if (!TryDeserializeDictionary(rawLine, out parsed))
                throw new InvalidDataException("attempt_events.jsonl contains invalid JSON.");
            if (string.Equals(GetStringValue(parsed, "attempt_id").Trim(), attemptId, StringComparison.OrdinalIgnoreCase)
                && string.Equals(GetStringValue(parsed, "event_type"), "attempt_result", StringComparison.Ordinal)
                && string.Equals(GetStringValue(parsed, "outcome"), "success", StringComparison.Ordinal)
                && AttemptIdentityFieldsMatch(parsed, expectedFields))
            {
                return true;
            }
        }
        return false;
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


    // The producer uses Python's sqlite3. Consumption uses Windows' system SQLite,
    // with no Python process or generator on the browser request path.
    internal static string HandleThaiAddressAction(string messageJson, string databasePath)
    {
        Dictionary<string, object> request;
        if (!TryDeserializeDictionary(messageJson, out request))
            return ThaiAddressError("invalid_request", "Invalid SQLite request.");
        string action = GetStringValue(request, "action");
        bool listing = action == "listThaiProvinces";
        string requestId = GetStringValue(request, "requestId");
        string profileKey = GetStringValue(request, "profileKey");
        string country = NormalizeThaiRegion(GetStringValue(request, "country"));
        string region = NormalizeThaiRegion(GetStringValue(request, "region"));
        string countryCode = GetStringValue(request, "countryCode") ?? "";
        string mode = GetStringValue(request, "selectionMode") ?? "geo";
        Guid parsed;
        if (!listing && (action != "consumeThaiAddress"
            || !Guid.TryParseExact(requestId, "D", out parsed)
            || !Guid.TryParseExact(profileKey, "D", out parsed)
            || (mode != "geo" && mode != "any")
            || country.Length > 100 || region.Length > 160 || countryCode.Length > 3))
            return ThaiAddressError("invalid_request", "Invalid allocation identity or location request.");
        try
        {
            if (!File.Exists(databasePath))
                return ThaiAddressError("store_missing", "Chưa có kho SQLite. Chạy gen_thai.py để sinh dữ liệu.");
            using (var db = new ThaiSqlite(databasePath))
            {
                if (db.Scalar("PRAGMA user_version") != "2")
                    return ThaiAddressError("schema_unsupported", "Unsupported Thai address database schema.");
                if (listing)
                {
                    var provinces = new List<object>();
                    using (var statement = db.Prepare(@"SELECT p.province_code,p.province_th,p.province_en,count(a.id)
                        FROM provinces p LEFT JOIN addresses a ON a.province_code=p.province_code AND a.country='Thailand'
                        GROUP BY p.province_code,p.province_th,p.province_en ORDER BY p.province_en"))
                        while (statement.Step())
                            provinces.Add(new { code = statement.Text(0), nameTh = statement.Text(1),
                                nameEn = statement.Text(2), available = statement.Number(3) });
                    return JsonSerializer.Serialize(new { ok = true, provinces = provinces, schemaVersion = 2 });
                }
                db.Exec("PRAGMA synchronous=FULL");
                db.Exec("BEGIN IMMEDIATE");
                try
                {
                    using (var previous = db.Prepare(
                        "SELECT profile_key,response_json,country,region,selection_mode,country_code FROM receipts WHERE request_id=?", requestId))
                    {
                        if (previous.Step())
                        {
                            if (previous.Text(0) != profileKey || previous.Text(2) != country
                                || previous.Text(3) != region || previous.Text(4) != mode || previous.Text(5) != countryCode)
                            {
                                db.Exec("ROLLBACK");
                                return ThaiAddressError("request_conflict", "Request UUID belongs to another tab allocation.");
                            }
                            string replay = previous.Text(1);
                            previous.Dispose();
                            db.Exec("COMMIT");
                            return replay;
                        }
                    }
                    string province = mode == "geo" && country == "thailand" && countryCode == "TH"
                        ? db.Scalar("SELECT province_code FROM province_aliases WHERE alias=?", region) : "";
                    bool fallback = string.IsNullOrEmpty(province);
                    long addressId;
                    string recordId, billingText, provinceTh, provinceEn, provenanceJson, blockHash;
                    string select = @"SELECT id,record_id,billing_text,province_th,provenance_json,block_sha256,
                        province_code,province_en FROM addresses WHERE country='Thailand'";
                    using (var row = fallback
                        ? db.Prepare(select + " ORDER BY random() LIMIT 1")
                        : db.Prepare(select + " AND province_code=? ORDER BY id LIMIT 1", province))
                    {
                        if (!row.Step())
                        {
                            db.Exec("ROLLBACK");
                            return ThaiAddressError(fallback ? "store_empty" : "province_empty",
                                fallback ? "Kho SQLite đã hết dữ liệu." : "Tỉnh xác định được đã hết dữ liệu.");
                        }
                        addressId = row.Number(0); recordId = row.Text(1); billingText = row.Text(2);
                        provinceTh = row.Text(3); provenanceJson = row.Text(4); blockHash = row.Text(5);
                        province = row.Text(6); provinceEn = row.Text(7);
                    }
                    string[] addressLines = billingText.Split(new char[] { '\n' });
                    if (addressLines.Length != 6 || addressLines[1] != provinceTh)
                        throw new InvalidDataException("Stored address fields do not match the selected province.");
                    var block = new string[7]; block[0] = "Thailand";
                    Array.Copy(addressLines, 0, block, 1, 6);
                    ValidateAddressProvenanceQueue(block, new string[] { provenanceJson });
                    Dictionary<string, object> provenance;
                    if (!TryDeserializeDictionary(provenanceJson, out provenance))
                        throw new InvalidDataException("Invalid address provenance.");
                    var location = provenance["location"] as Dictionary<string, object>;
                    if (location == null || GetStringValue(location, "province_code") != province
                        || GetStringValue(location, "province_th") != provinceTh
                        || GetStringValue(provenance, "block_sha256") != blockHash)
                        throw new InvalidDataException("Stored province index does not match provenance.");
                    string countQuery = "SELECT count(*) FROM addresses WHERE country='Thailand'";
                    long remaining = long.Parse(fallback ? db.Scalar(countQuery)
                        : db.Scalar(countQuery + " AND province_code=?", province), CultureInfo.InvariantCulture) - 1;
                    string response = JsonSerializer.Serialize(new {
                        ok = true, requestId = requestId, profileKey = profileKey, provinceCode = province,
                        provinceTh = provinceTh, addressId = addressId, recordId = recordId,
                        region = provinceEn, country = "Thailand", countryCode = "TH", countryValue = "Thailand",
                        requestedCountry = GetStringValue(request, "country") ?? "",
                        requestedCountryCode = countryCode, requestedRegion = GetStringValue(request, "region") ?? "",
                        selectionMode = mode, resolvedMode = fallback ? "any" : "matched",
                        fallbackReason = fallback ? (mode == "any" ? "geo_unavailable" : "location_unmatched") : "",
                        billingText = billingText, billingLines = addressLines,
                        remainingEntries = remaining, remainingLines = remaining * 7, source = "thai_addresses.sqlite3"
                    });
                    using (var insert = db.Prepare(@"INSERT INTO receipts
                        (request_id,profile_key,province_code,country,region,country_code,selection_mode,
                         record_id,block_sha256,provenance_json,response_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                        requestId, profileKey, province, country, region, countryCode, mode,
                        recordId, blockHash, provenanceJson, response)) insert.Step();
                    using (var remove = db.Prepare("DELETE FROM addresses WHERE id=?",
                        addressId.ToString(CultureInfo.InvariantCulture))) remove.Step();
                    db.Exec("COMMIT");
                    return response;
                }
                catch { try { db.Exec("ROLLBACK"); } catch {} throw; }
            }
        }
        catch (Exception error)
        {
            return ThaiAddressError("store_error", "SQLite import failed. Retry the same request. " + error.Message);
        }
    }

    private static string NormalizeThaiRegion(string value)
    {
        return Regex.Replace((value ?? "").Normalize(NormalizationForm.FormKC).Trim().ToLowerInvariant(), @"\s+", " ");
    }

    private static string ThaiAddressError(string code, string error)
    {
        return JsonSerializer.Serialize(new { ok = false, code = code, error = error });
    }

    private sealed class ThaiSqlite : IDisposable
    {
        private IntPtr handle;
        private const string Library = "winsqlite3.dll";
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_open_v2(byte[] path, out IntPtr db, int flags, IntPtr vfs);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_close_v2(IntPtr db);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_busy_timeout(IntPtr db, int milliseconds);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern IntPtr sqlite3_errmsg(IntPtr db);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int length, out IntPtr statement, IntPtr tail);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_bind_text(IntPtr statement, int index, byte[] text, int length, IntPtr destructor);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_step(IntPtr statement);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern int sqlite3_finalize(IntPtr statement);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern IntPtr sqlite3_column_text(IntPtr statement, int index);
        [System.Runtime.InteropServices.DllImport(Library, CallingConvention = System.Runtime.InteropServices.CallingConvention.Cdecl)]
        private static extern long sqlite3_column_int64(IntPtr statement, int index);

        private static byte[] Bytes(string value) { return Encoding.UTF8.GetBytes(value + "\0"); }
        private static string ReadUtf8(IntPtr pointer)
        {
            if (pointer == IntPtr.Zero) return "";
            int length = 0;
            while (System.Runtime.InteropServices.Marshal.ReadByte(pointer, length) != 0) length++;
            byte[] bytes = new byte[length];
            System.Runtime.InteropServices.Marshal.Copy(pointer, bytes, 0, length);
            return Encoding.UTF8.GetString(bytes);
        }
        internal ThaiSqlite(string path)
        {
            // Read/write existing databases only. A typo must never create an empty store.
            int result = sqlite3_open_v2(Bytes(path), out handle, 2 | 0x10000, IntPtr.Zero);
            try { Check(result); Check(sqlite3_busy_timeout(handle, 30000)); Exec("PRAGMA foreign_keys=ON"); }
            catch { Dispose(); throw; }
        }
        private void Check(int result)
        {
            if (result != 0) throw new IOException("SQLite " + result + ": " + ReadUtf8(sqlite3_errmsg(handle)));
        }
        internal Statement Prepare(string sql, params string[] parameters)
        {
            IntPtr statement;
            Check(sqlite3_prepare_v2(handle, Bytes(sql), -1, out statement, IntPtr.Zero));
            try
            {
                for (int i = 0; i < parameters.Length; i++)
                    Check(sqlite3_bind_text(statement, i + 1, Bytes(parameters[i]), -1, new IntPtr(-1)));
                return new Statement(this, statement);
            }
            catch { sqlite3_finalize(statement); throw; }
        }
        internal void Exec(string sql) { using (var statement = Prepare(sql)) { while (statement.Step()) {} } }
        internal string Scalar(string sql, params string[] parameters)
        {
            using (var statement = Prepare(sql, parameters)) return statement.Step() ? statement.Text(0) : "";
        }
        public void Dispose()
        {
            if (handle != IntPtr.Zero) { sqlite3_close_v2(handle); handle = IntPtr.Zero; }
        }
        internal sealed class Statement : IDisposable
        {
            private readonly ThaiSqlite owner;
            private IntPtr statement;
            internal Statement(ThaiSqlite owner, IntPtr statement) { this.owner = owner; this.statement = statement; }
            internal bool Step()
            {
                int result = sqlite3_step(statement);
                if (result == 100) return true;
                if (result == 101) return false;
                owner.Check(result);
                return false;
            }
            internal string Text(int index) { return ReadUtf8(sqlite3_column_text(statement, index)); }
            internal long Number(int index) { return sqlite3_column_int64(statement, index); }
            public void Dispose()
            {
                if (statement != IntPtr.Zero) { sqlite3_finalize(statement); statement = IntPtr.Zero; }
            }
        }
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
        string overridePath = Environment.GetEnvironmentVariable("SAF_RESULTS_CARD_FILE");
        return string.IsNullOrWhiteSpace(overridePath) ? ResultsCardFile : overridePath;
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
