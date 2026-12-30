import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { EnvelopeSimple } from "@phosphor-icons/react/EnvelopeSimple";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { Stop } from "@phosphor-icons/react/Stop";
import { UserPlus } from "@phosphor-icons/react/UserPlus";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useEffect, useMemo, useState } from "react";
import { parsePastedProxyLines } from "../../../core/pastedProxyParser.js";
import type {
  ChatGptRegistrationBatchJobResult,
  ChatGptRegistrationInput,
  ChatGptRegistrationJobResult,
  ChatGptRegistrationProxyMode,
  RegistrationEmailProviderId,
  OtpGmailServiceListResult
} from "../../../core/chatgptRegistrationTypes.js";
import {
  CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
  DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE,
  DEFAULT_CHATGPT_REGISTRATION_FULL_NAME,
  DEFAULT_CHATGPT_REGISTRATION_PASSWORD,
  REGISTRATION_EMAIL_PROVIDERS,
  resolveRegistrationEmailProvider,
  isRegistrationEmailServiceAvailable
} from "../../../core/chatgptRegistrationTypes.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { CountryPicker } from "../components/CountryPicker.js";
import { LogStream } from "../components/LogStream.js";
import { useAppStore } from "../store/appStore.js";
import { GpmCreationSettingsEditor } from "../components/GpmCreationSettings.js";
import type { GpmCreationSettings } from "../../../core/gpmCreationPolicy.js";

function Field({
  label,
  description,
  children
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid gap-2">
      <span className="text-xs font-semibold text-[#efe2c2]">{label}</span>
      {children}
      {description && <span className="text-[11px] leading-5 text-[#8b7d63]">{description}</span>}
    </label>
  );
}

function seconds(value: number): number {
  return Math.round(value / 1000);
}

function milliseconds(value: string, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 1000) : fallback;
}

function isBatchRegistrationResult(
  result: ChatGptRegistrationJobResult | ChatGptRegistrationBatchJobResult | undefined
): result is ChatGptRegistrationBatchJobResult {
  return Boolean(result && "total" in result && "results" in result);
}

const REGISTRATION_REAL_JOB_CONFIRMATION = "RUN REAL JOB";

