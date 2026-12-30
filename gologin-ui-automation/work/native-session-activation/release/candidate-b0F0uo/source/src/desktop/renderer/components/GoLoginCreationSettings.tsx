import type { GoLoginCreationSettings } from "../../../core/gologinCreationPolicy.js";
import type { AdvancedConfig } from "../../../config/schema.js";

export function GoLoginCreationSettingsEditor({ value, onChange, disabled }: {
  value: GoLoginCreationSettings; onChange: (value: GoLoginCreationSettings) => void; disabled: boolean;
}) {
  const advanced = value.advanced ?? {};
  const setAdvanced = (key: keyof AdvancedConfig, next: unknown) => {
    const updated = { ...advanced, [key]: next };
    if (next === undefined) delete updated[key];
    onChange({ ...value, advanced: updated });
  };
  const fieldClass = "mt-1 w-full rounded border border-white/10 bg-[#181714] px-3 py-2 text-sm";
  return <section className="panel p-5" aria-label="GoLogin creation settings">
    <h3 className="text-sm font-semibold text-[#fff1cf]">GoLogin · cấu hình profile mới</h3>
    <p className="mt-2 text-xs text-[#a99976]">Mac ARM: WebRTC Off, múi giờ Asia/Bangkok và vị trí Bangkok thủ công. Mặc định các OS khác dùng timezone, geolocation và WebRTC theo IP. Đọc lại cấu hình sau khi lưu.</p>
    <fieldset disabled={disabled} className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <label>Operating system<select aria-label="Operating system" className={fieldClass} value={value.os ?? "Windows 11"} onChange={e => onChange({ ...value, os: e.target.value as GoLoginCreationSettings["os"] })}>
        {["Windows 11", "Windows 10", "Mac Intel", "Mac ARM", "Linux", "Android"].map(os => <option key={os}>{os}</option>)}
      </select></label>
      <label>Languages<select aria-label="Languages" className={fieldClass} value={value.locale ?? "english"} onChange={e => onChange({ ...value, locale: e.target.value as GoLoginCreationSettings["locale"] })}>
        <option value="english">English · en-US,en</option><option value="thai">Thai · th-TH,th,en-US,en</option><option value="ip">Based on IP</option>
      </select></label>
      <label>Media devices<select aria-label="Media devices" className={fieldClass} value={value.media ?? "text"} onChange={e => onChange({ ...value, media: e.target.value as GoLoginCreationSettings["media"] })}>
        <option value="text">Text · Mask 1 / 1 / 1</option><option value="voice">Voice · thiết bị thật</option>
      </select></label>
      <label>Rendering<select aria-label="Rendering" className={fieldClass} value={value.rendering ?? "generated"} onChange={e => onChange({ ...value, rendering: e.target.value as GoLoginCreationSettings["rendering"] })}>
        <option value="generated">Giữ chế độ GoLogin sinh · metadata Mask</option><option value="native">Native · Off / metadata Real</option>
      </select></label>
      <label>Screen resolution<select aria-label="Screen resolution" className={fieldClass} value={advanced.resolution ?? ""} onChange={e => setAdvanced("resolution", e.target.value || undefined)}>
        <option value="">Giữ GoLogin sinh</option><option>1920x1080</option><option>1366x768</option>
      </select></label>
      <label>Orbita version<input aria-label="Orbita version" className={fieldClass} placeholder="Giữ phiên bản GoLogin đang chọn" value={advanced.orbitaVersion ?? ""} onChange={e => setAdvanced("orbitaVersion", e.target.value.trim() || undefined)} /></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={advanced.potentiallyVulnerablePlugins ?? false} onChange={e => setAdvanced("potentiallyVulnerablePlugins", e.target.checked)} />Plugins · bật khi cần PDF / DRM</label>
    </fieldset>
    <details className="mt-4 text-xs text-[#a99976]"><summary className="cursor-pointer">Storage, lưu dữ liệu và phần cứng</summary>
      <fieldset disabled={disabled} className="mt-3 grid gap-3 sm:grid-cols-3">
        {([
          ["localStorage", "Local Storage", true], ["extensionStorage", "Extension storage", true],
          ["googleServices", "Google services", true], ["fontMasking", "Fonts masking", true],
          ["doNotTrack", "DoNotTrack", false], ["systemExtensions", "System Extensions", false]
        ] as const).map(([key, label, initial]) => <label key={key} className="flex items-center gap-2"><input type="checkbox" checked={advanced[key] ?? initial} onChange={e => setAdvanced(key, e.target.checked)} />{label}</label>)}
        {([["bookmarkSaving", "Bookmark saving"], ["historySaving", "History saving"], ["passwordSaving", "Password saving"]] as const).map(([key, label]) => <label key={key}>{label}<select aria-label={label} className={fieldClass} value={advanced[key] === undefined ? "" : String(advanced[key])} onChange={e => setAdvanced(key, e.target.value === "" ? undefined : e.target.value === "true")}><option value="">Giữ mặc định</option><option value="true">On</option><option value="false">Off</option></select></label>)}
        {([["cpuThreads", "CPU Threads", [2, 4, 8, 12, 16, 24, 32]], ["ramGb", "RAM fingerprint", [2, 4, 8, 16, 32]]] as const).map(([key, label, options]) => <label key={key}>{label}<select aria-label={label} className={fieldClass} value={advanced[key] ?? ""} onChange={e => setAdvanced(key, e.target.value ? Number(e.target.value) : undefined)}><option value="">Giữ GoLogin sinh</option>{options.map(option => <option key={option}>{option}</option>)}</select></label>)}
      </fieldset>
      <p className="mt-3">IndexedDB không có công tắc trong GoLogin hiện tại nên giữ nguyên. DNS và launch arguments được để trống. OS của fingerprint không thay đổi hệ điều hành máy chạy; Voice cần kiểm tra quyền microphone riêng.</p>
    </details>
  </section>;
}
