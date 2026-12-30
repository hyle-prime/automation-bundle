import { Play } from "@phosphor-icons/react/Play";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useEffect, useMemo, useState } from "react";
import {
  parseChatGptAccountLines,
  safeChatGptAccountPreview
} from "../../../core/chatgptAccountParser.js";
import { chatGptLoginManualAction } from "../../../core/chatgptLoginManualAction.js";
import { maskPastedProxy, parseCreatePastedProxyLines } from "../../../core/pastedProxyParser.js";
import type { LogRecord } from "../../../core/types.js";
import type { BrowserProvider, ObservedProfileEntry, ProfileRef, ProxyMode } from "../../../core/types.js";
import { JobProgress } from "../components/JobProgress.js";
import { ProfileTable } from "../components/ProfileTable.js";
import { ScreenshotViewer } from "../components/ScreenshotViewer.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { CountryPicker } from "../components/CountryPicker.js";
import { useAppStore } from "../store/appStore.js";
import { GoLoginCreationSettingsEditor } from "../components/GoLoginCreationSettings.js";
import { GpmCreationSettingsEditor } from "../components/GpmCreationSettings.js";
import type { GpmCreationSettings } from "../../../core/gpmCreationPolicy.js";
import { goLoginCreationSummary, type GoLoginCreationSettings } from "../../../core/gologinCreationPolicy.js";