export function RegisterChatGpt() {
  const [gpmProfile, setGpmProfile] = useState<GpmCreationSettings>({ os: "windows" });
  const settings = useAppStore((state) => state.settings);
  const browserProvider = useAppStore((state) => state.browserProvider);
  const setBrowserProvider = useAppStore((state) => state.setBrowserProvider);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const lastResult = useAppStore((state) => state.lastResult);
  const profiles = useAppStore((state) => state.profiles);
  const error = useAppStore((state) => state.error);
  const runJob = useAppStore((state) => state.runJob);
  const stopJob = useAppStore((state) => state.stopJob);
  const testGpm = useAppStore((state) => state.testGpm);
  const testedGpmConnection = useAppStore((state) => state.gpmConnection);
  const gpmTesting = useAppStore((state) => state.gpmTesting);
  const lastGpmTestError = useAppStore((state) => state.gpmTestError);
  const gpmTestEndpoint = useAppStore((state) => state.gpmTestEndpoint);
  const [proxyMode, setProxyMode] = useState<ChatGptRegistrationProxyMode>("direct");
  const [country, setCountry] = useState("US");
  const [pastedProxyText, setPastedProxyText] = useState("");
  const [quantityInput, setQuantityInput] = useState("1");
  const [maxParallelInput, setMaxParallelInput] = useState("1");
  const [autoArrangeProfileWindows, setAutoArrangeProfileWindows] = useState(true);
  const [password, setPassword] = useState(DEFAULT_CHATGPT_REGISTRATION_PASSWORD);
  const [fullName, setFullName] = useState(DEFAULT_CHATGPT_REGISTRATION_FULL_NAME);
  const [domTimeoutMs, setDomTimeoutMs] = useState(CHATGPT_REGISTRATION_JOB_TIMEOUT_MS);
  const [otpTimeoutMs, setOtpTimeoutMs] = useState(CHATGPT_REGISTRATION_JOB_TIMEOUT_MS);
  const [authTimeoutMs, setAuthTimeoutMs] = useState(CHATGPT_REGISTRATION_JOB_TIMEOUT_MS);
  const [maxRetries, setMaxRetries] = useState(2);
  const [confirmation, setConfirmation] = useState(REGISTRATION_REAL_JOB_CONFIRMATION);
  const [provider, setProvider] = useState<OtpGmailServiceListResult | null>(null);
  const [emailProvider, setEmailProvider] = useState<RegistrationEmailProviderId>("otpgmail");
  const [providerLoading, setProviderLoading] = useState(false);
  const [providerError, setProviderError] = useState<string | null>(null);

  const isRunning = jobStatus === "running";
  const gpmConnection = testedGpmConnection?.apiVersion === settings.gpm.apiVersion
    && testedGpmConnection.port === settings.gpm.port ? testedGpmConnection : undefined;
  const gpmTestError = gpmTestEndpoint?.apiVersion === settings.gpm.apiVersion
    && gpmTestEndpoint.port === settings.gpm.port ? lastGpmTestError : undefined;
  const browserProviderReady = browserProvider === "gologin"
    || (Boolean(gpmConnection)
      && (settings.gpm.apiVersion !== "v3" || Boolean(settings.gpm.browserVersion.trim())));
  const selectedProvider = REGISTRATION_EMAIL_PROVIDERS[emailProvider];
  const serviceCode = selectedProvider.serviceCode;
  const birthdate = DEFAULT_CHATGPT_REGISTRATION_BIRTHDATE;
  const quantity = Number(quantityInput);
  const validQuantity = quantityInput.trim() !== ""
    && Number.isInteger(quantity)
    && quantity >= 1
    && quantity <= 60;
  const maxParallelRegistrations = Number(maxParallelInput);
  const validMaxParallelRegistrations = maxParallelInput.trim() !== ""
    && Number.isInteger(maxParallelRegistrations)
    && maxParallelRegistrations >= 1
    && validQuantity
    && maxParallelRegistrations <= quantity;
  const windowColumns = validQuantity && quantity > 9 ? 4 : 3;
  // Registration placement is an explicit per-job choice. The global flag only
  // pauses the background auto-arrange watcher and must not override this job.
  const effectiveAutoArrangeProfileWindows = autoArrangeProfileWindows;
  const exactService = useMemo(() => {
    const normalized = serviceCode.trim().toLocaleLowerCase("en-US");
    return provider?.services.filter((service) =>
      service.code?.trim().toLocaleLowerCase("en-US") === normalized
    ) ?? [];
  }, [provider, serviceCode]);
  const parsedPastedProxy = useMemo(() => {
    if (proxyMode !== "pasted" || !pastedProxyText.trim()) return { count: 0, error: "" };
    try {
      return { count: parsePastedProxyLines(pastedProxyText).length, error: "" };
    } catch (proxyFailure) {
      return { count: 0, error: proxyFailure instanceof Error ? proxyFailure.message : String(proxyFailure) };
    }
  }, [pastedProxyText, proxyMode]);
  const apiProxyMode = proxyMode === "novproxy" || proxyMode === "cliproxy";
  const proxyReady = proxyMode === "direct"
    || (proxyMode === "novproxy" && Boolean(country && settings.novProxy.hasApiKey))
    || (proxyMode === "cliproxy" && Boolean(country && settings.cliproxy.hasApiKey))
    || (proxyMode === "pasted" && validQuantity && parsedPastedProxy.count >= quantity && !parsedPastedProxy.error);
  const serviceStockReady = emailProvider !== "otpgmail" || (
    Number.isInteger(exactService[0]?.stock)
    && (exactService[0]?.stock ?? 0) >= (validQuantity ? quantity : 1)
  );
  const serviceCanStart = exactService.length === 1
    && isRegistrationEmailServiceAvailable(emailProvider, exactService[0]!, validQuantity ? quantity : 1);
  const ready = !isRunning
    && !providerLoading
    && provider?.configured === true
    && serviceCanStart
    && validQuantity
    && validMaxParallelRegistrations
    && browserProviderReady
    && proxyReady
    && password.length >= 8
    && fullName.trim().length > 0
    && /^\d{4}-\d{2}-\d{2}$/.test(birthdate)
    && confirmation === REGISTRATION_REAL_JOB_CONFIRMATION;
  const registrationResult = lastResult?.command === "register-chatgpt"
    ? lastResult.data as ChatGptRegistrationJobResult | ChatGptRegistrationBatchJobResult | undefined
    : undefined;
  const batchRegistrationResult = isBatchRegistrationResult(registrationResult) ? registrationResult : undefined;
  const singleRegistrationResult = registrationResult && !isBatchRegistrationResult(registrationResult)
    ? registrationResult
    : undefined;
  const registrationProfiles = Object.values(profiles);

  useEffect(() => {
    if (browserProvider === "gpm") void testGpm(settings.gpm);
  }, [browserProvider, settings.gpm, testGpm]);

  const checkProvider = async () => {
    setProviderLoading(true);
    setProviderError(null);
    try {
      const result = await window.gologin.listRegistrationEmailServices(emailProvider);
      setProvider(result);
      if (!result.configured) {
        setProviderError(`Set ${selectedProvider.keyVariable} in the process environment or .env.local.`);
      }
    } catch (providerFailure) {
      setProvider(null);
      setProviderError(providerFailure instanceof Error ? providerFailure.message : String(providerFailure));
    } finally {
      setProviderLoading(false);
    }
  };

  const updateQuantity = (value: string) => {
    setQuantityInput(value);
    const nextQuantity = Number(value);
    if (Number.isInteger(nextQuantity) && nextQuantity >= 1 && nextQuantity <= 60) {
      setMaxParallelInput(String(nextQuantity));
    }
  };

  const start = async () => {
    if (!ready) return;
    const registration: ChatGptRegistrationInput = {
      emailProvider,
      profileCreation: {
        gpmProfile: browserProvider === "gpm" ? gpmProfile : undefined,
        browserProvider,
        proxyMode,
        country: apiProxyMode ? country : undefined,
        pastedProxyText: proxyMode === "pasted" ? pastedProxyText : undefined
      },
      quantity,
      maxParallelRegistrations,
      autoArrangeProfileWindows: effectiveAutoArrangeProfileWindows,
      serviceCode: serviceCode.trim(),
      password,
      fullName: fullName.trim(),
      birthdate,
      headless: false,
      domTimeoutMs,
      otpTimeoutMs,
      authTimeoutMs,
      maxRetries
    };
    try {
      await runJob("register-chatgpt", {
        execute: true,
        confirmation,
        registration
      });
    } finally {
      registration.password = "";
      if (registration.profileCreation) registration.profileCreation.pastedProxyText = "";
      setPassword(DEFAULT_CHATGPT_REGISTRATION_PASSWORD);
      setPastedProxyText("");
      setConfirmation(REGISTRATION_REAL_JOB_CONFIRMATION);
    }
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Register ChatGPT"
        description={`Create fresh ${browserProvider === "gpm" ? "GPM" : "GoLogin"} profiles, then run isolated browser-first registrations. Direct is the default; optional proxy assignment reuses the same validated providers as Quick Create.`}
        action={
          isRunning ? (
            <Button variant="danger" onClick={() => void stopJob()}>
              <Stop size={16} weight="fill" />Stop registration
            </Button>
          ) : (
            <Button onClick={() => void start()} disabled={!ready}>
              <UserPlus size={17} weight="duotone" />Start registration{validQuantity && quantity > 1 ? ` x${quantity}` : ""}
            </Button>
          )
        }
      />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,0.75fr)]">
        <section className="panel p-5">
          <div className="flex items-start justify-between gap-4 border-b border-white/[0.07] pb-4">
            <div>
              <h2 className="text-sm font-semibold text-[#fff1cf]">Run input</h2>
              <p className="mt-1 text-xs leading-5 text-[#8b7d63]">
                Email and OTP come from the selected provider. Password is sent to the worker over stdin and is never placed in process arguments or logs.
              </p>
            </div>
            <Chip tone={isRunning ? "warning" : "neutral"}>{isRunning ? "Running" : "Idle"}</Chip>
          </div>

          <div className="mt-5 grid gap-5 md:grid-cols-2">
            {browserProvider === "gpm" && <div className="md:col-span-2"><GpmCreationSettingsEditor value={gpmProfile} onChange={setGpmProfile} disabled={isRunning} apiVersion={settings.gpm.apiVersion} /></div>}
            <section className="rounded-lg border border-white/[0.08] bg-white/[0.025] p-4 md:col-span-2">
              <div className="text-xs font-semibold text-[#d1c2a2]">Browser provider</div>
              <div className="mt-3 grid grid-cols-2 gap-3" role="radiogroup" aria-label="Browser provider">
                {(["gologin", "gpm"] as const).map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    role="radio"
                    aria-checked={browserProvider === candidate}
                    disabled={isRunning}
                    onClick={() => setBrowserProvider(candidate)}
                    className={`surface-card px-4 py-3 text-left text-sm font-semibold ${browserProvider === candidate ? "ring-1 ring-amber-300 text-[#fff1cf]" : "text-[#a99976]"}`}
                  >
                    {candidate === "gologin" ? "GoLogin" : "GPM"}
                    <span className="mt-1 block text-[11px] font-normal text-[#8b7d63]">
                      {candidate === "gologin"
                        ? "Desktop UI profile creation"
                        : `${settings.gpm.apiVersion === "v3" ? "GPMLogin 4.x · API v3" : "GPM Global 5 · API v1"} · 127.0.0.1:${settings.gpm.port}`}
                    </span>
                  </button>
                ))}
              </div>
              <p className="mt-3 text-[11px] leading-5 text-[#8b7d63]">
                {browserProvider === "gpm"
                  ? "Registration uses the configured GPM Local API directly; GoLogin discovery is not required."
                  : "Registration creates and confirms each profile through the GoLogin desktop UI."}
              </p>
              {browserProvider === "gpm" && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Chip tone={gpmConnection ? "success" : gpmTesting ? "accent" : "warning"}>
                    {gpmConnection ? "Local API ready" : gpmTesting ? "Checking Local API" : "Local API unavailable"}
                  </Chip>
                  {settings.gpm.apiVersion === "v3" && !settings.gpm.browserVersion.trim() && (
                    <Chip tone="warning">Chromium version required</Chip>
                  )}
                  {!gpmTesting && !gpmConnection && (
                    <Button variant="secondary" onClick={() => void testGpm(settings.gpm)}>
                      <ArrowClockwise size={15} />Retry API check
                    </Button>
                  )}
                  {gpmTestError && <span className="text-[11px] text-red-100">{gpmTestError}</span>}
                </div>
              )}
            </section>

            <section className="rounded-lg border border-white/[0.08] bg-white/[0.025] p-4 md:col-span-2">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="text-xs font-semibold text-[#efe2c2]">New {browserProvider === "gpm" ? "GPM" : "GoLogin"} profiles</h3>
                  <p className="mt-1 text-[11px] leading-5 text-[#8b7d63]">
                    Each account gets one fresh profile, its own Start URL nonce, and its own email order.
                  </p>
                </div>
                <Chip tone={proxyReady ? "success" : "warning"}>{proxyMode}</Chip>
              </div>
              <div className="mt-4 grid gap-3 md:grid-cols-3">
                <Field label="Account quantity" description="1-60 profiles. Parallel defaults to this value.">
                  <input
                    className="control h-10 px-3 text-sm"
                    type="number"
                    min={1}
                    max={60}
                    step={1}
                    value={quantityInput}
                    onChange={(event) => updateQuantity(event.target.value)}
                    aria-invalid={!validQuantity}
                  />
                </Field>
                <Field label="Parallel browsers" description="Use a lower value if the machine or proxies are slow.">
                  <input
                    className="control h-10 px-3 text-sm"
                    type="number"
                    min={1}
                    max={validQuantity ? quantity : 60}
                    step={1}
                    value={maxParallelInput}
                    onChange={(event) => setMaxParallelInput(event.target.value)}
                    aria-invalid={!validMaxParallelRegistrations}
                  />
                </Field>
                <div className="grid content-end gap-2">
                  <span className="text-xs font-semibold text-[#efe2c2]">Window arrange</span>
                  <label className="flex h-10 items-center gap-3 rounded-lg border border-white/[0.1] bg-white/[0.035] px-3 text-xs font-medium text-[#d1c2a2]">
                    <input
                      type="checkbox"
                      checked={effectiveAutoArrangeProfileWindows}
                      onChange={(event) => setAutoArrangeProfileWindows(event.target.checked)}
                      className="size-4 accent-[#d6a23f]"
                    />
                    {`${windowColumns} columns`}
                  </label>
                </div>
              </div>
              {validQuantity && maxParallelRegistrations > 5 && (
                <div className="soft-warning mt-4 flex items-start gap-2 p-3 text-xs leading-5 text-[#efe2c2]">
                  <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                  <span>More than 5 parallel registration browsers can make slow proxies and OTP timing harder to inspect.</span>
                </div>
              )}
              <div className="mt-4 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                {[
                  { value: "direct" as const, label: "Direct", detail: "No proxy; default." },
                  { value: "pasted" as const, label: "Paste proxy", detail: "One line per profile." },
                  { value: "novproxy" as const, label: "NovProxy", detail: "Allocate by country." },
                  { value: "cliproxy" as const, label: "Cliproxy", detail: "SOCKS5 type 2." }
                ].map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={proxyMode === item.value}
                    onClick={() => setProxyMode(item.value)}
                    className={`focus-ring rounded-lg border p-3 text-left transition ${
                      proxyMode === item.value
                        ? "border-mint-400/38 bg-mint-400/[0.12]"
                        : "border-white/[0.1] bg-white/[0.035] hover:border-white/[0.18]"
                    }`}
                  >
                    <span className="block text-xs font-semibold text-[#fff1cf]">{item.label}</span>
                    <span className="mt-1 block text-[10px] leading-4 text-[#8b7d63]">{item.detail}</span>
                  </button>
                ))}
              </div>

              {apiProxyMode && (
                <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                  <label className="grid gap-2 text-xs font-semibold text-[#efe2c2]" htmlFor="registration-proxy-country">
                    Proxy country
                    <CountryPicker
                      id="registration-proxy-country"
                      country={country}
                      recentlyUsedCountries={proxyMode === "cliproxy"
                        ? settings.cliproxy.recentlyUsedCountries
                        : settings.novProxy.recentlyUsedCountries}
                      onChange={setCountry}
                    />
                  </label>
                  <Chip tone={proxyReady ? "success" : "warning"}>
                    {proxyMode === "cliproxy"
                      ? settings.cliproxy.hasApiKey ? "Cliproxy key ready" : "Cliproxy key missing"
                      : settings.novProxy.hasApiKey ? "NovProxy key ready" : "NovProxy key missing"}
                  </Chip>
                </div>
              )}

              {proxyMode === "pasted" && (
                <div className="mt-4">
                  <label className="text-xs font-semibold text-[#efe2c2]" htmlFor="registration-pasted-proxy">
                    Pasted proxy
                  </label>
                  <textarea
                    id="registration-pasted-proxy"
                    className="control mt-2 min-h-24 resize-y px-3 py-2 font-mono text-xs leading-5"
                    value={pastedProxyText}
                    onChange={(event) => setPastedProxyText(event.target.value)}
                    placeholder="socks5://host:port:username:password:label"
                    spellCheck={false}
                    maxLength={20_000}
                  />
                  <div className="mt-2 flex items-center justify-between gap-3 text-[11px]">
                    <span className={parsedPastedProxy.error ? "text-red-100" : "text-[#8b7d63]"}>
                      {parsedPastedProxy.error || `First ${validQuantity ? quantity : 1} valid proxy line(s) are assigned one per profile.`}
                    </span>
                    <Chip tone={validQuantity && parsedPastedProxy.count >= quantity && !parsedPastedProxy.error ? "success" : "warning"}>
                      {parsedPastedProxy.count} parsed
                    </Chip>
                  </div>
                </div>
              )}

              {!proxyReady && proxyMode !== "pasted" && (
                <div className="soft-danger mt-4 flex items-start gap-2 p-3 text-xs leading-5 text-red-100">
                  <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                  Configure the selected proxy provider before starting registration.
                </div>
              )}
            </section>

            <Field label="Email / OTP provider" description="One provider is fixed for the entire run. Switching provider requires a fresh provider check.">
              <select
                className="control h-10 px-3 text-sm"
                value={emailProvider}
                disabled={isRunning || providerLoading}
                onChange={(event) => {
                  setEmailProvider(resolveRegistrationEmailProvider(event.target.value));
                  setProvider(null);
                  setProviderError(null);
                }}
              >
                {Object.entries(REGISTRATION_EMAIL_PROVIDERS).map(([id, definition]) => (
                  <option key={id} value={id}>{definition.label}</option>
                ))}
              </select>
            </Field>

            <Field
              label={`${selectedProvider.label} service code`}
              description={exactService.length === 1
                ? serviceCanStart
                  ? `Verified: ${exactService[0]?.name || exactService[0]?.code}`
                  : emailProvider === "otpgmail" && !serviceStockReady
                    ? "OtpGmail stock is unknown or below the requested quantity. Check again or reduce the batch size."
                    : "This exact service exists but is currently unavailable."
                : `Fixed to ${serviceCode}. Check provider must still confirm it exists and is available.`}
            >
              <input
                className="control h-10 px-3 text-sm"
                value={serviceCode}
                list="otpgmail-service-options"
                placeholder={serviceCode}
                autoComplete="off"
                maxLength={100}
                readOnly
                aria-readonly="true"
              />
              <datalist id="otpgmail-service-options">
                {(provider?.services ?? []).filter((service) => service.code).map((service) => (
                  <option key={service.code!} value={service.code!} label={service.name ?? service.code!} />
                ))}
              </datalist>
            </Field>

            <Field label="Password" description="8–256 characters. The value is cleared from UI state after the run.">
              <input
                className="control h-10 px-3 text-sm"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="New account password"
                autoComplete="new-password"
                maxLength={256}
              />
            </Field>

            <Field label="Full name">
              <input
                className="control h-10 px-3 text-sm"
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
                placeholder="Account profile name"
                autoComplete="name"
                maxLength={200}
              />
            </Field>

            <Field label="Birthdate" description="Fixed to 01/01/2002; ISO value is converted at runtime when the live input requests another format.">
              <input
                className="control h-10 px-3 text-sm"
                type="date"
                value={birthdate}
                readOnly
                disabled
                aria-readonly="true"
              />
            </Field>

            <Field label="Real-job confirmation" description='Defaults to "RUN REAL JOB". State-changing submits are never blind-retried.'>
              <input
                className="control h-10 px-3 font-mono text-sm"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                placeholder={REGISTRATION_REAL_JOB_CONFIRMATION}
                autoComplete="off"
                maxLength={REGISTRATION_REAL_JOB_CONFIRMATION.length}
              />
            </Field>
          </div>

          <details className="mt-5 rounded-lg border border-white/[0.08] bg-white/[0.025] p-4">
            <summary className="cursor-pointer text-xs font-semibold text-[#efe2c2]">Timeout and retry policy</summary>
            <p className="mt-3 text-xs text-[#8b7d63]">Up to 60 minutes per Register job. Keep Operator open; reopen the same profile after fixing its proxy. The existing email order is reused. Provider OTP expiry still applies; Stop ends recovery.</p>
            <div className="mt-4 grid gap-4 md:grid-cols-4">
              <Field label="DOM timeout (s)">
                <input
                  className="control h-10 px-3 text-sm"
                  type="number"
                  min={5}
                  max={3600}
                  value={seconds(domTimeoutMs)}
                  onChange={(event) => setDomTimeoutMs(milliseconds(event.target.value, domTimeoutMs))}
                />
              </Field>
              <Field label="OTP timeout (s)">
                <input
                  className="control h-10 px-3 text-sm"
                  type="number"
                  min={10}
                  max={3600}
                  value={seconds(otpTimeoutMs)}
                  onChange={(event) => setOtpTimeoutMs(milliseconds(event.target.value, otpTimeoutMs))}
                />
              </Field>
              <Field label="Auth timeout (s)">
                <input
                  className="control h-10 px-3 text-sm"
                  type="number"
                  min={10}
                  max={3600}
                  value={seconds(authTimeoutMs)}
                  onChange={(event) => setAuthTimeoutMs(milliseconds(event.target.value, authTimeoutMs))}
                />
              </Field>
              <Field label="OTP retries">
                <input
                  className="control h-10 px-3 text-sm"
                  type="number"
                  min={0}
                  max={5}
                  value={maxRetries}
                  onChange={(event) => setMaxRetries(Number(event.target.value))}
                />
              </Field>
            </div>
          </details>
        </section>

        <div className="space-y-4">
          <section className="panel p-5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-[#fff1cf]">Provider gate</h2>
                <p className="mt-1 text-xs text-[#8b7d63]">Must pass before {browserProvider === "gpm" ? "GPM" : "GoLogin"} profile settings are changed.</p>
              </div>
              <Button variant="secondary" onClick={() => void checkProvider()} disabled={providerLoading || isRunning}>
                <ArrowClockwise size={16} className={providerLoading ? "animate-spin" : ""} />
                {providerLoading ? "Checking" : "Check provider"}
              </Button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="surface-card p-3">
                <EnvelopeSimple size={18} className="text-mint-200" />
                <div className="mt-3 text-[11px] text-[#8b7d63]">API key</div>
                <div className="mt-1 text-sm font-semibold text-[#efe2c2]">
                  {provider?.configured ? `Configured (${provider.source})` : "Not verified"}
                </div>
              </div>
              <div className="surface-card p-3">
                <ShieldCheck size={18} className="text-mint-200" />
                <div className="mt-3 text-[11px] text-[#8b7d63]">Services</div>
                <div className="mt-1 text-sm font-semibold text-[#efe2c2]">{provider?.services.length ?? 0}</div>
              </div>
            </div>
            {providerError && <p className="mt-3 rounded-lg border border-red-300/20 bg-red-300/[0.08] px-3 py-2 text-xs text-red-100">{providerError}</p>}
            {emailProvider === "gmail94" && (
              <p className="mt-3 text-xs leading-5 text-[#8b7d63]">
                Gmail94: order creation is never automatically retried, and cancellation is not documented.
                Subsequent OTP history has not yet been verified; resend or MFA email OTP requires manual handling to avoid reusing an old code.
              </p>
            )}
          </section>

          {registrationProfiles.length > 0 && (
            <section className="panel p-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#fff1cf]">Profile progress</h2>
                  <p className="mt-1 text-xs text-[#8b7d63]">Each row updates independently while the batch is still running.</p>
                </div>
                <Chip tone={isRunning ? "warning" : "neutral"}>{registrationProfiles.length} profiles</Chip>
              </div>
              <div className="mt-4 max-h-72 space-y-2 overflow-y-auto pr-1">
                {registrationProfiles.map((profile) => (
                  <div key={profile.name} className="surface-card flex items-start justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-[#efe2c2]">{profile.name}</div>
                      <div className="mt-1 line-clamp-2 text-[10px] leading-4 text-[#8b7d63]">
                        {profile.message || profile.action}
                      </div>
                    </div>
                    <Chip tone={profile.status === "success" ? "success" : profile.status === "failed" ? "danger" : profile.status === "unknown" ? "warning" : "neutral"}>
                      {profile.status}
                    </Chip>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="panel p-5">
            <h2 className="text-sm font-semibold text-[#fff1cf]">Last registration</h2>
            {!registrationResult ? (
              <p className="mt-3 text-xs leading-5 text-[#8b7d63]">No registration result in this UI session.</p>
            ) : batchRegistrationResult ? (
              <div className="mt-4 space-y-3 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Status</span>
                  <Chip tone={batchRegistrationResult.status === "success" ? "success" : batchRegistrationResult.status === "partial" ? "warning" : "danger"}>
                    {batchRegistrationResult.status}
                  </Chip>
                </div>
                <div className="grid grid-cols-4 gap-2 text-center">
                  <div className="surface-card px-2 py-2">
                    <div className="text-[#8b7d63]">Total</div>
                    <div className="mt-1 font-semibold text-[#efe2c2]">{batchRegistrationResult.total}</div>
                  </div>
                  <div className="surface-card px-2 py-2">
                    <div className="text-[#8b7d63]">Success</div>
                    <div className="mt-1 font-semibold text-mint-100">{batchRegistrationResult.success}</div>
                  </div>
                  <div className="surface-card px-2 py-2">
                    <div className="text-[#8b7d63]">Partial</div>
                    <div className="mt-1 font-semibold text-[#efe2c2]">{batchRegistrationResult.partial}</div>
                  </div>
                  <div className="surface-card px-2 py-2">
                    <div className="text-[#8b7d63]">Failed</div>
                    <div className="mt-1 font-semibold text-red-100">{batchRegistrationResult.failed}</div>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Window columns</span>
                  <span className="font-mono text-[#efe2c2]">{batchRegistrationResult.window_columns}</span>
                </div>
                <div className="max-h-52 overflow-auto rounded-lg border border-white/[0.08]">
                  {batchRegistrationResult.results.map((item) => (
                    <div
                      key={item.run_id}
                      className="grid grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-2 border-b border-white/[0.06] px-3 py-2 last:border-b-0"
                    >
                      <span className="font-mono text-[10px] text-[#8b7d63]">#{item.index + 1}</span>
                      <span className="truncate text-[#efe2c2]">{item.profile ?? "profile pending"}</span>
                      <Chip tone={item.status === "success" ? "success" : item.status === "partial" || item.status === "stopped" ? "warning" : "danger"}>
                        {item.status}
                      </Chip>
                    </div>
                  ))}
                </div>
              </div>
            ) : singleRegistrationResult?.result ? (
              <div className="mt-4 space-y-3 text-xs">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Status</span>
                  <Chip tone={singleRegistrationResult.status === "success" ? "success" : singleRegistrationResult.status === "partial" ? "warning" : "danger"}>
                    {singleRegistrationResult.status}
                  </Chip>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">State</span>
                  <span className="font-mono text-[#efe2c2]">{singleRegistrationResult.result.state}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Profile</span>
                  <span className="text-[#efe2c2]">{singleRegistrationResult.profile}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Email</span>
                  <span className="select-text text-[#efe2c2]">{singleRegistrationResult.result.email ?? "—"}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[#8b7d63]">Cleanup</span>
                  <span className="text-[#efe2c2]">{singleRegistrationResult.cleanup}</span>
                </div>
                {singleRegistrationResult.result.current_url && (
                  <div className="flex items-start justify-between gap-3">
                    <span className="text-[#8b7d63]">Last path</span>
                    <span className="max-w-[220px] break-all text-right font-mono text-[#efe2c2]">
                      {singleRegistrationResult.result.current_url}
                    </span>
                  </div>
                )}
                {singleRegistrationResult.result.status === "success" && (
                  <div className="flex items-start gap-2 rounded-lg border border-mint-400/25 bg-mint-400/[0.09] p-3 text-mint-100">
                    <CheckCircle size={17} weight="fill" className="mt-0.5 shrink-0" />
                    Authenticated DOM state was confirmed independently of URL alone.
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-3 text-xs leading-5 text-[#8b7d63]">Registration finished without a detailed result object.</p>
            )}
          </section>
        </div>
      </div>

      {error && <div className="rounded-lg border border-red-300/20 bg-red-300/[0.08] px-4 py-3 text-sm text-red-100">{error}</div>}
      <LogStream height="h-[260px]" />
    </div>
  );
}
