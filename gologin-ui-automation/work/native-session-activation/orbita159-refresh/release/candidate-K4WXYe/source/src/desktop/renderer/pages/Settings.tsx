import { DEFAULT_PROXY_BATCH_SIZE } from "../../../core/autoCreateLimits.js";
import { FloppyDisk } from "@phosphor-icons/react/FloppyDisk";
import { LockKey } from "@phosphor-icons/react/LockKey";
import { TestTube } from "@phosphor-icons/react/TestTube";
import { editKey, editSection, editSetting, finishSave, readDraft, type SettingsDraft } from "./settingsDraft.js";
import { useRef, useState } from "react";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../../../core/types.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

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
    <label className="grid min-w-0 grid-cols-1 gap-3 border-b border-white/[0.065] py-4 last:border-0 lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-6 xl:grid-cols-[230px_minmax(0,1fr)]">
      <span>
        <span className="block text-xs font-semibold text-[#efe2c2]">{label}</span>
        {description && <span className="mt-1 block text-[11px] leading-5 text-[#a99976]">{description}</span>}
      </span>
      {children}
    </label>
  );
}

export function Settings() {
  const stored = useAppStore((state) => state.settings);
  const saveSettings = useAppStore((state) => state.saveSettings);
  const testNovProxy = useAppStore((state) => state.testNovProxy);
  const testCliproxy = useAppStore((state) => state.testCliproxy);
  const testGpm = useAppStore((state) => state.testGpm);
  const gpmConnection = useAppStore((state) => state.gpmConnection);
  const gpmTesting = useAppStore((state) => state.gpmTesting);
  const gpmTestError = useAppStore((state) => state.gpmTestError);
  const gpmTestEndpoint = useAppStore((state) => state.gpmTestEndpoint);
  const [draft, setDraft] = useState<SettingsDraft>(() => new Map());
  const { settings, novProxyApiKeyInput, cliproxyApiKeyInput, noiProxyPasswordInput } = readDraft(stored, draft);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [novProxyTestResult, setNovProxyTestResult] = useState<string | null>(null);
  const [cliproxyTestResult, setCliproxyTestResult] = useState<string | null>(null);
  const validGpmPort = Number.isInteger(settings.gpm.port)
    && settings.gpm.port >= 1024
    && settings.gpm.port <= 65535;
  const validNoiProxy = Number.isInteger(settings.noiProxy.port)
    && settings.noiProxy.port >= 1 && settings.noiProxy.port <= 65535
    && Boolean(settings.noiProxy.host.trim())
    && (!settings.noiProxy.username.trim() || /^[a-zA-Z0-9_]+$/.test(settings.noiProxy.username.trim()));
  const matchingGpmConnection = gpmConnection?.apiVersion === settings.gpm.apiVersion
    && gpmConnection.port === settings.gpm.port
    ? gpmConnection
    : undefined;
  const testedEndpointMatches = gpmTestEndpoint?.apiVersion === settings.gpm.apiVersion
    && gpmTestEndpoint.port === settings.gpm.port;
  const matchingGpmTestError = testedEndpointMatches ? gpmTestError : undefined;
  const matchingGpmTesting = testedEndpointMatches && gpmTesting;

  const update = <K extends keyof RuntimeSettings>(key: K, value: RuntimeSettings[K]) => {
    setSaved(false);
    setDraft(current => editSetting(current, key, value));
  };

  const patchSection = <K extends "gpm" | "novProxy" | "cliproxy" | "noiProxy">(key: K, patch: Partial<RuntimeSettings[K]>) => {
    setSaved(false);
    setDraft(current => editSection(current, key, patch));
  };

  const selectGpmApiVersion = (apiVersion: RuntimeSettings["gpm"]["apiVersion"]) => {
    const switchingToLegacy = apiVersion === "v3";
    patchSection("gpm", {
      apiVersion,
      port: switchingToLegacy ? 19995 : 9495,
      instanceId: switchingToLegacy ? "gpm-v4-local" : DEFAULT_RUNTIME_SETTINGS.gpm.instanceId,
      groupId: "",
      browserVersion: ""
    });
  };

  const save = async () => {
    if (!validGpmPort || !validNoiProxy || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaved(false);
    try {
      await saveSettings({
        ...settings,
        noiProxy: {
          ...settings.noiProxy,
          password: noiProxyPasswordInput || undefined
        },
        novProxy: {
          ...settings.novProxy,
          apiKey: novProxyApiKeyInput.trim() || settings.novProxy.apiKey
        },
        cliproxy: {
          ...settings.cliproxy,
          apiKey: cliproxyApiKeyInput.trim() || settings.cliproxy.apiKey
        }
      });
      setDraft(current => finishSave(current, draft, true));
      setSaved(true);
    } catch {
      setDraft(current => finishSave(current, draft, false));
      setSaved(false);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const testNovProxyApi = async () => {
    setNovProxyTestResult(null);
    const result = await testNovProxy({
      ...settings.novProxy,
      apiKey: novProxyApiKeyInput.trim() || settings.novProxy.apiKey
    });
    if (result) setNovProxyTestResult(`Connected with ${result.source}; sample ${result.proxy ?? "unknown"}`);
  };

  const testCliproxyApi = async () => {
    setCliproxyTestResult(null);
    const result = await testCliproxy({
      ...settings.cliproxy,
      apiKey: cliproxyApiKeyInput.trim() || settings.cliproxy.apiKey
    });
    if (result) setCliproxyTestResult(`Connected with ${result.source}; sample ${result.proxy ?? "unknown"}`);
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Local runtime settings"
        description="Configure the GoLogin executable, loopback CDP endpoint, artifact locations, timeouts, retries and batch behavior."
        action={
          <Button disabled={saving || !validGpmPort || !validNoiProxy} onClick={() => void save()}>
            <FloppyDisk size={16} />{saving ? "Saving..." : saved && draft.size === 0 ? "Saved" : "Save settings"}
          </Button>
        }
      />

      <SectionTitle
        title="GPM browser provider"
        description="Configure the GPM Local API instance used by Quick Create. The endpoint is restricted to loopback."
        action={<Button variant="secondary" onClick={async () => {
          if (validGpmPort) await testGpm(settings.gpm);
        }} disabled={gpmTesting || !validGpmPort}><TestTube size={16} />{gpmTesting ? "Checking..." : "Test connection"}</Button>}
      />
      <div className="panel px-6 py-2">
        <div className="grid gap-3 border-b border-white/[0.065] py-5 sm:grid-cols-3">
          <div className="surface-card min-w-0 p-3">
            <div className="text-[11px] text-[#8b7d63]">Local API</div>
            <div className="mt-2"><Chip tone={matchingGpmConnection ? "success" : matchingGpmTesting ? "accent" : "warning"}>{matchingGpmConnection ? "Ready" : matchingGpmTesting ? "Checking" : "Unverified"}</Chip></div>
            <p className="mt-2 truncate text-[11px] text-[#a99976]" title={matchingGpmTestError}>{matchingGpmConnection ? `${matchingGpmConnection.sender || "GPM"} · ${matchingGpmConnection.profiles} profiles · API ${matchingGpmConnection.apiVersion}` : matchingGpmTestError || "Run the read-only connection test."}</p>
          </div>
          <div className="surface-card min-w-0 p-3">
            <div className="text-[11px] text-[#8b7d63]">Helper configuration</div>
            <div className="mt-2"><Chip tone={matchingGpmConnection?.helper.installed && matchingGpmConnection.helper.active ? "accent" : "warning"}>{matchingGpmConnection?.helper.installed ? matchingGpmConnection.helper.active ? matchingGpmConnection.helper.source === "launch" ? "Ready to load on start" : "Configured active" : "Configured inactive" : "Not detected"}</Chip></div>
            <p className="mt-2 truncate text-[11px] text-[#a99976]">{matchingGpmConnection?.helper.version || (settings.gpm.apiVersion === "v3" ? "GPM 4 helper availability not confirmed" : "No helper version reported")}</p>
          </div>
          <div className="surface-card min-w-0 p-3">
            <div className="text-[11px] text-[#8b7d63]">Helper runtime</div>
            <div className="mt-2"><Chip tone="neutral">Unverified</Chip></div>
            <p className="mt-2 text-[11px] leading-4 text-[#a99976]">Confirmed only by a bound event from a launched profile.</p>
          </div>
        </div>
        <Field label="GPM product / API" description="Choose the installed GPM generation. Changing this also applies its standard loopback port and a separate instance identity.">
          <select className="control h-10 min-w-0 px-3 text-sm" value={settings.gpm.apiVersion}
            onChange={(event) => selectGpmApiVersion(event.target.value === "v3" ? "v3" : "v1")}>
            <option value="v1">GPM Global 5 · Local API v1 · port 9495</option>
            <option value="v3">GPMLogin 4.x legacy · API v3 · port 19995</option>
          </select>
        </Field>
        <Field label="Local API port" description={`Standard ${settings.gpm.apiVersion === "v3" ? "GPMLogin 4.x API v3" : "GPM Global 5 API v1"} port is ${settings.gpm.apiVersion === "v3" ? 19995 : 9495}. Only 127.0.0.1 is accepted.`}>
          <div className="min-w-0">
          <input className="control h-10 px-3 text-sm" type="number" min={1024} max={65535} step={1} value={settings.gpm.port}
            aria-invalid={!validGpmPort}
            onChange={(event) => patchSection("gpm", { port: Number(event.target.value) })} />
          {!validGpmPort && <p className="mt-2 text-xs text-red-200">Enter a whole-number port from 1024 to 65535.</p>}
          </div>
        </Field>
        <Field label="Instance ID" description="Stable local identity used to keep profile mappings separate.">
          <input className="control h-10 px-3 text-sm" value={settings.gpm.instanceId}
            onChange={(event) => patchSection("gpm", { instanceId: event.target.value })} />
        </Field>
        <Field label="Default group" description={matchingGpmConnection ? `${matchingGpmConnection.groups} group(s) reported by the read-only preflight.` : "Run the connection test to load GPM groups."}>
          <select className="control h-10 min-w-0 px-3 text-sm" value={settings.gpm.groupId}
            onChange={(event) => patchSection("gpm", { groupId: event.target.value })}>
            <option value="">GPM default group</option>
            {matchingGpmConnection?.groupOptions.map((group) => <option key={group.id} value={group.id}>{group.name} · {group.id}</option>)}
            {settings.gpm.groupId && !matchingGpmConnection?.groupOptions.some((group) => group.id === settings.gpm.groupId) && (
              <option value={settings.gpm.groupId}>{settings.gpm.groupId} (saved)</option>
            )}
          </select>
        </Field>
        <Field label="Chromium version" description={settings.gpm.apiVersion === "v3" ? "Enter the exact Chromium version installed in GPM 4. Required before creating profiles." : "Options come from the latest read-only GPM preflight. Leave blank to use GPM's configured default."}>
          {settings.gpm.apiVersion === "v3" ? <input className="control h-10 min-w-0 px-3 text-sm" value={settings.gpm.browserVersion}
            placeholder="142.0.7444.163" onChange={(event) => patchSection("gpm", { browserVersion: event.target.value.trim() })} /> : <select className="control h-10 min-w-0 px-3 text-sm" value={settings.gpm.browserVersion}
            onChange={(event) => patchSection("gpm", { browserVersion: event.target.value })}>
            <option value="">GPM default</option>
            {matchingGpmConnection?.chromiumVersions.map((version) => <option key={version} value={version}>{version}</option>)}
            {settings.gpm.browserVersion && !matchingGpmConnection?.chromiumVersions.includes(settings.gpm.browserVersion) && (
              <option value={settings.gpm.browserVersion}>{settings.gpm.browserVersion} (saved)</option>
            )}
          </select>}
        </Field>
      </div>

      <div className="panel px-6 py-2">
        <Field label="GoLogin executable" description="Leave blank to use standard installation paths.">
          <input
            className="control h-10 px-3 text-sm"
            value={settings.appPath ?? ""}
            onChange={(event) => update("appPath", event.target.value || undefined)}
            placeholder="C:\Users\...\GoLogin.exe"
          />
        </Field>
        <Field label="Debug host" description="Locked to the local loopback interface.">
          <div className="relative">
            <LockKey size={15} className="absolute left-3 top-3 text-mint-300" />
            <input className="control h-10 bg-mint-400/[0.035] pl-9 pr-3 text-sm text-[#efe2c2]" value="127.0.0.1" readOnly />
          </div>
        </Field>
        <Field label="Debug port">
          <input className="control h-10 px-3 text-sm" type="number" min={1024} max={65535} value={settings.debugPort} onChange={(event) => update("debugPort", Number(event.target.value))} />
        </Field>
        <Field label="Screenshot folder">
          <input className="control h-10 px-3 text-sm" value={settings.screenshotFolder} onChange={(event) => update("screenshotFolder", event.target.value)} />
        </Field>
        <Field label="Log folder">
          <input className="control h-10 px-3 text-sm" value={settings.logFolder} onChange={(event) => update("logFolder", event.target.value)} />
        </Field>
        <Field label="Timeout" description="Milliseconds per UI operation.">
          <input className="control h-10 px-3 text-sm" type="number" min={1000} max={120000} value={settings.timeoutMs} onChange={(event) => update("timeoutMs", Number(event.target.value))} />
        </Field>
        <Field label="Retry count" description="Transient CDP connection attempts; validation and credential errors are never retried.">
          <input className="control h-10 px-3 text-sm" type="number" min={1} max={10} value={settings.retryCount} onChange={(event) => update("retryCount", Number(event.target.value))} />
        </Field>
        <Field label="Batch size" description="Auto reads the limit exposed by the GoLogin UI.">
          <select
            className="control h-10 px-3 text-sm"
            value={settings.batchSize === "auto" ? "auto" : "manual"}
            onChange={(event) => update("batchSize", event.target.value === "auto" ? "auto" : 10)}
          >
            <option value="auto">Auto</option>
            <option value="manual">Manual</option>
          </select>
          {settings.batchSize !== "auto" && (
            <input className="control mt-2 h-10 px-3 text-sm" type="number" min={1} value={settings.batchSize} onChange={(event) => update("batchSize", Number(event.target.value))} />
          )}
        </Field>
        <Field label="Stop on error">
          <button
            type="button"
            role="switch"
            aria-checked={settings.stopOnError}
            onClick={() => update("stopOnError", !settings.stopOnError)}
            className={`focus-ring relative h-6 w-11 rounded-full transition ${settings.stopOnError ? "bg-mint-400/45" : "bg-white/[0.14]"}`}
          >
            <span className={`absolute top-1 size-4 rounded-full bg-white shadow-sm transition-transform ${settings.stopOnError ? "left-1 translate-x-5" : "left-1"}`} />
          </button>
        </Field>
      </div>

      <SectionTitle
        title="Nối proxy provider"
        description="711Proxy is the default for Nối. Select Cliproxy explicitly to use it instead; there is no automatic fallback."
      />
      <div className="panel px-6 py-2">
        <Field label="Provider">
          <select className="control h-10 px-3 text-sm" value={settings.noiProxy.provider}
            onChange={(event) => patchSection("noiProxy", { provider: event.target.value === "cliproxy" ? "cliproxy" : "711proxy" })}>
            <option value="711proxy">711Proxy (default)</option>
            <option value="cliproxy">Cliproxy</option>
          </select>
        </Field>
        {settings.noiProxy.provider === "711proxy" && <>
          <Field label="Proxy host" description="Gateway hostname only, without a protocol or credentials.">
            <input className="control h-10 px-3 text-sm" value={settings.noiProxy.host}
              onChange={(event) => patchSection("noiProxy", { host: event.target.value })} />
          </Field>
          <Field label="Proxy port">
            <input className="control h-10 px-3 text-sm" type="number" min={1} max={65535} step={1} value={settings.noiProxy.port}
              onChange={(event) => patchSection("noiProxy", { port: Number(event.target.value) })} />
          </Field>
          <Field label="711Proxy base account" description="Enter only the base username. Country, province and sticky session parameters are added automatically.">
            <input className="control h-10 px-3 text-sm" value={settings.noiProxy.username} autoComplete="off" spellCheck={false}
              onChange={(event) => patchSection("noiProxy", { username: event.target.value })} />
          </Field>
          <Field label="711Proxy password" description="Leave blank to keep the saved password. Stored locally using Windows encryption.">
            <div className="grid gap-2">
              <input className="control h-10 px-3 text-sm" type="password" value={noiProxyPasswordInput}
                placeholder={settings.noiProxy.hasPassword ? "********" : "711Proxy password"} autoComplete="new-password"
                onChange={(event) => {
                  setSaved(false);
                  const input = event.target.value;
                  setDraft(current => editKey(current, "noiPassword", input));
                }} />
              <Chip tone={settings.noiProxy.hasPassword ? "success" : "warning"}>{settings.noiProxy.hasPassword ? "Password configured" : "No saved password"}</Chip>
            </div>
          </Field>
          <Field label="Selection policy" description="Applied whenever Nối requests a new proxy.">
            <p className="text-xs leading-5 text-[#d1c2a2]">Random Thai province · {DEFAULT_PROXY_BATCH_SIZE} sticky sessions · 20 minutes per session · fastest successful candidate. If all candidates fail, retry with another province, up to 3 rounds total.</p>
          </Field>
          {!validNoiProxy && <p className="py-3 text-xs text-red-200">Enter a host, a whole-number port from 1 to 65535, and a base account without proxy parameters.</p>}
        </>}
      </div>

      <SectionTitle
        title="NovProxy API"
        description="Configure proxy allocation for Quick Create and Rotate Proxy. API keys stay in the main process and are masked in the UI."
        action={
          <Button onClick={() => void testNovProxyApi()} variant="secondary">
            <TestTube size={16} />Test API
          </Button>
        }
      />

      <div className="panel px-6 py-2">
        <Field
          label="API key"
          description={settings.novProxy.hasApiKey ? `Configured from ${settings.novProxy.apiKeySource}` : "Set NOVPROXY_KEY in .env.local or enter a local key here."}
        >
          <div className="grid gap-2">
            <input
              className="control h-10 px-3 text-sm"
              type="password"
              value={novProxyApiKeyInput}
              onChange={(event) => {
                setSaved(false);
                const input = event.target.value;
                setDraft(current => editKey(current, "novKey", input));
              }}
              placeholder={settings.novProxy.hasApiKey ? "********" : "NOVPROXY_KEY"}
              autoComplete="off"
            />
            <div className="flex items-center gap-2">
              <Chip tone={settings.novProxy.hasApiKey ? "success" : "warning"}>
                {settings.novProxy.hasApiKey ? "Key configured" : "No key"}
              </Chip>
              {novProxyTestResult && <span className="text-xs text-[#d1c2a2]">{novProxyTestResult}</span>}
            </div>
          </div>
        </Field>
        <Field label="Starting port" description="NovProxy request parameter `port`; default is 443.">
          <input
            className="control h-10 px-3 text-sm"
            type="number"
            min={1}
            max={65535}
            value={settings.novProxy.startingPort}
            onChange={(event) => patchSection("novProxy", { startingPort: Number(event.target.value) })}
          />
        </Field>
        <Field label="State">
          <input
            className="control h-10 px-3 text-sm"
            value={settings.novProxy.state}
            onChange={(event) => patchSection("novProxy", { state: event.target.value || "Random" })}
          />
        </Field>
        <Field label="City">
          <input
            className="control h-10 px-3 text-sm"
            value={settings.novProxy.city}
            onChange={(event) => patchSection("novProxy", { city: event.target.value || "Random" })}
          />
        </Field>
        <Field label="Protocol" description="Default is socks5 for the NovProxy S5 endpoint.">
          <select
            className="control h-10 px-3 text-sm"
            value={settings.novProxy.protocol}
            onChange={(event) => patchSection("novProxy", { protocol: event.target.value === "http" ? "http" : "socks5" })}
          >
            <option value="socks5">socks5</option>
            <option value="http">http</option>
          </select>
        </Field>
        <Field label="Recently used countries">
          <div className="flex flex-wrap gap-2">
            {settings.novProxy.recentlyUsedCountries.length ? settings.novProxy.recentlyUsedCountries.map((country) => (
              <Chip key={country} tone="accent">{country}</Chip>
            )) : <span className="text-xs text-[#8b7d63]">No countries used yet.</span>}
          </div>
        </Field>
      </div>

      <SectionTitle
        title="Cliproxy API"
        description="Configure SOCKS5 allocation for Quick Create and Proxy Extractor. Cliproxy credentials remain separate from NovProxy."
        action={
          <Button onClick={() => void testCliproxyApi()} variant="secondary">
            <TestTube size={16} />Test API
          </Button>
        }
      />

      <div className="panel px-6 py-2">
        <Field
          label="API key"
          description={settings.cliproxy.hasApiKey ? `Configured from ${settings.cliproxy.apiKeySource}` : "Set CLIPROXY_KEY in .env.local or enter a local key here."}
        >
          <div className="grid gap-2">
            <input
              className="control h-10 px-3 text-sm"
              type="password"
              value={cliproxyApiKeyInput}
              onChange={(event) => {
                setSaved(false);
                const input = event.target.value;
                setDraft(current => editKey(current, "cliKey", input));
              }}
              placeholder={settings.cliproxy.hasApiKey ? "********" : "CLIPROXY_KEY"}
              autoComplete="off"
            />
            <div className="flex items-center gap-2">
              <Chip tone={settings.cliproxy.hasApiKey ? "success" : "warning"}>
                {settings.cliproxy.hasApiKey ? "Key configured" : "No key"}
              </Chip>
              {cliproxyTestResult && <span className="text-xs text-[#d1c2a2]">{cliproxyTestResult}</span>}
            </div>
          </div>
        </Field>
        <Field label="Reuse stopped profile ports" description="Reuse Cliproxy ports only after the current GoLogin UI confirms their profiles are stopped. Old profiles may need a new proxy when reopened. Running and uncertain profiles remain protected.">
          <input type="checkbox" checked={settings.cliproxy.recycleStoppedProfiles === true}
            onChange={(event) => patchSection("cliproxy", { recycleStoppedProfiles: event.target.checked })} />
        </Field>
        <Field label="Allocation policy" description="Current Cliproxy API endpoint and type-2 authenticated format.">
          <div className="grid gap-2 text-xs sm:grid-cols-3">
            <div className="surface-card px-3 py-2.5">
              <span className="block text-[#8b7d63]">Protocol</span>
              <span className="mt-1 block font-semibold text-[#efe2c2]">SOCKS5</span>
            </div>
            <div className="surface-card px-3 py-2.5">
              <span className="block text-[#8b7d63]">Starting port</span>
              <span className="mt-1 block font-semibold text-[#efe2c2]">443 automatic</span>
            </div>
            <div className="surface-card px-3 py-2.5">
              <span className="block text-[#8b7d63]">Format</span>
              <span className="mt-1 block break-all font-semibold text-[#efe2c2]">host:port:user:password</span>
            </div>
          </div>
        </Field>
        <Field label="Recently used countries">
          <div className="flex flex-wrap gap-2">
            {settings.cliproxy.recentlyUsedCountries.length ? settings.cliproxy.recentlyUsedCountries.map((country) => (
              <Chip key={country} tone="accent">{country}</Chip>
            )) : <span className="text-xs text-[#8b7d63]">No countries used yet.</span>}
          </div>
        </Field>
      </div>
    </div>
  );
}

