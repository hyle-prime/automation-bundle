using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

public static class NativeHostTests
{
    private const string RequestId = "f9-20260716T191455Z-8f42d7";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public static int Main(string[] args)
    {
        string tempRoot = Path.Combine(
            Path.GetTempPath(),
            "saf-native-tests-" + Guid.NewGuid().ToString("N")
        );
        Directory.CreateDirectory(tempRoot);
        try
        {
            Run("bundle attempt HMAC key priority and fail-closed fallback", delegate {
                string module = Path.Combine(tempRoot, "Hmac Module With Spaces");
                Directory.CreateDirectory(module);
                string path = Path.Combine(module, ".attempt_hmac_key");
                int fallbackReads = 0;
                Func<string> fallback = delegate { fallbackReads++; return "fake-legacy-key"; };
                if (StripeAutofillNativeHost.ResolveAttemptHmacSecret(module, fallback) != "fake-legacy-key" || fallbackReads != 1)
                    throw new Exception("Missing bundle key did not preserve legacy fallback.");
                string exactKey = "  fake-bundle-key-012345678901234567890\r\n";
                File.WriteAllText(path, exactKey, new UTF8Encoding(false));
                if (StripeAutofillNativeHost.ResolveAttemptHmacSecret(module, fallback) != exactKey || fallbackReads != 1)
                    throw new Exception("Bundle key lost priority or exact content.");
                File.WriteAllText(path, "", new UTF8Encoding(false));
                if (StripeAutofillNativeHost.ResolveAttemptHmacSecret(module, fallback) != "" || fallbackReads != 1)
                    throw new Exception("Empty bundle key unexpectedly used legacy fallback.");
                File.Delete(path);
                Directory.CreateDirectory(path);
                if (StripeAutofillNativeHost.ResolveAttemptHmacSecret(module, fallback) != "" || fallbackReads != 1)
                    throw new Exception("Unreadable bundle key unexpectedly used legacy fallback.");
            });
            Run("portable data paths", delegate {
                string module = Path.Combine(tempRoot, "Bundle With Spaces", "Uzebekistan");
                string bundle = Path.GetDirectoryName(module);
                if (StripeAutofillNativeHost.ResolveResultsCardFile(module, null) != Path.Combine(bundle, "chkrr", "chrome-extension-project", "results.txt"))
                    throw new Exception("Results path is not bundle-relative.");
                if (StripeAutofillNativeHost.ResolveResultsCardFile(module, "custom data/cards.txt") != Path.GetFullPath(Path.Combine(bundle, "custom data/cards.txt")))
                    throw new Exception("Relative results override ignored.");
                string absolute = Path.Combine(tempRoot, "external.txt");
                if (StripeAutofillNativeHost.ResolveOaicsLinksFile(module, absolute) != absolute)
                    throw new Exception("Absolute link override ignored.");
                if (StripeAutofillNativeHost.ResolveOaicsLinksFile(module, null) != Path.Combine(bundle, "Link_pay", "link_result.txt"))
                    throw new Exception("Link path is not bundle-relative.");
            });
            string validConfig = WriteConfig(tempRoot, "valid.json", "https://example.test/exec");
            Run("counter increment", delegate { TestCounterIncrement(validConfig); });
            Run("preincremented status flag", delegate { TestPreincrementedStatusFlag(validConfig); });
            Run("updated", delegate { TestUpdated(validConfig); });
            Run("already_ready", delegate { TestAlreadyReady(validConfig); });
            Run("email_not_found", delegate { TestBusinessError(validConfig, "email_not_found", null); });
            Run("duplicate_email", delegate { TestBusinessError(validConfig, "duplicate_email", 2); });
            Run("invalid_counter", delegate { TestBusinessError(validConfig, "invalid_counter", null); });
            Run("429 then success", delegate { TestHttpRetry(validConfig, 429); });
            Run("500 then success", delegate { TestHttpRetry(validConfig, 500); });
            Run("timeout exactly three attempts", delegate { TestTimeoutRetries(validConfig); });
            Run("timeout then already_ready preserves request", delegate { TestTimeoutThenAlreadyReady(validConfig); });
            Run("ambiguous counter timeout is not retried", delegate { TestCounterTimeoutIsNotRetried(validConfig); });
            Run("non-JSON response", delegate { TestInvalidResponse(validConfig, "not-json"); });
            Run("requestId mismatch", delegate { TestMismatchedRequestId(validConfig); });
            Run("unsupported schemaVersion", delegate { TestUnsupportedSchema(validConfig); });
            Run("invalid_secret is not retried", delegate { TestInvalidSecret(validConfig); });
            Run("missing config", delegate { TestMissingConfig(tempRoot); });
            Run("non-HTTPS endpoint", delegate { TestInvalidEndpoint(tempRoot); });
            Run("busy retry sequence", delegate { TestBusyRetries(validConfig); });
            Run("synthetic address provenance", TestSyntheticAddressProvenance);
            Run("address provenance count mismatch", TestAddressProvenanceCountMismatch);
            Run("address provenance hash mismatch", TestAddressProvenanceHashMismatch);
            Run("unsupported address data kind", TestUnsupportedAddressDataKind);
            Run("address queue transaction rolls back partial commit", delegate { TestAddressQueueTransactionRollback(tempRoot); });
            Run("address queue transaction keeps full commit", delegate { TestAddressQueueTransactionCommit(tempRoot); });
            Run("address queue journal stays compact for large queues", delegate { TestAddressQueueJournalStaysCompact(tempRoot); });
            Run("attempt events are tokenized sequenced and request-idempotent", delegate { TestAttemptEvents(tempRoot); });
            Run("attempt event rejects missing key and mismatched route", delegate { TestAttemptEventValidation(tempRoot); });
            Run("offer unavailable keeps its exact class and Thai message", delegate { TestOfferUnavailableEvent(tempRoot); });
            Run("F9 success writes success card and success event", delegate { TestF9SuccessEvent(tempRoot); });
            Run("F9 combined write rolls back success card on event failure", delegate { TestF9AtomicRollback(tempRoot); });
            Run("generated card route metadata is parsed without reclassification", TestGeneratedCardRouteMetadata);
            Run("results accept missing routes and preserve explicit metadata", delegate { TestResultsOptionalRoute(tempRoot); });
            Run("removed card result action is rejected", delegate { TestRemovedCardResultActionRejected(); });
            Run("removed Google Sheet actions are rejected", delegate { TestRemovedGoogleSheetActionsRejected(); });
            Run("unknown native action is rejected", delegate { TestUnknownActionRejected(); });
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("FAIL " + ex.Message);
            return 1;
        }
        finally
        {
            if (Directory.Exists(tempRoot))
            {
                Directory.Delete(tempRoot, true);
            }
        }
    }

