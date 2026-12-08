import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { useMemo, useState } from "react";
import { getCountryName, orderCountries } from "../../../core/countries.js";

export function CountryPicker({
  id,
  country,
  recentlyUsedCountries,
  onChange
}: {
  id: string;
  country: string;
  recentlyUsedCountries: string[];
  onChange: (country: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const options = useMemo(() => orderCountries(recentlyUsedCountries), [recentlyUsedCountries]);
  const filtered = options
    .filter((item) => `${item.code} ${item.name}`.toLowerCase().includes(query.trim().toLowerCase()))
    .slice(0, 24);

  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <input
        id={id}
        className="control h-11 w-full px-3 pr-10 text-sm"
        value={query}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
        }}
        placeholder={`${country} - ${getCountryName(country) ?? "Select country"}`}
        autoComplete="off"
      />
      <button
        type="button"
        aria-label="Open country list"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="focus-ring absolute right-2 top-1.5 grid size-8 place-items-center rounded-lg text-[#a99976] hover:bg-white/[0.06] hover:text-[#efe2c2]"
      >
        <CaretDown size={15} className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="absolute inset-x-0 top-[calc(100%+6px)] z-30 max-h-56 overflow-auto rounded-lg border border-white/[0.12] bg-[#090604] p-1 shadow-2xl shadow-black/60">
          {filtered.map((item) => (
            <button
              key={item.code}
              type="button"
              onClick={() => {
                onChange(item.code);
                setQuery("");
                setOpen(false);
              }}
              className={`focus-ring flex h-9 w-full items-center justify-between rounded-lg px-3 text-left text-xs transition ${
                country === item.code ? "bg-mint-400/[0.15] text-mint-200" : "text-[#d1c2a2] hover:bg-white/[0.06]"
              }`}
            >
              <span className="font-semibold">{item.code}</span>
              <span className="truncate pl-3 text-[#a99976]">{item.name}</span>
            </button>
          ))}
          {!filtered.length && (
            <div className="px-3 py-5 text-center text-xs text-[#8b7d63]">No matching country</div>
          )}
        </div>
      )}
    </div>
  );
}