export function CreateProfiles() {
  const [gpmProfile, setGpmProfile] = useState<GpmCreationSettings>({ os: "windows" });
  const [gologinProfile, setGoLoginProfile] = useState<GoLoginCreationSettings>({ os: "Windows 11", locale: "english", media: "text", rendering: "generated" });
  const baselineDefaults = goLoginCreationSummary(gologinProfile);
  const browserProvider = useAppStore((state) => state.browserProvider);
  const setBrowserProvider = useAppStore((state) => state.setBrowserProvider);
  const [quantityInput, setQuantityInput] = useState("1");
  const [proxyMode, setProxyMode] = useState<ProxyMode>("pasted");
  const [pastedProxyText, setPastedProxyText] = useState("");
  const [country, setCountry] = useState("US");
  const [novProxyQuantityInput, setNovProxyQuantityInput] = useState("1");
  const [cliproxyQuantityInput, setCliproxyQuantityInput] = useState("1");
  const [autoLoginChatGpt, setAutoLoginChatGpt] = useState(true);
  const [accountsText, setAccountsText] = useState("");
  const [maxParallelLoginInput, setMaxParallelLoginInput] = useState("3");
  const [autoArrangeProfileWindows, setAutoArrangeProfileWindows] = useState(true);
  const [retryAccountText, setRetryAccountText] = useState("");
  const discovery = useAppStore((state) => state.discovery);
  const settings = useAppStore((state) => state.settings);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runJob = useAppStore((state) => state.runJob);
  const setPage = useAppStore((state) => state.setPage);
  const profiles = useAppStore((state) => state.profiles);
  const logs = useAppStore((state) => state.logs);
  const gpmCreateProgress = useAppStore((state) => state.gpmCreateProgress);
  const fingerprintRegistry = useAppStore((state) => state.fingerprintRegistry);
  const fingerprintLoading = useAppStore((state) => state.fingerprintLoading);
  const measureFingerprint = useAppStore((state) => state.measureFingerprint);
  const testGpm = useAppStore((state) => state.testGpm);
  const testedGpmConnection = useAppStore((state) => state.gpmConnection);
  const gpmTesting = useAppStore((state) => state.gpmTesting);
  const lastGpmTestError = useAppStore((state) => state.gpmTestError);
  const gpmTestEndpoint = useAppStore((state) => state.gpmTestEndpoint);
  const gpmConnection = testedGpmConnection?.apiVersion === settings.gpm.apiVersion
    && testedGpmConnection.port === settings.gpm.port ? testedGpmConnection : undefined;
  const gpmTestError = gpmTestEndpoint?.apiVersion === settings.gpm.apiVersion
    && gpmTestEndpoint.port === settings.gpm.port ? lastGpmTestError : undefined;
  const hasResults = Object.keys(profiles).length > 0;
  const maxQuantity = browserProvider === "gpm" ? 60 : discovery?.batchLimit ?? 60;
  const quantity = Number(quantityInput);
  const maxParallelLogin = Number(maxParallelLoginInput);
  const novProxyQuantity = Number(novProxyQuantityInput);
  const cliproxyQuantity = Number(cliproxyQuantityInput);
  const mixedProxyMode = proxyMode === "mixed";
  const apiProxyMode = proxyMode === "novproxy" || proxyMode === "cliproxy" || mixedProxyMode;
  const apiProviderLabel = mixedProxyMode ? "Mixed API" : proxyMode === "cliproxy" ? "Cliproxy" : "NovProxy";
  const selectedApiProviderSettings = proxyMode === "cliproxy" ? settings.cliproxy : settings.novProxy;
  const apiRecentCountries = mixedProxyMode
    ? [...new Set([...settings.novProxy.recentlyUsedCountries, ...settings.cliproxy.recentlyUsedCountries])]
    : proxyMode === "cliproxy"
      ? settings.cliproxy.recentlyUsedCountries
      : settings.novProxy.recentlyUsedCountries;
  const missingApiProviders = [
    (proxyMode === "novproxy" || mixedProxyMode) && !settings.novProxy.hasApiKey ? "NovProxy" : undefined,
    (proxyMode === "cliproxy" || mixedProxyMode) && !settings.cliproxy.hasApiKey ? "Cliproxy" : undefined
  ].filter((provider): provider is string => Boolean(provider));
  const needsApiProxyKey = apiProxyMode && missingApiProviders.length > 0;
  const validQuantity = quantityInput.trim() !== ""
    && Number.isInteger(quantity)
    && quantity >= 1
    && quantity <= maxQuantity;
  const validMaxParallelLogin = maxParallelLoginInput.trim() !== ""
    && Number.isInteger(maxParallelLogin)
    && maxParallelLogin >= 1;
  const validMixedDistribution = !mixedProxyMode || (
    validQuantity
    && quantity >= 2
    && novProxyQuantityInput.trim() !== ""
    && cliproxyQuantityInput.trim() !== ""
    && Number.isInteger(novProxyQuantity)
    && Number.isInteger(cliproxyQuantity)
    && novProxyQuantity >= 1
    && cliproxyQuantity >= 1
    && novProxyQuantity + cliproxyQuantity === quantity
  );
  const parsedAccounts = useMemo(() => {
    if (!autoLoginChatGpt) return { accounts: [], error: "" };
    try {
      return { accounts: parseChatGptAccountLines(accountsText, { allowAccountReuse: true }), error: "" };
    } catch (error) {
      return { accounts: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [accountsText, autoLoginChatGpt]);
  const parsedPastedProxies = useMemo(() => {
    if (proxyMode !== "pasted" || !pastedProxyText.trim()) return { proxies: [], error: "" };
    try {
      return { proxies: parseCreatePastedProxyLines(pastedProxyText), error: "" };
    } catch (error) {
      return { proxies: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [pastedProxyText, proxyMode]);
  const parsedRetryAccount = useMemo(() => {
    if (!retryAccountText.trim()) return { account: undefined, error: "" };
    try {
      const accounts = parseChatGptAccountLines(retryAccountText, { allowAccountReuse: true });
      return accounts.length === 1
        ? { account: accounts[0], error: "" }
        : { account: undefined, error: "Enter exactly one account line for retry." };
    } catch (error) {
      return { account: undefined, error: error instanceof Error ? error.message : String(error) };
    }
  }, [retryAccountText]);
  const useAccountsFileFallback = autoLoginChatGpt && accountsText.trim() === "";
  const accountCountMatches = !autoLoginChatGpt || useAccountsFileFallback || parsedAccounts.accounts.length === quantity;
  const pastedProxyCountMatches = proxyMode !== "pasted"
    || (validQuantity && !parsedPastedProxies.error && parsedPastedProxies.proxies.length >= quantity);
  const proxyReady = proxyMode === "direct"
    || (proxyMode === "novproxy" && Boolean(country && settings.novProxy.hasApiKey))
    || (proxyMode === "cliproxy" && Boolean(country && settings.cliproxy.hasApiKey))
    || (mixedProxyMode && Boolean(country && settings.novProxy.hasApiKey && settings.cliproxy.hasApiKey && validMixedDistribution))
    || (proxyMode === "pasted" && pastedProxyCountMatches);
  const gpmApiReady = browserProvider !== "gpm" || Boolean(gpmConnection);
  const gpmHelperConfigured = browserProvider !== "gpm"
    || !autoLoginChatGpt
    || Boolean(gpmConnection?.helper.installed && gpmConnection.helper.active);
  const canCreate = validQuantity
    && proxyReady
    && gpmApiReady
    && gpmHelperConfigured
    && (!autoLoginChatGpt || (validMaxParallelLogin && !parsedAccounts.error && accountCountMatches));
  const accountPreview = parsedAccounts.accounts.map(safeChatGptAccountPreview);
  const showChatGptStatus = logs.some((log) => log.action.startsWith("chatgpt:"));
  const gpmTrialLimitReached = browserProvider === "gpm" && gpmCreateProgress.trialLimitReached;
  const helperVerifiedProfileIds = new Set(logs.flatMap((log) => {
    const details = log.details && typeof log.details === "object" ? log.details as Record<string, unknown> : {};
    return details.provider === "gpm"
      && typeof details.profileId === "string"
      && typeof details.helperVersion === "string"
      ? [details.profileId]
      : [];
  }));
  const pastedProxyRequiredLabel = validQuantity ? String(quantity) : "the selected quantity";
  const effectiveAutoArrangeProfileWindows = browserProvider === "gpm" ? autoArrangeProfileWindows : true;

  useEffect(() => {
    if (browserProvider === "gpm") void testGpm(settings.gpm);
  }, [browserProvider, settings.gpm, testGpm]);

  const selectProxyMode = (nextMode: ProxyMode) => {
    setProxyMode(nextMode);
    if (nextMode !== "mixed") return;
    const total = validQuantity && quantity >= 2 ? quantity : 2;
    const novCount = Math.max(1, Math.floor(total / 2));
    setNovProxyQuantityInput(String(novCount));
    setCliproxyQuantityInput(String(total - novCount));
  };

  const updateQuantity = (value: string) => {
    setQuantityInput(value);
    const nextQuantity = Number(value);
    if (proxyMode !== "mixed" || !Number.isInteger(nextQuantity) || nextQuantity < 2) return;
    const currentNovCount = Number(novProxyQuantityInput);
    const nextNovCount = Number.isInteger(currentNovCount)
      ? Math.min(nextQuantity - 1, Math.max(1, currentNovCount))
      : Math.max(1, Math.floor(nextQuantity / 2));
    setNovProxyQuantityInput(String(nextNovCount));
    setCliproxyQuantityInput(String(nextQuantity - nextNovCount));
  };

  const updateNovProxyQuantity = (value: string) => {
    setNovProxyQuantityInput(value);
    const next = Number(value);
    if (validQuantity && Number.isInteger(next) && next >= 1 && next < quantity) {
      setCliproxyQuantityInput(String(quantity - next));
    }
  };

  const updateCliproxyQuantity = (value: string) => {
    setCliproxyQuantityInput(value);
    const next = Number(value);
    if (validQuantity && Number.isInteger(next) && next >= 1 && next < quantity) {
      setNovProxyQuantityInput(String(quantity - next));
    }
  };

  const create = () => {
    if (!canCreate) return;
    const submittedAccountsText = accountsText;
    const submittedPastedProxyText = pastedProxyText;
    void runJob("quick-create", {
      quantity,
      execute: true,
      quickCreate: {
        browserProvider,
        gologinProfile: browserProvider === "gologin" ? gologinProfile : undefined,
        gpmProfile: browserProvider === "gpm" ? gpmProfile : undefined,
        proxyMode,
        country: apiProxyMode ? country : undefined,
        proxyDistribution: mixedProxyMode
          ? { novproxy: novProxyQuantity, cliproxy: cliproxyQuantity }
          : undefined,
        pastedProxyText: proxyMode === "pasted" ? submittedPastedProxyText : undefined,
        chatGptAutoLogin: {
          enabled: autoLoginChatGpt,
          accountsText: autoLoginChatGpt ? submittedAccountsText : "",
          maxParallelLogin: validMaxParallelLogin ? maxParallelLogin : 3,
          allowAccountReuse: true,
          autoArrangeProfileWindows: effectiveAutoArrangeProfileWindows
        }
      }
    }).finally(() => {
      if (autoLoginChatGpt) setAccountsText("");
    });
  };

  const retryLogin = (profile: ProfileRef) => {
    if (!parsedRetryAccount.account || jobStatus === "running") return;
    void runJob("retry-gpm-login", {
      execute: true,
      gpmRetry: { profile, account: { ...parsedRetryAccount.account } }
    }).finally(() => setRetryAccountText(""));
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Quick Create"
        description="Create profiles with GoLogin or GPM. GPM uses its loopback Local API and keeps helper runtime verification separate from API readiness."
      />
      {browserProvider === "gologin" && <GoLoginCreationSettingsEditor value={gologinProfile} onChange={setGoLoginProfile} disabled={jobStatus === "running"} />}
      {browserProvider === "gpm" && <GpmCreationSettingsEditor value={gpmProfile} onChange={setGpmProfile} disabled={jobStatus === "running"} apiVersion={settings.gpm.apiVersion} />}

      <section className="panel p-5">
        <div className="text-xs font-semibold text-[#d1c2a2]">Browser provider</div>
        <div className="mt-3 grid grid-cols-2 gap-3" role="radiogroup" aria-label="Browser provider">
          {(["gologin", "gpm"] as const).map((provider) => (
            <button key={provider} type="button" role="radio" aria-checked={browserProvider === provider}
              disabled={jobStatus === "running"}
              onClick={() => setBrowserProvider(provider)}
              className={`surface-card px-4 py-3 text-left text-sm font-semibold ${browserProvider === provider ? "ring-1 ring-amber-300 text-[#fff1cf]" : "text-[#a99976]"}`}>
              {provider === "gologin" ? "GoLogin" : "GPM"}
              <span className="mt-1 block text-[11px] font-normal text-[#8b7d63]">
                {provider === "gologin"
                  ? "Existing desktop UI automation"
                  : `${settings.gpm.apiVersion === "v3" ? "GPMLogin 4.x · API v3" : "GPM Global 5 · API v1"} · 127.0.0.1:${settings.gpm.port}`}
              </span>
            </button>
          ))}
        </div>
        {browserProvider === "gpm" && (
          <div className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-lg border border-white/[0.08] bg-white/[0.025] p-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Chip tone={gpmConnection ? "success" : gpmTesting ? "accent" : "warning"}>
                  {gpmConnection ? "Local API ready" : gpmTesting ? "Checking Local API" : "Local API unavailable"}
                </Chip>
                <Chip tone={gpmConnection?.helper.installed && gpmConnection.helper.active ? "accent" : "warning"}>
                  {gpmConnection?.helper.installed
                    ? gpmConnection.helper.active ? gpmConnection.helper.source === "launch" ? "Helper ready to load" : "Helper configured active" : "Helper configured inactive"
                    : "Helper not installed"}
                </Chip>
                <Chip tone={helperVerifiedProfileIds.size ? "success" : "neutral"}>
                  {helperVerifiedProfileIds.size
                    ? `Runtime verified · ${helperVerifiedProfileIds.size} profile${helperVerifiedProfileIds.size === 1 ? "" : "s"}`
                    : "Runtime unverified"}
                </Chip>
              </div>
              <p className="mt-2 text-xs leading-5 text-[#a99976]">
                {gpmConnection
                  ? `${gpmConnection.sender || "GPM"} API ${gpmConnection.apiVersion} responded with ${gpmConnection.profiles} profile(s). Helper runtime is verified only after a bound browser event arrives.`
                  : gpmTesting
                    ? `Reading 127.0.0.1:${settings.gpm.port}; no settings or profiles are changed.`
                    : gpmTestError || "Run the read-only check before creating GPM profiles."}
              </p>
            </div>
            <Button variant="secondary" disabled={gpmTesting || jobStatus === "running"} onClick={() => void testGpm(settings.gpm)}>
              {gpmTesting ? "Checking..." : "Refresh check"}
            </Button>
          </div>
        )}
      </section>

      <section className="panel overflow-hidden">
        <div className="grid grid-cols-[minmax(0,1fr)_340px]">
          <div className="space-y-6 border-r border-white/[0.07] p-7">
            <div className="surface-card-strong max-w-[760px] p-5">
              <div className="flex items-end justify-between gap-4">
                <div>
                  <label htmlFor="quick-create-quantity" className="text-xs font-semibold text-[#d1c2a2]">
                    Number of profiles
                  </label>
                  <p id="quick-create-help" className="mt-1.5 text-xs leading-5 text-[#a99976]">
                    Creates real profiles immediately. Allowed quantity: 1 to {maxQuantity} per run.
                  </p>
                </div>
                <Chip tone={validQuantity ? "success" : "warning"}>{validQuantity ? "valid quantity" : "check quantity"}</Chip>
              </div>
              <div className="mt-4 flex gap-3">
                <input
                  id="quick-create-quantity"
                  type="number"
                  min={1}
                  max={maxQuantity}
                  step={1}
                  value={quantityInput}
                  onChange={(event) => updateQuantity(event.target.value)}
                  className="control h-14 min-w-0 flex-1 px-4 text-2xl font-semibold"
                  aria-describedby="quick-create-help"
                  aria-invalid={!canCreate}
                />
                <Button
                  className="h-14 min-w-44 px-6"
                  variant="danger"
                  disabled={jobStatus === "running" || !canCreate}
                  onClick={create}
                >
                  <Play size={17} weight="fill" />
                  Create
                </Button>
              </div>
              {browserProvider === "gpm" && (
                <p className="soft-warning mt-4 p-3 text-xs leading-5 text-[#f2d7aa]">
                  Every Create closes and deletes ALL existing profiles in the configured GPM instance, across all groups,
                  before creating the new batch. Their stored browser data may also be permanently removed.
                </p>
              )}
            </div>

            <div className="grid max-w-[860px] grid-cols-2 gap-3">
              {[
                { value: "pasted" as const, label: "Paste proxies", detail: "Uses one pasted proxy line per created profile." },
                { value: "direct" as const, label: "Without proxy", detail: "Keeps profile-001 naming." },
                { value: "novproxy" as const, label: "NovProxy API", detail: "Uses country-prefixed names and one fetched proxy per profile." },
                { value: "cliproxy" as const, label: "Cliproxy API", detail: "Uses SOCKS5 type 2 and fetches the full batch before create." },
                { value: "mixed" as const, label: "NovProxy + Cliproxy", detail: "Splits one country batch across both providers before any profile is created." }
              ].map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => selectProxyMode(item.value)}
                  className={`focus-ring rounded-lg border p-4 text-left transition ${item.value === "mixed" ? "col-span-2" : ""} ${
                    proxyMode === item.value
                      ? "border-mint-400/38 bg-mint-400/[0.12] shadow-lg shadow-[#2d1d06]/25"
                      : "border-white/[0.1] bg-white/[0.035] hover:border-white/[0.18] hover:bg-white/[0.055]"
                  }`}
                >
                  <span className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
                    <span className={`grid size-4 place-items-center rounded-full border ${proxyMode === item.value ? "border-mint-300 bg-mint-300/20" : "border-white/15 bg-white/[0.04]"}`}>
                      <span className={`size-1.5 rounded-full ${proxyMode === item.value ? "bg-mint-200" : "bg-[#805d1b]"}`} />
                    </span>
                    {item.label}
                  </span>
                  <span className="mt-2 block text-xs leading-5 text-[#a99976]">{item.detail}</span>
                </button>
              ))}
            </div>

            {mixedProxyMode && (
              <div className="surface-card-strong max-w-[760px] p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="text-xs font-semibold text-[#d1c2a2]">Provider allocation</h3>
                    <p className="mt-1.5 text-xs leading-5 text-[#a99976]">
                      NovProxy profiles are mapped first, followed by Cliproxy profiles.
                    </p>
                  </div>
                  <Chip tone={validMixedDistribution ? "success" : "warning"}>
                    {Number.isFinite(novProxyQuantity + cliproxyQuantity)
                      ? `${novProxyQuantity + cliproxyQuantity} / ${validQuantity ? quantity : "?"}`
                      : `0 / ${validQuantity ? quantity : "?"}`}
                  </Chip>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-3">
                  <label className="surface-card p-3 text-xs font-medium text-[#ac9d7a]">
                    <span className="flex items-center justify-between gap-3">
                      <span>NovProxy profiles</span>
                      <Chip tone={settings.novProxy.hasApiKey ? "success" : "warning"}>
                        {settings.novProxy.hasApiKey ? "key ready" : "key missing"}
                      </Chip>
                    </span>
                    <input
                      id="mixed-novproxy-quantity"
                      type="number"
                      min={1}
                      max={validQuantity ? Math.max(1, quantity - 1) : maxQuantity}
                      step={1}
                      value={novProxyQuantityInput}
                      onChange={(event) => updateNovProxyQuantity(event.target.value)}
                      className="control mt-3 h-11 px-3 text-lg font-semibold"
                      aria-invalid={!validMixedDistribution}
                    />
                  </label>
                  <label className="surface-card p-3 text-xs font-medium text-[#ac9d7a]">
                    <span className="flex items-center justify-between gap-3">
                      <span>Cliproxy profiles</span>
                      <Chip tone={settings.cliproxy.hasApiKey ? "success" : "warning"}>
                        {settings.cliproxy.hasApiKey ? "key ready" : "key missing"}
                      </Chip>
                    </span>
                    <input
                      id="mixed-cliproxy-quantity"
                      type="number"
                      min={1}
                      max={validQuantity ? Math.max(1, quantity - 1) : maxQuantity}
                      step={1}
                      value={cliproxyQuantityInput}
                      onChange={(event) => updateCliproxyQuantity(event.target.value)}
                      className="control mt-3 h-11 px-3 text-lg font-semibold"
                      aria-invalid={!validMixedDistribution}
                    />
                  </label>
                </div>
                {!validMixedDistribution && (
                  <div className="soft-danger mt-3 flex items-start gap-2 p-3 text-xs leading-5 text-red-100">
                    <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                    <span>Use at least 1 profile from each provider and make the allocation equal the total profile quantity.</span>
                  </div>
                )}
              </div>
            )}

            {proxyMode === "pasted" && (
              <div className="surface-card-strong max-w-[760px] p-4">
                <div className="flex items-end justify-between gap-4">
                  <div>
                    <label htmlFor="pasted-proxies" className="text-xs font-medium text-[#ac9d7a]">
                      Pasted proxies
                    </label>
                    <p className="mt-1.5 text-xs leading-5 text-[#a99976]">
                      Create uses the first {validQuantity ? quantity : "N"} valid line(s). Use host:port for IP-whitelisted proxies
                      or host:port:username:password for authenticated proxies. SOCKS5 is the default; prefix HTTP lines with http://.
                      Supported prefixes: http, https, socks4, socks5.
                    </p>
                  </div>
                  <Chip tone={pastedProxyCountMatches ? "success" : "warning"}>
                    {parsedPastedProxies.proxies.length} parsed
                  </Chip>
                </div>
                <textarea
                  id="pasted-proxies"
                  className="control mt-3 min-h-28 resize-y px-3 py-2 font-mono text-xs leading-5"
                  value={pastedProxyText}
                  onChange={(event) => setPastedProxyText(event.target.value)}
                  placeholder={"192.0.2.10:1080\nhttp://proxy.example:8080\nsocks5://host:port:username:password:label"}
                  spellCheck={false}
                />

                {(parsedPastedProxies.error || (validQuantity && !pastedProxyCountMatches)) && (
                  <div className="soft-danger mt-3 flex items-start gap-2 p-3 text-xs leading-5 text-red-100">
                    <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                    <span>
                      {parsedPastedProxies.error || `Paste at least ${pastedProxyRequiredLabel} valid proxy line(s). Parsed ${parsedPastedProxies.proxies.length}.`}
                    </span>
                  </div>
                )}

                {parsedPastedProxies.proxies.length > 0 && (
                  <div className="table-shell mt-3">
                    <table className="w-full border-collapse text-left text-[11px]">
                      <thead className="table-head">
                        <tr>
                          <th className="px-3 py-2 font-medium">New Profile</th>
                          <th className="px-3 py-2 font-medium">Proxy</th>
                          <th className="px-3 py-2 font-medium">Line</th>
                        </tr>
                      </thead>
                      <tbody className="table-body divide-y divide-white/[0.06]">
                        {parsedPastedProxies.proxies.slice(0, Math.max(1, validQuantity ? quantity : 6)).map((proxy, index) => (
                          <tr key={`${proxy.host}-${proxy.port}-${proxy.lineNumber}`}>
                            <td className="px-3 py-2 text-[#a99976]">new profile {index + 1}</td>
                            <td className="max-w-[420px] truncate px-3 py-2 font-mono text-[#efe2c2]">{maskPastedProxy(proxy)}</td>
                            <td className="px-3 py-2 text-[#ac9d7a]">{proxy.lineNumber}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {apiProxyMode && (
              <div className="grid max-w-[720px] grid-cols-[minmax(0,1fr)_240px] gap-4">
                <div>
                  <label htmlFor="api-proxy-country" className="text-xs font-medium text-[#ac9d7a]">
                    Country
                  </label>
                  <div className="mt-2">
                    <CountryPicker
                      id="api-proxy-country"
                      country={country}
                      recentlyUsedCountries={apiRecentCountries}
                      onChange={setCountry}
                    />
                  </div>
                </div>

                <div className="surface-card p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#efe2c2]">
                    <SlidersHorizontal size={15} className="text-mint-300" />
                    {apiProviderLabel} settings
                  </div>
                  <div className="mt-3 space-y-2 text-xs text-[#a99976]">
                    {mixedProxyMode ? (
                      <>
                        <div className="surface-card px-2.5 py-2">
                          <div className="flex justify-between gap-2"><span>NovProxy</span><span className="font-semibold text-[#efe2c2]">{novProxyQuantity}</span></div>
                          <div className="mt-1 flex justify-between gap-2 text-[11px]"><span>Port {settings.novProxy.startingPort}</span><span>{settings.novProxy.protocol}</span></div>
                        </div>
                        <div className="surface-card px-2.5 py-2">
                          <div className="flex justify-between gap-2"><span>Cliproxy</span><span className="font-semibold text-[#efe2c2]">{cliproxyQuantity}</span></div>
                          <div className="mt-1 flex justify-between gap-2 text-[11px]"><span>Port {settings.cliproxy.startingPort}</span><span>SOCKS5 · type 2</span></div>
                        </div>
                      </>
                    ) : proxyMode === "novproxy" ? (
                      <>
                        <div className="flex justify-between"><span>State</span><span className="text-[#efe2c2]">{settings.novProxy.state}</span></div>
                        <div className="flex justify-between"><span>City</span><span className="text-[#efe2c2]">{settings.novProxy.city}</span></div>
                      </>
                    ) : null}
                    {!mixedProxyMode && (
                      <>
                        <div className="flex justify-between"><span>Starting port</span><span className="text-[#efe2c2]">{selectedApiProviderSettings.startingPort}</span></div>
                        <div className="flex justify-between"><span>Protocol</span><span className="text-[#efe2c2]">{selectedApiProviderSettings.protocol}</span></div>
                        {proxyMode === "cliproxy" && <div className="flex justify-between"><span>Format</span><span className="text-[#efe2c2]">type 2</span></div>}
                      </>
                    )}
                  </div>
                  <Button className="mt-4 h-9 w-full" variant="secondary" onClick={() => setPage("settings")}>
                    Open Settings
                  </Button>
                </div>
              </div>
            )}

            {needsApiProxyKey && (
              <div className="soft-warning flex max-w-[720px] items-start gap-3 p-3 text-xs leading-5 text-[#efe2c2]">
                <WarningCircle size={16} className="mt-0.5 shrink-0" weight="fill" />
                <span>{missingApiProviders.join(" and ")} {missingApiProviders.length > 1 ? "need their API keys" : "needs its API key"} configured in Settings, process env, or `.env.local`. No profiles will be created until every required key is ready.</span>
              </div>
            )}

            <div className="surface-card-strong max-w-[760px] p-4">
              <label className="flex items-center gap-3 text-sm font-semibold text-[#fff1cf]">
                <input
                  type="checkbox"
                  checked={autoLoginChatGpt}
                  onChange={(event) => setAutoLoginChatGpt(event.target.checked)}
                  className="size-4 accent-[#d6a23f]"
                />
                ChatGPT Auto Login
              </label>

              {autoLoginChatGpt && (
                <div className="mt-4 space-y-4">
                  <div>
                    <label htmlFor="chatgpt-accounts" className="text-xs font-medium text-[#ac9d7a]">
                      Accounts
                    </label>
                    <textarea
                      id="chatgpt-accounts"
                      className="control mt-2 min-h-28 resize-y px-3 py-2 font-mono text-xs leading-5"
                      value={accountsText}
                      onChange={(event) => setAccountsText(event.target.value)}
                      placeholder={"Leave blank to use test.txt\nusername<TAB>password<TAB>2faSecret\nusername<TAB>password<TAB>2faSecret"}
                      spellCheck={false}
                    />
                  </div>

                  <div className="grid grid-cols-[220px_minmax(0,1fr)] gap-4">
                    <div>
                      <label htmlFor="chatgpt-max-parallel" className="text-xs font-medium text-[#ac9d7a]">
                        Max parallel login profiles
                      </label>
                      <input
                        id="chatgpt-max-parallel"
                        type="number"
                        min={1}
                        step={1}
                        value={maxParallelLoginInput}
                        onChange={(event) => setMaxParallelLoginInput(event.target.value)}
                        className="control mt-2 h-10 px-3 text-sm"
                        aria-invalid={!validMaxParallelLogin}
                      />
                    </div>

                  </div>

                  {browserProvider === "gpm" && (
                    <p className="text-xs leading-5 text-[#ac9d7a]">
                      GPM opens at most 2 browsers at a time. It continues opening the batch while earlier logins are pending; this setting limits simultaneous login attempts.
                      {" "}Login stays active until you press Stop. After fixing a proxy, reopen the same profile to resume; closing a profile does not cancel its login.
                    </p>
                  )}

                  <label className="flex items-center gap-3 text-xs font-medium text-[#d1c2a2]">
                    <input
                      type="checkbox"
                      checked={effectiveAutoArrangeProfileWindows}
                      disabled={browserProvider !== "gpm"}
                      onChange={(event) => setAutoArrangeProfileWindows(event.target.checked)}
                      className="size-4 accent-[#d6a23f]"
                    />
                    {browserProvider === "gpm" ? "Auto arrange this login batch" : "Arrange all windows before login"} into 3 columns (up to 9 profiles) or 4 columns (10+ profiles)
                  </label>

                  <div className="grid grid-cols-4 gap-2 text-[11px] text-[#ac9d7a]">
                    <div className="surface-card px-3 py-2">
                      <div className="text-[#8b7d63]">Extension bridge</div>
                      <div className="mt-1 font-medium text-[#5a3e10]">
                        {browserProvider === "gpm" ? "runtime verified by event" : "ready on create"}
                      </div>
                    </div>
                    <div className="surface-card px-3 py-2">
                      <div className="text-[#8b7d63]">Startup URL nonce</div>
                      <div className="mt-1 font-medium text-[#5a3e10]">enabled</div>
                    </div>
                    <div className="surface-card px-3 py-2">
                      <div className="text-[#8b7d63]">Account mapping</div>
                      <div className="mt-1 font-medium text-[#5a3e10]">nonce matched</div>
                    </div>
                    <div className="surface-card px-3 py-2">
                      <div className="text-[#8b7d63]">Window arrange</div>
                      <div className="mt-1 font-medium text-[#5a3e10]">
                        {effectiveAutoArrangeProfileWindows ? "3/4-column exact grid" : "off"}
                      </div>
                    </div>
                  </div>

                  {browserProvider !== "gpm" && maxParallelLogin > 5 && (
                    <div className="soft-warning flex items-start gap-2 p-3 text-xs leading-5 text-[#efe2c2]">
                      <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                      <span>More than 5 parallel logins can make slow proxies and auth checks harder to inspect.</span>
                    </div>
                  )}

                  {useAccountsFileFallback && (
                    <div className="soft-warning flex items-start gap-2 p-3 text-xs leading-5 text-[#efe2c2]">
                      <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                      <span>Accounts box is empty, so Create will use the first valid line(s) from `test.txt`.</span>
                    </div>
                  )}

                  {(parsedAccounts.error || !accountCountMatches || !validMaxParallelLogin) && (
                    <div className="soft-danger flex items-start gap-2 p-3 text-xs leading-5 text-red-100">
                      <WarningCircle size={15} className="mt-0.5 shrink-0" weight="fill" />
                      <span>
                        {parsedAccounts.error || (!validMaxParallelLogin
                          ? "Max parallel login profiles must be 1 or higher."
                          : `Account count must equal quantity (${quantity}). Parsed ${parsedAccounts.accounts.length}.`)}
                      </span>
                    </div>
                  )}

                  {accountPreview.length > 0 && (
                    <div className="table-shell">
                      <table className="w-full border-collapse text-left text-[11px]">
                        <thead className="table-head">
                          <tr>
                            <th className="px-3 py-2 font-medium">New Profile</th>
                            <th className="px-3 py-2 font-medium">Username</th>
                            <th className="px-3 py-2 font-medium">Password</th>
                            <th className="px-3 py-2 font-medium">2FA Secret</th>
                          </tr>
                        </thead>
                        <tbody className="table-body divide-y divide-white/[0.06]">
                          {accountPreview.map((account, index) => (
                            <tr key={`${account.username}-${index}`}>
                              <td className="px-3 py-2 text-[#a99976]">new profile {index + 1}</td>
                              <td className="max-w-[260px] truncate px-3 py-2 text-[#efe2c2]">{account.username}</td>
                              <td className="px-3 py-2 text-[#ac9d7a]">{account.passwordMasked}</td>
                              <td className="px-3 py-2 text-[#ac9d7a]">{account.totpSecretMasked}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="bg-white/[0.022] p-6">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
              <ShieldCheck size={17} className="text-mint-300" />
              {browserProvider === "gpm" ? "GPM create contract" : "Fixed defaults"}
            </div>
            <div className="mt-4 space-y-2.5">
              <div className="surface-card flex items-center justify-between px-3 py-2.5 text-xs">
                <span className="text-[#a99976]">Proxy</span>
                <Chip tone={proxyMode === "direct" ? "success" : "accent"}>
                  {proxyMode === "novproxy"
                    ? `NovProxy ${country}`
                    : proxyMode === "cliproxy"
                      ? `Cliproxy ${country}`
                      : proxyMode === "mixed"
                        ? `Mixed ${novProxyQuantity}N / ${cliproxyQuantity}C ${country}`
                        : proxyMode === "pasted"
                          ? "Pasted proxies"
                          : "Without proxy"}
                </Chip>
              </div>
              <div className="surface-card flex items-center justify-between px-3 py-2.5 text-xs">
                <span className="text-[#a99976]">Account reuse</span>
                <Chip tone="success">Allowed</Chip>
              </div>
              {browserProvider === "gologin" ? baselineDefaults.map(([label, value]) => (
                  <div key={label} className="surface-card flex items-center justify-between px-3 py-2.5 text-xs">
                    <span className="text-[#a99976]">{label}</span>
                    <Chip tone="success">{value}</Chip>
                  </div>
                )) : (
                  <>
                    <div className="surface-card flex items-center justify-between gap-3 px-3 py-2.5 text-xs">
                      <span className="text-[#a99976]">Fingerprint settings</span>
                      <Chip tone="neutral">Managed by GPM</Chip>
                    </div>
                    <div className="surface-card flex items-center justify-between gap-3 px-3 py-2.5 text-xs">
                      <span className="text-[#a99976]">Fingerprint verification</span>
                      <Chip tone="warning">Not supported here</Chip>
                    </div>
                  </>
                )}
            </div>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-4 gap-3" aria-label="Quick Create safety information">
        {(browserProvider === "gpm" ? [
          "Every Create deletes all existing GPM profiles across all groups before creating new profiles; stored browser data may also be permanently removed.",
          "GPM group and profile limits still apply.",
          "The Local API check is read-only and restricted to 127.0.0.1.",
          "Helper runtime remains unverified until a bound browser event arrives."
        ] : [
          "Create writes real profiles to the signed-in GoLogin account.",
          "GoLogin account and workspace limits still apply.",
          "The tool controls GoLogin Desktop UI and does not call the GoLogin API.",
          "Avoid changing fingerprints on profiles that have already been used."
        ]).map((message) => (
          <div key={message} className="soft-warning p-3 text-[11px] leading-5 text-[#d1c2a2]">
            {message}
          </div>
        ))}
      </section>

      {(jobStatus === "running" || hasResults) && (
        <>
          <JobProgress />
          {gpmTrialLimitReached && (
            <div className="soft-warning p-4 text-sm leading-6 text-[#f2d7aa]" role="alert">
              GPM trial license profile limit reached: {gpmCreateProgress.created} created, {gpmCreateProgress.failed} not created in this batch.
              GPM cannot open profiles it refused to create. Free profile slots or upgrade the GPM license before creating another batch.
            </div>
          )}
          {showChatGptStatus && browserProvider === "gpm" && (
            <div className="surface-card-strong p-4">
              <div className="flex flex-wrap items-end gap-3">
                <label className="min-w-[320px] flex-1 text-xs font-medium text-[#d1c2a2]">
                  Account for exact-profile retry
                  <input
                    className="control mt-2 h-10 px-3 text-sm"
                    type="password"
                    value={retryAccountText}
                    onChange={(event) => setRetryAccountText(event.target.value)}
                    placeholder="username|password|2FA secret"
                    autoComplete="off"
                  />
                </label>
                <p className="max-w-[420px] text-[11px] leading-5 text-[#a99976]">
                  Retry verifies the existing GPM instance and profile ID, closes that exact selected profile if it is still running, then reopens it for login. It never creates another profile.
                </p>
              </div>
              {parsedRetryAccount.error && <p className="mt-2 text-xs text-red-200">{parsedRetryAccount.error}</p>}
            </div>
          )}
          {showChatGptStatus && <ChatGptLoginStatusTable
            logs={logs}
            instanceId={settings.gpm.apiVersion === "v3" ? `legacy-v3:${settings.gpm.instanceId}` : settings.gpm.instanceId}
            retryEnabled={Boolean(parsedRetryAccount.account) && jobStatus !== "running"}
            retryAccountUsername={parsedRetryAccount.account ? safeChatGptAccountPreview(parsedRetryAccount.account).username : ""}
            onRetry={retryLogin}
          />}
          <ProfileTable resultsOnly />
        </>
      )}
      {browserProvider === "gologin" && fingerprintRegistry && fingerprintRegistry.entries.length > 0 && (
        <FingerprintVerificationTable
          entries={fingerprintRegistry.entries}
          loading={fingerprintLoading}
          onMeasure={(entry, phase) => measureFingerprint({
            profileId: entry.profileId,
            profileName: entry.profileName,
            phase
          })}
        />
      )}
      <ScreenshotViewer />
    </div>
  );
}

function runState(entry: ObservedProfileEntry, phase: "A" | "B" | "C"): string {
  return entry.runs.some((run) => run.phase === phase) ? "measured" : "pending";
}

function nextFingerprintPhase(entry: ObservedProfileEntry): "A" | "B" | "C" | null {
  if (!entry.runs.some((run) => run.phase === "A")) return "A";
  if (!entry.runs.some((run) => run.phase === "B")) return "B";
  if (!entry.runs.some((run) => run.phase === "C")) return "C";
  return null;
}

function FingerprintVerificationTable({
  entries,
  loading,
  onMeasure
}: {
  entries: ObservedProfileEntry[];
  loading: boolean;
  onMeasure: (entry: ObservedProfileEntry, phase: "A" | "B" | "C") => void;
}) {
  return (
    <section className="panel overflow-hidden" aria-label="Observed fingerprint verification">
      <div className="border-b border-white/[0.07] px-6 py-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-[#fff1cf]">Observed profile isolation & fingerprint verification</h3>
            <p className="mt-1 text-xs leading-5 text-[#a99976]">
              Run C is enabled only after Runs A/B and is rejected unless GoLogin was restarted after Run B.
            </p>
          </div>
          <Chip tone="success">Account reuse: Allowed</Chip>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-[1380px] w-full border-collapse text-left text-[11px]">
          <thead className="table-head">
            <tr>
              {["Profile", "Isolation", "Initial", "Browser restart", "GoLogin restart", "Stable fields", "Volatile fields", "Collision", "Evidence", "Action"].map((header) => (
                <th key={header} className="px-3 py-3 font-medium">{header}</th>
              ))}
            </tr>
          </thead>
          <tbody className="table-body divide-y divide-white/[0.06]">
            {entries.map((entry) => {
              const phase = nextFingerprintPhase(entry);
              const isolation = entry.isolation.profileIdUnique
                && entry.isolation.storageDirectoryUnique
                && entry.isolation.storageMarkerUnique
                && entry.isolation.storageMarkerStable;
              return (
                <tr key={entry.profileId}>
                  <td className="px-3 py-3">
                    <div className="font-semibold text-[#efe2c2]">{entry.profileName}</div>
                    <div className="mt-1 font-mono text-[10px] text-[#8b7d63]">{entry.profileId}</div>
                  </td>
                  <td className="px-3 py-3"><Chip tone={isolation ? "success" : entry.runs.length ? "warning" : "neutral"}>{isolation ? "pass" : entry.runs.length ? "check" : "pending"}</Chip></td>
                  <td className="px-3 py-3 text-[#a99976]">{runState(entry, "A")}</td>
                  <td className="px-3 py-3 text-[#a99976]">{runState(entry, "B")}</td>
                  <td className="px-3 py-3 text-[#a99976]">{runState(entry, "C")}</td>
                  <td className="max-w-[220px] px-3 py-3 text-[#a99976]">{entry.stability.stableFields.join(", ") || "pending"}</td>
                  <td className="max-w-[220px] px-3 py-3 text-[#d1c2a2]">{entry.stability.volatileFields.join(", ") || "none observed"}</td>
                  <td className="px-3 py-3">
                    <Chip tone={entry.distinctness.exactStableSignatureCollision ? "warning" : "neutral"}>
                      {entry.distinctness.exactStableSignatureCollision
                        ? `match ${entry.distinctness.matchedProfileIds.length}`
                        : entry.distinctness.comparableEnvironment ? "none" : "not comparable"}
                    </Chip>
                  </td>
                  <td className="max-w-[220px] truncate px-3 py-3 font-mono text-[#8b7d63]" title={entry.evidencePath}>{entry.evidencePath ?? "pending"}</td>
                  <td className="px-3 py-3">
                    {phase ? (
                      <Button
                        className="h-8 whitespace-nowrap px-3 text-[11px]"
                        variant="secondary"
                        disabled={loading}
                        onClick={() => onMeasure(entry, phase)}
                      >
                        {phase === "A" ? "Measure Run A" : phase === "B" ? "Measure Run B" : "Measure Run C after restart"}
                      </Button>
                    ) : <Chip tone={entry.verification === "success" ? "success" : "warning"}>{entry.verification}</Chip>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

type ChatGptLogDetails = {
  provider?: BrowserProvider;
  instanceId?: string;
  profileId?: string;
  itemId?: string;
  helperVersion?: string;
  chatgptStatus?: string;
  account?: string;
  nonceMasked?: string;
  extensionEvent?: string;
  notes?: string;
  attempts?: number;
  proxyRotateUsed?: boolean;
  retry?: number;
};

type ChatGptStatusRow = {
  key: string;
  provider: BrowserProvider | "unknown";
  instanceId: string;
  profileId: string;
  profile: string;
  account: string;
  nonce: string;
  create: string;
  browser: string;
  extension: string;
  login: string;
  notes: string;
  manualAction?: ReturnType<typeof chatGptLoginManualAction>;
};

function chatGptDetails(details: unknown): ChatGptLogDetails {
  if (!details || typeof details !== "object") return {};
  const record = details as Record<string, unknown>;
  return {
    provider: record.provider === "gologin" || record.provider === "gpm" ? record.provider : undefined,
    instanceId: typeof record.instanceId === "string" ? record.instanceId : undefined,
    profileId: typeof record.profileId === "string" ? record.profileId : undefined,
    itemId: typeof record.itemId === "string" ? record.itemId : undefined,
    helperVersion: typeof record.helperVersion === "string" ? record.helperVersion : undefined,
    chatgptStatus: typeof record.chatgptStatus === "string" ? record.chatgptStatus : undefined,
    account: typeof record.account === "string" ? record.account : undefined,
    nonceMasked: typeof record.nonceMasked === "string" ? record.nonceMasked : undefined,
    extensionEvent: typeof record.extensionEvent === "string" ? record.extensionEvent : undefined,
    notes: typeof record.notes === "string" ? record.notes : undefined,
    attempts: typeof record.attempts === "number" ? record.attempts : undefined,
    proxyRotateUsed: typeof record.proxyRotateUsed === "boolean" ? record.proxyRotateUsed : undefined,
    retry: typeof record.retry === "number" ? record.retry : undefined
  };
}

function buildChatGptRows(logs: LogRecord[], fallbackInstanceId: string): ChatGptStatusRow[] {
  const rows = new Map<string, ChatGptStatusRow>();
  const ensure = (profile: string, provider: BrowserProvider | "unknown", instanceId: string, profileId: string, itemId = "") => {
    const key = `${provider}:${instanceId || "default"}:${profileId || itemId || profile}`;
    const existing = rows.get(key);
    if (existing) return existing;
    const pendingEntry = [...rows.entries()].find(([, row]) => row.provider === provider
      && row.instanceId === instanceId
      && row.profile === profile
      && !row.profileId);
    if (pendingEntry && profileId) {
      const [pendingKey, pendingRow] = pendingEntry;
      rows.delete(pendingKey);
      const upgraded = { ...pendingRow, key, profileId };
      rows.set(key, upgraded);
      return upgraded;
    }
    const row: ChatGptStatusRow = {
      key,
      provider,
      instanceId,
      profileId,
      profile,
      account: "",
      nonce: "",
      create: "pending",
      browser: "",
      extension: "",
      login: "",
      notes: ""
    };
    rows.set(key, row);
    return row;
  };

  for (const log of logs) {
    if (!log.profile) continue;
    if (!log.action.startsWith("chatgpt:") && !log.action.startsWith("create:")) continue;
    const details = chatGptDetails(log.details);
    const provider = details.provider
      ?? ((log as LogRecord & { provider?: BrowserProvider }).provider)
      ?? "unknown";
    const profileId = details.profileId ?? log.profileId ?? "";
    const instanceId = details.instanceId ?? (provider === "gpm" ? fallbackInstanceId : "");
    const row = ensure(log.profile, provider, instanceId, profileId, details.itemId);
    if (log.action === "create:complete") row.create = log.status;
    if (!log.action.startsWith("chatgpt:")) continue;
    if (details.account) row.account = details.account;
    if (details.nonceMasked) row.nonce = details.nonceMasked;
    if (details.extensionEvent) row.extension = details.extensionEvent;
    if (details.helperVersion) row.extension = `helper ${details.helperVersion} verified`;
    const status = details.chatgptStatus ?? log.action.replace("chatgpt:", "");
    if (status === "starting_profile" || status === "browser_started") row.browser = status;
    else if (status === "chatgpt_tab_ready" || status === "bridge_started") row.extension = status;
    else if ([
      "filling_email", "filling_password", "filling_totp", "login_success", "already_logged_in",
      "claim_offer_waiting_for_user", "claim_offer_completed", "invalid_credentials", "invalid_totp",
      "failed", "manual_action_required", "proxy_or_page_slow"
    ].includes(status)) {
      row.login = status;
      row.manualAction = chatGptLoginManualAction(status, details.notes ?? log.message);
    }
    row.notes = log.message ?? row.notes;
  }

  return [...rows.values()];
}

function ChatGptLoginStatusTable({
  logs,
  instanceId,
  retryEnabled,
  retryAccountUsername,
  onRetry
}: {
  logs: LogRecord[];
  instanceId: string;
  retryEnabled: boolean;
  retryAccountUsername: string;
  onRetry: (profile: ProfileRef) => void;
}) {
  const rows = buildChatGptRows(logs, instanceId);
  if (!rows.length) return null;

  return (
    <div className="table-shell">
      <div className="max-h-[360px] overflow-auto">
        <table className="w-full border-collapse text-left text-xs" aria-label="ChatGPT auto-login status">
          <thead className="table-head sticky top-0 z-10 text-[11px]">
            <tr>
              {["Provider", "Profile", "Profile ID", "Account", "Nonce", "Browser", "Extension", "Login", "Notes", "Action"].map((header) => (
                <th key={header} className="px-4 py-3 font-medium">{header}</th>
              ))}
            </tr>
          </thead>
          <tbody className="table-body divide-y divide-white/[0.06]">
            {rows.map((row) => (
              <tr key={row.key} className="hover:bg-white/[0.04]">
                <td className="px-4 py-3 uppercase text-[#a99976]">{row.provider}</td>
                <td className="max-w-[180px] truncate px-4 py-3 font-semibold text-[#efe2c2]">{row.profile}</td>
                <td className="max-w-[180px] truncate px-4 py-3 font-mono text-[#8b7d63]">{row.profileId || "—"}</td>
                <td className="max-w-[240px] truncate px-4 py-3 text-[#d1c2a2]">{row.account}</td>
                <td className="px-4 py-3 text-[#a99976]">{row.nonce}</td>
                <td className="px-4 py-3 text-[#a99976]">{row.browser}</td>
                <td className="px-4 py-3 text-[#a99976]">{row.extension}</td>
                <td className="px-4 py-3 text-[#a99976]">{row.manualAction?.label ?? row.login}</td>
                <td className={`max-w-[260px] px-4 py-3 text-[#8b7d63] ${row.manualAction ? "" : "truncate"}`}>{row.manualAction?.message ?? row.notes}</td>
                <td className="px-4 py-3">
                  {!row.manualAction && row.provider === "gpm" && row.instanceId && row.profileId
                    && ["failed", "manual_action_required", "invalid_credentials", "invalid_totp", "proxy_or_page_slow"].includes(row.login) ? (
                      <Button
                        className="h-8 px-3 text-[11px]"
                        variant="secondary"
                        disabled={!retryEnabled || Boolean(row.account && row.account !== retryAccountUsername)}
                        title={row.account && row.account !== retryAccountUsername ? "The pasted account does not match this profile's masked account." : undefined}
                        onClick={() => onRetry({ provider: "gpm", instanceId: row.instanceId, profileId: row.profileId, name: row.profile })}
                      >
                        Retry login
                      </Button>
                    ) : <span className="text-[#8b7d63]">—</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