    private static void TestCounterIncrement(string configPath)
    {
        var transport = new FakeTransport();
        var fields = new Dictionary<string, object>();
        fields["counterCell"] = "I1";
        fields["counterValue"] = 41;
        fields["counterIncremented"] = true;
        fields["counterDeduplicated"] = false;
        transport.Enqueue(200, AppsResponse(1, true, "counter_incremented", RequestId, false, fields));
        Dictionary<string, object> response = CallRequest(
            CounterRequestJson(),
            configPath,
            transport,
            new List<int>()
        );

        AssertEqual("counter_incremented", GetString(response, "code"), "counter code");
        AssertEqual(true, (bool)response["ok"], "counter ok");
        AssertEqual("I1", GetString(response, "counterCell"), "counter cell");
        AssertEqual(41, GetInt(response, "counterValue"), "counter value");
        AssertEqual(true, (bool)response["counterIncremented"], "counter incremented");

        Dictionary<string, object> forwarded = Parse(transport.Bodies[0]);
        AssertEqual("increment_google_sheet_counter", GetString(forwarded, "action"), "forwarded counter action");
        AssertEqual(false, forwarded.ContainsKey("email"), "counter request omits email");
        AssertEqual("test-only-secret", GetString(forwarded, "secret"), "counter request secret");
    }

    private static void TestPreincrementedStatusFlag(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, AppsResponse(1, true, "updated", RequestId, false, null));
        Dictionary<string, object> response = CallRequest(
            PreincrementedStatusRequestJson(),
            configPath,
            transport,
            new List<int>()
        );
        AssertEqual("updated", GetString(response, "code"), "preincremented status code");

