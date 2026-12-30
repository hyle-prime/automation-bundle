import { DEFAULT_PROXY_BATCH_SIZE } from "./autoCreateLimits.js";
import { randomInt as cryptoRandomInt } from "node:crypto";
import { isIPv4 } from "node:net";
import { probeCliproxyEndpoint, type CliproxyProbe, type ProxyProbeAuth,
  type RankCliproxyResult } from "./manualCliproxyLatency.js";

// Provider identifiers, not translated display names.
export const THAI_PROVINCES = Object.freeze([
  "AmnatCharoen", "AngThong", "BuengKan", "BuriRam", "Chachoengsao", "ChaiNat", "Chaiyaphum",
  "Chanthaburi", "ChiangMai", "ChiangRai", "ChonBuri", "Chumphon", "Kalasin", "KamphaengPhet",
  "Kanchanaburi", "KhonKaen", "Krabi", "KrungThepMahaNakhon", "Lampang", "Lamphun", "Loei",
  "LopBuri", "MaeHongSon", "MahaSarakham", "Mukdahan", "NakhonNayok", "NakhonPathom", "NakhonPhanom",
  "NakhonRatchasima", "NakhonSawan", "NakhonSiThammarat", "Nan", "Narathiwat", "NongBuaLamPhu",
  "NongKhai", "Nonthaburi", "PathumThani", "Pattani", "Phangnga", "Phatthalung", "Phayao", "Phetchabun",
  "Phetchaburi", "Phichit", "Phitsanulok", "PhraNakhonSiAyutthaya", "Phrae", "Phuket", "PrachinBuri",
  "PrachuapKhiriKhan", "Ranong", "Ratchaburi", "Rayong", "RoiEt", "SaKaeo", "SakonNakhon", "SamutPrakan",
  "SamutSakhon", "SamutSongkhram", "Saraburi", "Satun", "SiSaKet", "SingBuri", "Songkhla", "Sukhothai",
  "SuphanBuri", "SuratThani", "Surin", "Tak", "Trang", "Trat", "UbonRatchathani", "UdonThani", "UthaiThani",
  "Uttaradit", "Yala", "Yasothon"
] as const);

export interface SevenElevenProxySettings {
  host: string;
  port: number;
  /** Base account name, before -zone-custom. */
  username: string;
  password?: string;
}

export interface NoiProxyRankResult extends RankCliproxyResult {
  provider?: "711proxy" | "cliproxy";
  country?: "TH";
  province?: string;
  protocol?: "http" | "socks5";
  ranked: Array<{ proxy: string; ms: number; auth?: ProxyProbeAuth }>;
}

export interface SevenElevenProxyProgress {
  round: number;
  province: string;
  total: number;
  completed: number;
}

interface Dependencies {
  signal?: AbortSignal;
  probe?: CliproxyProbe;
  randomInt?: (exclusiveMax: number) => number;
  sessionId?: () => string;
  onProgress?: (snapshot: SevenElevenProxyProgress) => void;
}

const quantity = DEFAULT_PROXY_BATCH_SIZE;
const maxRounds = 3;
const parallelism = 6;

function validatedSettings(input: SevenElevenProxySettings): Required<SevenElevenProxySettings> {
  if (!input || typeof input !== "object") throw new Error("711Proxy settings are invalid.");
  const { host, port, username, password } = input;
  // Credentials are separate from the endpoint throughout ranking and progress.
  const validHost = typeof host === "string" && host.length <= 253 &&
    (isIPv4(host) || /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(host));
  if (!validHost || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof username !== "string" || !/^[A-Za-z0-9_]{1,128}$/.test(username)
    || typeof password !== "string" || password.length < 1 || password.length > 512 || /[\x00-\x1f\x7f]/.test(password)) {
    throw new Error("711Proxy host, port or account credentials are invalid.");
  }
  return { host: host.toLowerCase(), port, username, password };
}

/** Rank separately authenticated sticky sessions through the existing HTTPS benchmark. */
export async function rankSevenEleven(input: SevenElevenProxySettings, deps: Dependencies = {}): Promise<NoiProxyRankResult> {
  deps.signal?.throwIfAborted();
  const settings = validatedSettings(input);
  const endpoint = `${settings.host}:${settings.port}`;
  const available: string[] = [...THAI_PROVINCES];
  const usedSessions = new Set<string>();
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const nextSession = deps.sessionId ?? (() => Array.from({ length: 11 }, () => alphabet[cryptoRandomInt(alphabet.length)]).join(""));
  const choose = deps.randomInt ?? cryptoRandomInt;
  const probe = deps.probe ?? probeCliproxyEndpoint;
  let tested = 0;
  let failed = 0;
  let province = "";
  for (let round = 1; round <= maxRounds; round += 1) {
    deps.signal?.throwIfAborted();
    const index = choose(available.length);
    if (!Number.isInteger(index) || index < 0 || index >= available.length) throw new Error("711Proxy province selection failed.");
    province = available.splice(index, 1)[0];
    const candidates: Array<{ auth: ProxyProbeAuth; ms: number | null }> = [];
    for (let i = 0; i < quantity; i += 1) {
      let session = "";
      // Bound an unhealthy generator instead of hanging the acquisition gate.
      for (let retry = 0; retry < 64; retry += 1) {
        const value = nextSession();
        if (typeof value !== "string" || !/^[A-Za-z0-9]{1,11}$/.test(value)) throw new Error("711Proxy session generation failed.");
        if (!usedSessions.has(value)) { session = value; break; }
      }
      if (!session) throw new Error("711Proxy session generation failed.");
      usedSessions.add(session);
      candidates.push({ auth: {
        username: `${settings.username}-zone-custom-region-TH-st-${province}-session-${session}-sessTime-20`,
        password: settings.password
      }, ms: null });
    }
    let cursor = 0;
    let completed = 0;
    let fatal = false;
    const publish = () => {
      try { deps.onProgress?.({ round, province, total: quantity, completed }); }
      catch { /* Detached presentation must not break the acquisition. */ }
    };
    publish();
    async function worker() {
      while (!fatal && !deps.signal?.aborted && cursor < candidates.length) {
        const candidate = candidates[cursor++];
        try {
          const ms = await probe(endpoint, "http", deps.signal, { ...candidate.auth });
          if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) candidate.ms = ms;
        } catch {
          // Local probe failure is fatal, not evidence that a province has no exit IPs.
          fatal = true;
        }
        tested += 1;
        if (candidate.ms === null) failed += 1;
        completed += 1;
        publish();
      }
    }
    // Drain outstanding probes before releasing the caller's acquisition gate.
    await Promise.all(Array.from({ length: parallelism }, worker));
    deps.signal?.throwIfAborted();
    if (fatal) throw new Error("711Proxy measurement could not run. Check the local proxy measurement tool.");
    const ranked = candidates.flatMap(({ auth, ms }) => ms === null ? [] : [{ proxy: endpoint, ms, auth }])
      .sort((a, b) => a.ms - b.ms);
    if (ranked.length) return { requested: quantity, tested, failed, ranked, provider: "711proxy", country: "TH", province, protocol: "http" };
  }
  return { requested: quantity, tested, failed, ranked: [], provider: "711proxy", country: "TH", province, protocol: "http" };
}
