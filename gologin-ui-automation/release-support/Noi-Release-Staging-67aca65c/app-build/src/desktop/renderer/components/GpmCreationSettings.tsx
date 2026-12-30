import type { GpmCreationSettings } from "../../../core/gpmCreationPolicy.js";

export function GpmCreationSettingsEditor({ value, onChange, disabled, apiVersion }: {
  value: GpmCreationSettings;
  onChange: (value: GpmCreationSettings) => void;
  disabled: boolean;
  apiVersion: "v1" | "v3";
}) {
  return <section className="panel p-5" aria-label="GPM creation settings">
    <h3 className="text-sm font-semibold text-[#fff1cf]">GPM · cấu hình profile mới</h3>
    <label className="mt-3 block text-xs text-[#a99976]">
      Hệ điều hành
      <select aria-label="GPM operating system" disabled={disabled} value={value.os}
        onChange={event => onChange({ os: event.target.value as GpmCreationSettings["os"] })}
        className="mt-2 w-full rounded border border-white/10 bg-[#181714] px-3 py-2 text-sm">
        <option value="windows">{apiVersion === "v3" ? "Windows · random Windows 10 / 11" : "Windows"}</option>
        <option value="macos">macOS · Apple Silicon</option>
      </select>
    </label>
    <p className="mt-2 text-[11px] leading-5 text-[#8b7d63]">
      {value.os === "macos"
        ? apiVersion === "v3" ? "GPM 4.3: MacOS M1 10.15.7." : "GPM Global: macOS ARM."
        : "Windows là lựa chọn mặc định."} Áp dụng cho các profile tạo trong lượt này.
    </p>
  </section>;
}
