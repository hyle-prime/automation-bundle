import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Trash } from "@phosphor-icons/react/Trash";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useState } from "react";
import type { ProxyExtractionProvider, ProxyExtractionResult } from "../../../core/types.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { CountryPicker } from "../components/CountryPicker.js";
import { useAppStore } from "../store/appStore.js";

export function ProxyExtractor() {
  const settings = useAppStore((state) => state.settings);
  const setPage = useAppStore((state) => state.setPage);
  const [provider, setProvider] = useState<ProxyExtractionProvider>("cliproxy");
  const [country, setCountry] = useState("US");
  const [quantityInput, setQuantityInput] = useState("1");
  const [result, setResult] = useState<ProxyExtractionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [copied, setCopied] = useState(false);

  const providerSettings = provider === "cliproxy" ? settings.cliproxy : settings.novProxy;
  const providerLabel = provider === "cliproxy" ? "Cliproxy" : "NovProxy";
  const maxQuantity = provider === "cliproxy" ? 200 : 60;
  const quantity = Number(quantityInput);
  const validQuantity = quantityInput.trim() !== ""
    && Number.isInteger(quantity)
    && quantity >= 1
    && quantity <= maxQuantity;
  const canFetch = validQuantity && Boolean(country) && Boolean(providerSettings.hasApiKey)
    && !fetching;

  const selectProvider = (next: ProxyExtractionProvider) => {
    setProvider(next);
    setResult(null);
    setError(null);
    setCopied(false);
  };

  const fetchProxies = async () => {
    if (!canFetch) return;
    setFetching(true);
    setResult(null);
    setError(null);
    setCopied(false);
    try {
      const extracted = await window.gologin.extractProxies({ provider, country, quantity });
      setResult(extracted);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setFetching(false);
    }
  };

  const copyAll = async () => {
    if (!result?.proxies.length) return;
    await window.gologin.copyProxyText(result.proxies.join("\r\n"));
    setCopied(true);
  };

  const clear = () => {
    setResult(null);
    setError(null);
    setCopied(false);
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Proxy Extractor"
        description="Allocate authenticated proxies independently while GoLogin jobs continue. Results remain local to this page."
        action={result?.proxies.length ? (
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={clear} aria-label="Clear extracted proxies">
              <Trash size={16} />Clear
            </Button>
            <Button onClick={() => void copyAll()}>
              {copied ? <Check size={16} /> : <Copy size={16} />}
              {copied ? "Copied" : "Copy all"}
            </Button>
          </div>
        ) : undefined}
      />

      <section className="panel overflow-hidden">
        <div className="grid grid-cols-[minmax(0,1fr)_220px] border-b border-white/[0.07]">
          <div className="space-y-5 p-6">
            <div>
              <div className="text-xs font-semibold text-[#d1c2a2]">Provider</div>
              <div className="mt-2 grid max-w-[560px] grid-cols-2 rounded-lg border border-white/[0.09] bg-black/20 p-1">
                {(["cliproxy", "novproxy"] as const).map((item) => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => selectProvider(item)}
                    className={`focus-ring h-10 rounded-lg text-sm font-semibold transition ${
                      provider === item
                        ? "bg-mint-400/[0.16] text-[#fff1cf] shadow-sm"
                        : "text-[#9f8f6f] hover:bg-white/[0.05] hover:text-[#efe2c2]"
                    }`}
                  >
                    {item === "cliproxy" ? "Cliproxy" : "NovProxy"}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid max-w-[760px] grid-cols-[minmax(0,1fr)_180px] gap-4">
              <div>
                <label htmlFor="extractor-country" className="text-xs font-semibold text-[#d1c2a2]">Country</label>
                <div className="mt-2">
                  <CountryPicker
                    id="extractor-country"
                    country={country}
                    recentlyUsedCountries={providerSettings.recentlyUsedCountries}
                    onChange={(value) => {
                      setCountry(value);
                      setResult(null);
                      setCopied(false);
                    }}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="extractor-quantity" className="text-xs font-semibold text-[#d1c2a2]">Quantity</label>
                <input
                  id="extractor-quantity"
                  className="control mt-2 h-11 px-3 text-lg font-semibold"
                  type="number"
                  min={1}
                  max={maxQuantity}
                  value={quantityInput}
                  onChange={(event) => {
                    setQuantityInput(event.target.value);
                    setResult(null);
                    setCopied(false);
                  }}
                  aria-invalid={!validQuantity}
                />
                <p className="mt-2 text-[11px] leading-5 text-[#8b7d63]">1 to {maxQuantity} per request</p>
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between bg-white/[0.022] p-6">
            <div>
              <div className="text-[11px] uppercase text-[#8b7d63]">Allocation</div>
              <div className="mt-2 text-lg font-semibold text-[#fff1cf]">{providerLabel}</div>
              <div className="mt-4 space-y-2 text-xs text-[#a99976]">
                <div className="flex justify-between gap-3"><span>Country</span><span className="font-semibold text-[#efe2c2]">{country}</span></div>
                <div className="flex justify-between gap-3"><span>Protocol</span><span className="font-semibold text-[#efe2c2]">{providerSettings.protocol}</span></div>
                <div className="flex justify-between gap-3"><span>Key</span><Chip tone={providerSettings.hasApiKey ? "success" : "warning"}>{providerSettings.hasApiKey ? "ready" : "missing"}</Chip></div>
                <div className="flex justify-between gap-3"><span>Job access</span><Chip tone="success">independent</Chip></div>
              </div>
            </div>
            <Button className="mt-6 h-11 w-full" disabled={!canFetch} onClick={() => void fetchProxies()}>
              <DownloadSimple size={16} />{fetching ? "Fetching" : "Fetch proxies"}
            </Button>
          </div>
        </div>

        {!providerSettings.hasApiKey && (
          <div className="soft-warning m-5 flex items-start gap-3 p-3 text-xs leading-5 text-[#efe2c2]">
            <WarningCircle size={16} className="mt-0.5 shrink-0" weight="fill" />
            <span>{providerLabel} needs its own API key. Configure it in Settings before fetching.</span>
            <button type="button" className="ml-auto shrink-0 font-semibold text-mint-200 hover:text-[#fff1cf]" onClick={() => setPage("settings")}>Open Settings</button>
          </div>
        )}

        {error && (
          <div className="soft-danger m-5 flex items-start gap-3 p-3 text-xs leading-5 text-red-100">
            <WarningCircle size={16} className="mt-0.5 shrink-0" weight="fill" />
            <span>{error}</span>
          </div>
        )}

        {result && (
          <div>
            <div className="flex items-center justify-between border-b border-white/[0.07] px-6 py-4">
              <div>
                <h2 className="text-sm font-semibold text-[#fff1cf]">Extracted proxies</h2>
                <p className="mt-1 text-xs text-[#a99976]">{result.quantity} {result.country} credential(s), starting port {result.startingPort}</p>
              </div>
              <Chip tone="success">Not persisted</Chip>
            </div>
            <div className="max-h-[430px] overflow-auto">
              <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                <thead className="table-head sticky top-0 z-10 text-[11px]">
                  <tr>
                    <th className="w-16 px-4 py-3 font-medium">#</th>
                    <th className="px-4 py-3 font-medium">Proxy credential</th>
                    <th className="w-28 px-4 py-3 font-medium">Protocol</th>
                  </tr>
                </thead>
                <tbody className="table-body divide-y divide-white/[0.06]">
                  {result.proxies.map((proxy, index) => (
                    <tr key={`${index}-${proxy}`} className="hover:bg-white/[0.04]">
                      <td className="px-4 py-3 text-[#8b7d63]">{index + 1}</td>
                      <td className="px-4 py-3 font-mono text-[11px] text-[#efe2c2]">{proxy}</td>
                      <td className="px-4 py-3 text-[#a99976]">{result.protocol}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {!result && !error && providerSettings.hasApiKey && (
          <div className="px-6 py-10 text-center text-xs text-[#8b7d63]">
            Proxy passwords will be shown in full here for copying and cleared when this page is left.
          </div>
        )}
      </section>
    </div>
  );
}