        Dictionary<string, object> forwarded = Parse(transport.Bodies[0]);
        AssertEqual("update_google_sheet_status", GetString(forwarded, "action"), "forwarded status action");
        AssertEqual("abc@gmail.com", GetString(forwarded, "email"), "normalized forwarded email");
        AssertEqual(true, (bool)forwarded["counterPreincremented"], "forwarded counter flag");
    }

    private static void TestUpdated(string configPath)
    {
        var transport = new FakeTransport();
        var fields = new Dictionary<string, object>();
        fields["row"] = 128;
        fields["previousStatus"] = "Đang xử lý";
        fields["currentStatus"] = "Sẵn sàng";
        transport.Enqueue(200, AppsResponse(1, true, "updated", RequestId, false, fields));
        Dictionary<string, object> response = Call(configPath, transport, new List<int>());
        AssertEqual("updated", GetString(response, "code"), "updated code");
        AssertEqual(true, (bool)response["ok"], "updated ok");
        AssertEqual(1, GetInt(response, "attempts"), "updated attempts");
        AssertEqual(128, GetInt(response, "row"), "updated row");
        AssertEqual(10000, transport.Timeouts[0], "per-attempt timeout");
    }

    private static void TestAlreadyReady(string configPath)
    {
        var transport = new FakeTransport();
        var fields = new Dictionary<string, object>();
        fields["row"] = 128;
        fields["currentStatus"] = "Sẵn sàng";
        transport.Enqueue(200, AppsResponse(1, true, "already_ready", RequestId, false, fields));
        Dictionary<string, object> response = Call(configPath, transport, new List<int>());
        AssertEqual("already_ready", GetString(response, "code"), "already_ready code");
        AssertEqual(true, (bool)response["ok"], "already_ready ok");
    }

    private static void TestBusinessError(string configPath, string code, int? matchCount)
    {
        var transport = new FakeTransport();
        var fields = new Dictionary<string, object>();
        if (matchCount.HasValue) fields["matchCount"] = matchCount.Value;
        transport.Enqueue(200, AppsResponse(1, false, code, RequestId, false, fields));
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual(code, GetString(response, "code"), code + " code");
        AssertEqual(false, (bool)response["ok"], code + " ok");
        AssertEqual(1, transport.Calls, code + " calls");
        AssertEqual(0, delays.Count, code + " delays");
        if (matchCount.HasValue)
        {
            AssertEqual(matchCount.Value, GetInt(response, "matchCount"), "match count");
        }
    }

    private static void TestHttpRetry(string configPath, int statusCode)
    {
        var transport = new FakeTransport();
        transport.Enqueue(statusCode, "");
        transport.Enqueue(200, AppsResponse(1, true, "updated", RequestId, false, null));
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("updated", GetString(response, "code"), "HTTP retry result");
        AssertEqual(2, GetInt(response, "attempts"), "HTTP retry attempts");
        AssertSequence(new int[] { 500 }, delays, "HTTP retry delays");
    }

    private static void TestTimeoutRetries(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(new TimeoutException());
        transport.Enqueue(new TimeoutException());
        transport.Enqueue(new TimeoutException());
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("timeout", GetString(response, "code"), "timeout code");
        AssertEqual(3, GetInt(response, "attempts"), "timeout attempts");
        AssertEqual(3, transport.Calls, "timeout calls");
        AssertSequence(new int[] { 500, 1500 }, delays, "timeout delays");
    }

    private static void TestTimeoutThenAlreadyReady(string configPath)
    {
        var transport = new FakeTransport();
        var fields = new Dictionary<string, object>();
        fields["row"] = 128;
        fields["currentStatus"] = "Sẵn sàng";
        transport.Enqueue(new TimeoutException());
        transport.Enqueue(200, AppsResponse(1, true, "already_ready", RequestId, false, fields));
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("already_ready", GetString(response, "code"), "ambiguous timeout retry result");
        AssertEqual(true, (bool)response["ok"], "ambiguous timeout retry ok");
        AssertEqual(2, GetInt(response, "attempts"), "ambiguous timeout retry attempts");
        AssertSequence(new int[] { 500 }, delays, "ambiguous timeout retry delays");
        AssertEqual(2, transport.Bodies.Count, "ambiguous timeout request bodies");
        AssertEqual(transport.Bodies[0], transport.Bodies[1], "retry preserves exact request body");
    }

    private static void TestCounterTimeoutIsNotRetried(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(new TimeoutException());
        var delays = new List<int>();
        Dictionary<string, object> response = CallRequest(
            CounterRequestJson(),
            configPath,
            transport,
            delays
        );
        AssertEqual("timeout", GetString(response, "code"), "counter timeout code");
        AssertEqual(false, (bool)response["ok"], "counter timeout ok");
        AssertEqual(1, GetInt(response, "attempts"), "counter timeout attempts");
        AssertEqual(1, transport.Calls, "counter timeout calls");
        AssertEqual(0, delays.Count, "counter timeout delays");
    }

    private static void TestInvalidResponse(string configPath, string body)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, body);
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("invalid_response", GetString(response, "code"), "invalid response code");
        AssertEqual(1, transport.Calls, "invalid response calls");
        AssertEqual(0, delays.Count, "invalid response delays");
    }

    private static void TestMismatchedRequestId(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, AppsResponse(1, true, "updated", "f9-other-request", false, null));
        Dictionary<string, object> response = Call(configPath, transport, new List<int>());
        AssertEqual("invalid_response", GetString(response, "code"), "mismatched requestId");
    }

    private static void TestUnsupportedSchema(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, AppsResponse(2, true, "updated", RequestId, false, null));
        Dictionary<string, object> response = Call(configPath, transport, new List<int>());
        AssertEqual("invalid_response", GetString(response, "code"), "unsupported schema");
    }

    private static void TestInvalidSecret(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, AppsResponse(1, false, "invalid_secret", RequestId, false, null));
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("invalid_secret", GetString(response, "code"), "invalid_secret code");
        AssertEqual(1, transport.Calls, "invalid_secret calls");
        AssertEqual(0, delays.Count, "invalid_secret delays");
    }

    private static void TestMissingConfig(string tempRoot)
    {
        var transport = new FakeTransport();
        Dictionary<string, object> response = Call(
            Path.Combine(tempRoot, "missing.json"),
            transport,
            new List<int>()
        );
        AssertEqual("sheet_config_missing", GetString(response, "code"), "missing config code");
        AssertEqual(0, transport.Calls, "missing config calls");
    }

    private static void TestInvalidEndpoint(string tempRoot)
    {
        string configPath = WriteConfig(tempRoot, "invalid-endpoint.json", "http://example.test/exec");
        var transport = new FakeTransport();
        Dictionary<string, object> response = Call(configPath, transport, new List<int>());
        AssertEqual("invalid_config", GetString(response, "code"), "invalid endpoint code");
        AssertEqual(0, transport.Calls, "invalid endpoint calls");
    }

    private static void TestBusyRetries(string configPath)
    {
        var transport = new FakeTransport();
        transport.Enqueue(200, AppsResponse(1, false, "busy", RequestId, true, null));
        transport.Enqueue(200, AppsResponse(1, false, "busy", RequestId, true, null));
        transport.Enqueue(200, AppsResponse(1, true, "updated", RequestId, false, null));
        var delays = new List<int>();
        Dictionary<string, object> response = Call(configPath, transport, delays);
        AssertEqual("updated", GetString(response, "code"), "busy retry result");
        AssertEqual(3, GetInt(response, "attempts"), "busy retry attempts");
        AssertSequence(new int[] { 500, 1500 }, delays, "busy retry delays");
    }

    private static string[] SyntheticAddressBlock()
    {
        return new string[]
        {
            "Thailand",
            "กิตติ ปาลกะวงศ์ ณ อยุธยา",
            "ปทุมธานี",
            "ลำลูกกา",
            "บ้านเลขที่ ๔๘๒/๑๗, ซอย บึงทองหลางพัฒนา ๘, ถนน ประชาร่วมใจ",
            "ตำบล บึงทองหลาง",
            "12150"
        };
    }

    private static string ProvenanceLineFor(string[] block, string hashOverride)
    {
        var provenance = new Dictionary<string, object>();
        provenance["schema_version"] = 2;
        provenance["data_kind"] = "synthetic_consistent";
        provenance["record_id"] = "syn-0123456789abcdef-00001";
        provenance["block_sha256"] = hashOverride
            ?? StripeAutofillNativeHost.ComputeAddressBlockSha256(block);
        provenance["seed"] = "12345";
        provenance["sequence"] = 1;
        provenance["pattern"] = "U2_UNIT_SOI_ROAD";
        provenance["location_code"] = "130605";
        provenance["catalog_sha256"] = new string('b', 64);
        return Json.Serialize(provenance);
    }

    private static void TestSyntheticAddressProvenance()
    {
        string[] block = SyntheticAddressBlock();
        StripeAutofillNativeHost.ValidateAddressProvenanceQueue(
            block,
            new string[] { ProvenanceLineFor(block, null) }
        );
    }

    private static void TestAddressProvenanceCountMismatch()
    {
        string[] twoBlocks = new string[14];
        string[] block = SyntheticAddressBlock();
        Array.Copy(block, 0, twoBlocks, 0, block.Length);
        Array.Copy(block, 0, twoBlocks, block.Length, block.Length);
        AssertThrows<InvalidDataException>(
            delegate
            {
                StripeAutofillNativeHost.ValidateAddressProvenanceQueue(
                    twoBlocks,
                    new string[] { ProvenanceLineFor(block, null) }
                );
            },
            "provenance count mismatch"
        );
    }

    private static void TestAddressProvenanceHashMismatch()
    {
        string[] block = SyntheticAddressBlock();
        AssertThrows<InvalidDataException>(
            delegate
            {
                StripeAutofillNativeHost.ValidateAddressProvenanceQueue(
                    block,
                    new string[] { ProvenanceLineFor(block, new string('0', 64)) }
                );
            },
            "provenance hash mismatch"
        );
    }

    private static void TestUnsupportedAddressDataKind()
    {
        string[] block = SyntheticAddressBlock();
        string provenance = ProvenanceLineFor(block, null).Replace(
            "synthetic_consistent",
            "unknown_kind"
        );
        AssertThrows<InvalidDataException>(
            delegate
            {
                StripeAutofillNativeHost.ValidateAddressProvenanceQueue(
                    block,
                    new string[] { provenance }
                );
            },
            "unsupported provenance data kind"
        );
    }

    private static void TestAddressQueueTransactionRollback(string tempRoot)
    {
        string root = Path.Combine(tempRoot, "queue-rollback");
        Directory.CreateDirectory(root);
        string billingPath = Path.Combine(root, "UZBEKISTAN.txt");
        string provenancePath = Path.Combine(root, "address_pattern_log.txt");
        string[] beforeBilling = new string[] { "a", "b", "c" };
        string[] beforeProvenance = new string[] { "p1", "p2" };
        string[] afterBilling = new string[] { "c" };
        string[] afterProvenance = new string[] { "p2" };
        File.WriteAllLines(billingPath, beforeBilling, Encoding.UTF8);
        File.WriteAllLines(provenancePath, beforeProvenance, Encoding.UTF8);
        StripeAutofillNativeHost.PrepareAddressQueueTransaction(
            root, billingPath, provenancePath,
            afterBilling, afterProvenance
        );
        File.WriteAllLines(provenancePath, afterProvenance, new UTF8Encoding(false));

        StripeAutofillNativeHost.RecoverAddressQueueTransaction(root);

        AssertStringSequence(beforeBilling, File.ReadAllLines(billingPath), "rollback billing");
        AssertStringSequence(beforeProvenance, File.ReadAllLines(provenancePath), "rollback provenance");
        AssertEqual(false, File.Exists(Path.Combine(root, ".address_queue_transaction.json")), "rollback journal removed");
    }

    private static void TestAddressQueueTransactionCommit(string tempRoot)
    {
        string root = Path.Combine(tempRoot, "queue-commit");
        Directory.CreateDirectory(root);
        string billingPath = Path.Combine(root, "UZBEKISTAN.txt");
        string provenancePath = Path.Combine(root, "address_pattern_log.txt");
        string[] beforeBilling = new string[] { "a", "b", "c" };
        string[] beforeProvenance = new string[] { "p1", "p2" };
        string[] afterBilling = new string[] { "c" };
        string[] afterProvenance = new string[] { "p2" };
        File.WriteAllLines(billingPath, beforeBilling, Encoding.UTF8);
        File.WriteAllLines(provenancePath, beforeProvenance, Encoding.UTF8);
        StripeAutofillNativeHost.PrepareAddressQueueTransaction(
            root, billingPath, provenancePath,
            afterBilling, afterProvenance
        );
        File.WriteAllLines(billingPath, afterBilling, new UTF8Encoding(false));
        File.WriteAllLines(provenancePath, afterProvenance, new UTF8Encoding(false));

        StripeAutofillNativeHost.RecoverAddressQueueTransaction(root);

        AssertStringSequence(afterBilling, File.ReadAllLines(billingPath), "commit billing");
        AssertStringSequence(afterProvenance, File.ReadAllLines(provenancePath), "commit provenance");
        AssertEqual(false, File.Exists(Path.Combine(root, ".address_queue_transaction.json")), "commit journal removed");
    }

    private static void TestAddressQueueJournalStaysCompact(string tempRoot)
    {
        string root = Path.Combine(tempRoot, "queue-large");
        Directory.CreateDirectory(root);
        string billingPath = Path.Combine(root, "UZBEKISTAN.txt");
        string provenancePath = Path.Combine(root, "address_pattern_log.txt");
        File.WriteAllLines(billingPath, new string[] { "before billing" }, new UTF8Encoding(false));
        File.WriteAllLines(provenancePath, new string[] { "before provenance" }, new UTF8Encoding(false));
        string[] largeBilling = new string[3000];
        string[] largeProvenance = new string[3000];
        for (int i = 0; i < largeBilling.Length; i++)
        {
            largeBilling[i] = new string('b', 1000) + i.ToString();
            largeProvenance[i] = new string('p', 1000) + i.ToString();
        }

        StripeAutofillNativeHost.PrepareAddressQueueTransaction(
            root, billingPath, provenancePath, largeBilling, largeProvenance
        );
        string journalPath = Path.Combine(root, ".address_queue_transaction.json");
        if (new FileInfo(journalPath).Length >= 4096)
        {
            throw new Exception("compact journal unexpectedly exceeded 4096 bytes");
        }
        StripeAutofillNativeHost.RecoverAddressQueueTransaction(root);
    }

    private static void TestAttemptEvents(string tempRoot)
    {
        string path = Path.Combine(tempRoot, "attempt_events.jsonl");
        string previousPath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        string previousKey = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY");
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", path);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", new string('k', 40));
        try
        {
            var failure = new Dictionary<string, object>();
            failure["schemaVersion"] = 1;
            failure["action"] = "appendAttemptEvent";
            failure["requestId"] = "f9-attempt-fixture-0001";
            failure["outcome"] = "failure";
            failure["failureReasonRaw"] = "card declined 6262780323456789";
            failure["failureClass"] = "issuer_decline";
            failure["countsAsFailure"] = true;
            failure["cardNumber"] = "6262780323456789";
            failure["expiry"] = "12/27";
            failure["routeLength"] = 10;
            failure["routePrefix"] = "6262780323";
            failure["source"] = "live_attempt";
            Dictionary<string, object> first = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(failure)));
            AssertEqual(true, (bool)first["ok"], "failure event accepted");
            AssertEqual(1, GetInt(first, "eventSequence"), "first sequence");

            var success = new Dictionary<string, object>(failure);
            success["requestId"] = "f9-attempt-fixture-0002";
            success["outcome"] = "success";
            success["failureReasonRaw"] = null;
            success["failureClass"] = null;
            success["countsAsFailure"] = false;
            Dictionary<string, object> second = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(success)));
            AssertEqual(true, (bool)second["ok"], "success event accepted");
            AssertEqual(2, GetInt(second, "eventSequence"), "second sequence");

            Dictionary<string, object> duplicate = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(success)));
            AssertEqual(true, (bool)duplicate["ok"], "duplicate request accepted idempotently");
            AssertEqual("attempt_event_already_saved", GetString(duplicate, "code"), "duplicate request code");
            AssertEqual(2, GetInt(duplicate, "eventSequence"), "duplicate keeps sequence");

            string[] lines = File.ReadAllLines(path);
            AssertEqual(2, lines.Length, "event line count");
            if (string.Join("\n", lines).Contains("6262780323456789")) throw new Exception("PAN leaked to attempt log");
            Dictionary<string, object> firstEvent = Parse(lines[0]);
            Dictionary<string, object> secondEvent = Parse(lines[1]);
            AssertEqual("att-000001", GetString(firstEvent, "attempt_id"), "first attempt id");
            AssertEqual("issuer_decline", GetString(firstEvent, "failure_class"), "failure class");
            AssertEqual("card declined [redacted-pan]", GetString(firstEvent, "failure_reason_raw"), "PAN redaction");
            AssertEqual("6262780323", GetString(firstEvent, "route_prefix"), "assigned route");
            AssertEqual("success", GetString(secondEvent, "outcome"), "success outcome");
            AssertEqual(null, secondEvent["failure_class"], "success failure class null");
            AssertEqual("f9-attempt-fixture-0002", GetString(secondEvent, "request_id"), "request id persisted");
            string token1 = GetString(firstEvent, "credential_token");
            string token2 = GetString(secondEvent, "credential_token");
            AssertEqual(token1, token2, "stable keyed token");
            if (!Regex.IsMatch(token1, @"\Ahmac-sha256:v1:[0-9a-f]{64}\z")) throw new Exception("invalid token format");

            success["routeLength"] = 9;
            success["routePrefix"] = "626278032";
            Dictionary<string, object> conflict = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(success)));
            AssertEqual(false, (bool)conflict["ok"], "same request with changed payload rejected");
            AssertEqual("request_id_conflict", GetString(conflict, "code"), "request conflict code");
            AssertEqual(2, File.ReadAllLines(path).Length, "conflict writes nothing");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", previousPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", previousKey);
        }
    }

    private static void TestAttemptEventValidation(string tempRoot)
    {
        string path = Path.Combine(tempRoot, "attempt_validation.jsonl");
        string previousPath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        string previousKey = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY");
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", path);
        try
        {
            var request = new Dictionary<string, object>();
            request["schemaVersion"] = 1;
            request["action"] = "appendAttemptEvent";
            request["requestId"] = "f9-attempt-validation";
            request["outcome"] = "failure";
            request["failureReasonRaw"] = "card declined";
            request["failureClass"] = "issuer_decline";
            request["countsAsFailure"] = true;
            request["cardNumber"] = "6262780323456789";
            request["expiry"] = "12/27";
            request["routeLength"] = 10;
            request["routePrefix"] = "6262780324";
            request["source"] = "live_attempt";
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", new string('k', 40));
            Dictionary<string, object> badRoute = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(false, (bool)badRoute["ok"], "mismatched route rejected");
            AssertEqual("attempt_route_mismatch", GetString(badRoute, "code"), "mismatched route code");
            AssertEqual(false, File.Exists(path), "invalid route writes nothing");

            request["routePrefix"] = "6262780323";
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", "short");
            Dictionary<string, object> noKey = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual("attempt_hmac_key_unavailable", GetString(noKey, "code"), "missing key code");
            AssertEqual(false, File.Exists(path), "missing key writes nothing");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", previousPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", previousKey);
        }
    }

    private static void TestOfferUnavailableEvent(string tempRoot)
    {
        string path = Path.Combine(tempRoot, "offer_unavailable.jsonl");
        string previousPath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        string previousKey = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY");
        const string reason = "ไม่สามารถใช้ข้อเสนอนี้ได้ — คุณยังสมัครใช้งานได้โดยไม่ใช้ข้อเสนอนี้ ตรวจสอบราคาปกติก่อนสมัครใช้งาน";
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", path);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", new string('o', 40));
        try
        {
            var request = new Dictionary<string, object> {
                { "schemaVersion", 1 }, { "action", "appendAttemptEvent" },
                { "requestId", "f9-attempt-offer-unavailable" }, { "outcome", "failure" },
                { "failureReasonRaw", reason }, { "failureClass", "offer_unavailable" },
                { "countsAsFailure", true }, { "cardNumber", "4242424242424242" },
                { "expiry", "12/30" }, { "routeLength", 8 }, { "routePrefix", "42424242" },
                { "source", "live_attempt" }
            };
            Dictionary<string, object> response = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(true, (bool)response["ok"], "offer event accepted");
            Dictionary<string, object> saved = Parse(File.ReadAllLines(path)[0]);
            AssertEqual("offer_unavailable", GetString(saved, "failure_class"), "exact offer class");
            AssertEqual(reason, GetString(saved, "failure_reason_raw"), "complete Thai message");
            Dictionary<string, object> duplicate = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(true, (bool)duplicate["ok"], "duplicate accepted");
            AssertEqual(1, File.ReadAllLines(path).Length, "offer retry does not duplicate log");
            request["failureClass"] = "unsupported_offer_error";
            request["requestId"] = "f9-attempt-offer-invalid-class";
            Dictionary<string, object> invalid = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual("attempt_failure_invalid", GetString(invalid, "code"), "arbitrary classes remain rejected");
        }
        finally
        {
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", previousPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", previousKey);
        }
    }

    private static void TestF9SuccessEvent(string tempRoot)
    {
        string attemptPath = Path.Combine(tempRoot, "f9_attempt_events.jsonl");
        string successPath = Path.Combine(AppContext.BaseDirectory, "success_card.txt");
        string previousPath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        string previousKey = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY");
        if (File.Exists(successPath)) File.Delete(successPath);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", attemptPath);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", new string('s', 40));
        try
        {
            var request = new Dictionary<string, object>();
            request["schemaVersion"] = 1;
            request["action"] = "appendSuccessCard";
            request["requestId"] = "f9-success-fixture-0001";
            request["cardNumber"] = "6262780323456789";
            request["expiry"] = "12/27";
            request["routeLength"] = 10;
            request["routePrefix"] = "6262780323";
            Dictionary<string, object> response = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(true, (bool)response["ok"], "F9 combined write ok");
            AssertEqual("card_and_attempt_saved", GetString(response, "code"), "F9 combined write code");
            AssertEqual(1, File.ReadAllLines(successPath).Length, "success card line count");
            Dictionary<string, object> attempt = Parse(File.ReadAllLines(attemptPath)[0]);
            AssertEqual("success", GetString(attempt, "outcome"), "F9 success event outcome");
            AssertEqual(false, (bool)attempt["counts_as_failure"], "F9 success failure count");
            AssertEqual(null, attempt["failure_class"], "F9 success class null");

            Dictionary<string, object> duplicate = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(true, (bool)duplicate["ok"], "duplicate F9 request accepted idempotently");
            AssertEqual("card_and_attempt_already_saved", GetString(duplicate, "code"), "duplicate F9 code");
            AssertEqual(1, File.ReadAllLines(successPath).Length, "duplicate success card not appended");
            AssertEqual(1, File.ReadAllLines(attemptPath).Length, "duplicate success event not appended");
        }
        finally
        {
            if (File.Exists(successPath)) File.Delete(successPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", previousPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", previousKey);
        }
    }

    private static void TestGeneratedCardRouteMetadata()
    {
        string normalized;
        int routeLength;
        string routePrefix;
        AssertEqual(true, StripeAutofillNativeHost.TryNormalizeCardLine(
            "6262780323456789|12|2027|123|9|626278032",
            out normalized, out routeLength, out routePrefix), "routed card accepted");
        AssertEqual("6262780323456789|12/27|123", normalized, "normalized card");
        AssertEqual(9, routeLength, "route length");
        AssertEqual("626278032", routePrefix, "preassigned route");
        AssertEqual(false, StripeAutofillNativeHost.TryNormalizeCardLine(
            "6262780323456789|12|2027|123|10|6262780324",
            out normalized, out routeLength, out routePrefix), "mismatched route rejected");
    }

    private static void TestResultsOptionalRoute(string tempRoot)
    {
        string resultsPath = Path.Combine(tempRoot, "legacy_results.txt");
        string invalid = "invalid row";
        string plain = "4242424242424242|12|2030|123";
        string routed = "5555555555554444|12|2030|123|8|55555555";
        File.WriteAllLines(resultsPath, new[] { invalid, plain, routed });

        string normalized;
        int routeLength;
        string routePrefix;
        int remaining;
        AssertEqual(true, StripeAutofillNativeHost.TryConsumeFirstValidResultsCard(
            resultsPath,
            out normalized,
            out routeLength,
            out routePrefix,
            out remaining), "plain card consumed without a model plan");
        AssertEqual(0, routeLength, "no route invented");
        AssertEqual("", routePrefix, "no prefix invented");
        AssertEqual(2, remaining, "only the consumed row removed");
        AssertEqual(invalid, File.ReadAllLines(resultsPath)[0], "invalid row preserved");

        string secondNormalized;
        int secondLength;
        string secondPrefix;
        int secondRemaining;
        AssertEqual(true, StripeAutofillNativeHost.TryConsumeFirstValidResultsCard(
            resultsPath,
            out secondNormalized,
            out secondLength,
            out secondPrefix,
            out secondRemaining), "explicit routed row consumed");
        AssertEqual(8, secondLength, "explicit route length preserved");
        AssertEqual("55555555", secondPrefix, "explicit route prefix preserved");
        AssertEqual(1, secondRemaining, "invalid row count remains stable");
        AssertEqual(false, StripeAutofillNativeHost.TryConsumeFirstValidResultsCard(
            resultsPath, out secondNormalized, out secondLength, out secondPrefix, out secondRemaining), "invalid row rejected");
        AssertEqual(invalid, File.ReadAllLines(resultsPath)[0], "invalid row never deleted");
    }

    private static void TestF9AtomicRollback(string tempRoot)
    {
        string attemptDirectory = Path.Combine(tempRoot, "attempt-event-directory");
        Directory.CreateDirectory(attemptDirectory);
        string successPath = Path.Combine(AppContext.BaseDirectory, "success_card.txt");
        string previousPath = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_FILE");
        string previousKey = Environment.GetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY");
        if (File.Exists(successPath)) File.Delete(successPath);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", attemptDirectory);
        Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", new string('r', 40));
        try
        {
            var request = new Dictionary<string, object>();
            request["schemaVersion"] = 1;
            request["action"] = "appendSuccessCard";
            request["requestId"] = "f9-success-rollback";
            request["cardNumber"] = "6262780323456789";
            request["expiry"] = "12/27";
            request["routeLength"] = 10;
            request["routePrefix"] = "6262780323";
            Dictionary<string, object> response = Parse(StripeAutofillNativeHost.HandleMessage(Json.Serialize(request)));
            AssertEqual(false, (bool)response["ok"], "combined write failure reported");
            AssertEqual(false, File.Exists(successPath), "partial success card rolled back");
        }
        finally
        {
            if (File.Exists(successPath)) File.Delete(successPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_FILE", previousPath);
            Environment.SetEnvironmentVariable("ATTEMPT_EVENTS_HMAC_KEY", previousKey);
        }
    }

    private static void TestRemovedCardResultActionRejected()
    {
        Dictionary<string, object> response = Parse(
            StripeAutofillNativeHost.HandleMessage("{\"action\":\"appendCardResult\"}")
        );
        AssertEqual(false, (bool)response["ok"], "removed card result action ok");
        AssertEqual("invalid_action", GetString(response, "code"), "removed card result action code");
    }

    private static void TestRemovedGoogleSheetActionsRejected()
    {
        foreach (string action in new[] { "increment_google_sheet_counter", "update_google_sheet_status" })
        {
            Dictionary<string, object> response = Parse(
                StripeAutofillNativeHost.HandleMessage("{\"action\":\"" + action + "\"}")
            );
            AssertEqual(false, (bool)response["ok"], action + " ok");
            AssertEqual("invalid_action", GetString(response, "code"), action + " code");
        }
    }

    private static void TestUnknownActionRejected()
    {
        Dictionary<string, object> response = Parse(
            StripeAutofillNativeHost.HandleMessage("{\"action\":\"unknown-action\"}")
        );
        AssertEqual(false, (bool)response["ok"], "unknown action ok");
        AssertEqual("invalid_action", GetString(response, "code"), "unknown action code");
    }

    private static Dictionary<string, object> Call(
        string configPath,
        FakeTransport transport,
        List<int> delays)
    {
        return CallRequest(RequestJson(), configPath, transport, delays);
    }

    private static Dictionary<string, object> CallRequest(
        string requestJson,
        string configPath,
        FakeTransport transport,
        List<int> delays)
    {
        string responseJson = StripeAutofillNativeHost.UpdateGoogleSheetStatusWithDependencies(
            requestJson,
            configPath,
            transport,
            delegate(int delayMs) { delays.Add(delayMs); }
        );
        if (responseJson.IndexOf("test-only-secret", StringComparison.Ordinal) >= 0)
        {
            throw new Exception("Native response leaked the shared secret.");
        }
        return Parse(responseJson);
    }

    private static string RequestJson()
    {
        var request = new Dictionary<string, object>();
        request["schemaVersion"] = 1;
        request["action"] = "update_google_sheet_status";
        request["requestId"] = RequestId;
        request["email"] = " ABC@GMAIL.COM ";
        return Json.Serialize(request);
    }

    private static string PreincrementedStatusRequestJson()
    {
        var request = new Dictionary<string, object>();
        request["schemaVersion"] = 1;
        request["action"] = "update_google_sheet_status";
        request["requestId"] = RequestId;
        request["email"] = " ABC@GMAIL.COM ";
        request["counterPreincremented"] = true;
        return Json.Serialize(request);
    }

    private static string CounterRequestJson()
    {
        var request = new Dictionary<string, object>();
        request["schemaVersion"] = 1;
        request["action"] = "increment_google_sheet_counter";
        request["requestId"] = RequestId;
        return Json.Serialize(request);
    }

    private static string AppsResponse(
        int schemaVersion,
        bool ok,
        string code,
        string requestId,
        bool retryable,
        IDictionary<string, object> fields)
    {
        var response = new Dictionary<string, object>();
        response["schemaVersion"] = schemaVersion;
        response["ok"] = ok;
        response["code"] = code;
        response["requestId"] = requestId;
        response["retryable"] = retryable;
        if (fields != null)
        {
            foreach (KeyValuePair<string, object> field in fields)
            {
                response[field.Key] = field.Value;
            }
        }
        return Json.Serialize(response);
    }

    private static string WriteConfig(string root, string name, string endpoint)
    {
        var config = new Dictionary<string, object>();
        config["schemaVersion"] = 1;
        config["enabled"] = true;
        config["webAppUrl"] = endpoint;
        config["sharedSecret"] = "test-only-secret";
        config["timeoutSeconds"] = 10;
        config["maxRetries"] = 2;
        config["retryDelaysMs"] = new int[] { 500, 1500 };
        string path = Path.Combine(root, name);
        File.WriteAllText(path, Json.Serialize(config), new UTF8Encoding(false));
        return path;
    }

    private static Dictionary<string, object> Parse(string json)
    {
        Dictionary<string, object> value = Json.DeserializeObject(json) as Dictionary<string, object>;
        if (value == null) throw new Exception("Response was not a JSON object.");
        return value;
    }

    private static string GetString(IDictionary<string, object> data, string key)
    {
        object value;
        return data.TryGetValue(key, out value) && value is string ? (string)value : "";
    }

    private static int GetInt(IDictionary<string, object> data, string key)
    {
        object value;
        if (!data.TryGetValue(key, out value)) throw new Exception("Missing integer field: " + key);
        return Convert.ToInt32(value);
    }

    private static void Run(string name, Action test)
    {
        test();
        Console.WriteLine("PASS " + name);
    }

    private static void AssertEqual(object expected, object actual, string label)
    {
        if (!object.Equals(expected, actual))
        {
            throw new Exception(label + ": expected " + expected + ", got " + actual);
        }
    }

    private static void AssertSequence(int[] expected, IList<int> actual, string label)
    {
        if (expected.Length != actual.Count)
        {
            throw new Exception(label + ": expected length " + expected.Length + ", got " + actual.Count);
        }
        for (int i = 0; i < expected.Length; i++)
        {
            if (expected[i] != actual[i])
            {
                throw new Exception(label + ": mismatch at index " + i);
            }
        }
    }

    private static void AssertStringSequence(string[] expected, string[] actual, string label)
    {
        if (expected.Length != actual.Length)
        {
            throw new Exception(label + ": expected length " + expected.Length + ", got " + actual.Length);
        }
        for (int i = 0; i < expected.Length; i++)
        {
            if (!string.Equals(expected[i], actual[i], StringComparison.Ordinal))
            {
                throw new Exception(label + ": mismatch at index " + i);
            }
        }
    }

    private static void AssertThrows<TException>(Action action, string label)
        where TException : Exception
    {
        try
        {
            action();
        }
        catch (TException)
        {
            return;
        }
        throw new Exception(label + ": expected " + typeof(TException).Name);
    }

    private sealed class FakeTransport : StripeAutofillNativeHost.ISheetStatusTransport
    {
        private readonly Queue<object> outcomes = new Queue<object>();

        public int Calls { get; private set; }
        public List<int> Timeouts { get; private set; }
        public List<string> Bodies { get; private set; }

        public FakeTransport()
        {
            Timeouts = new List<int>();
            Bodies = new List<string>();
        }

        public void Enqueue(int statusCode, string body)
        {
            outcomes.Enqueue(new StripeAutofillNativeHost.SheetTransportResponse(statusCode, body));
        }

        public void Enqueue(Exception error)
        {
            outcomes.Enqueue(error);
        }

        public StripeAutofillNativeHost.SheetTransportResponse Send(
            string url,
            string jsonBody,
            int timeoutMs)
        {
            Calls += 1;
            Timeouts.Add(timeoutMs);
            Bodies.Add(jsonBody);
            if (outcomes.Count == 0) throw new Exception("No fake response queued.");
            object outcome = outcomes.Dequeue();
            Exception error = outcome as Exception;
            if (error != null) throw error;
            return (StripeAutofillNativeHost.SheetTransportResponse)outcome;
        }
    }
}
