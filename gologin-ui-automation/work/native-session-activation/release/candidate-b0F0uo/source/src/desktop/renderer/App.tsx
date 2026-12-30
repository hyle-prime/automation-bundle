import { AnimatePresence, motion } from "motion/react";
import { useEffect } from "react";
import { AppShell } from "./components/AppShell.js";
import { useAppStore } from "./store/appStore.js";
import { Dashboard } from "./pages/Dashboard.js";
import { ConfigImport } from "./pages/ConfigImport.js";
import { DryRun } from "./pages/DryRun.js";
import { CreateProfiles } from "./pages/CreateProfiles.js";
import { AutoCreate } from "./pages/AutoCreate.js";
import { RegisterChatGpt } from "./pages/RegisterChatGpt.js";
import { VerifyStudent } from "./pages/VerifyStudent.js";
import { ProxyExtractor } from "./pages/ProxyExtractor.js";
import { CliproxyLatency } from "./pages/CliproxyLatency.js";
import { EditAdvanced } from "./pages/EditAdvanced.js";
import { BulkActions } from "./pages/BulkActions.js";
import { ExtensionCleanup } from "./pages/ExtensionCleanup.js";
import { WindowArranger } from "./pages/WindowArranger.js";
import { Results } from "./pages/Results.js";
import { Settings } from "./pages/Settings.js";

const pages = {
  dashboard: Dashboard,
  config: ConfigImport,
  "dry-run": DryRun,
  create: CreateProfiles,
  "auto-create": AutoCreate,
  register: RegisterChatGpt,
  "verify-student": VerifyStudent,
  "proxy-extractor": ProxyExtractor,
  "cliproxy-latency": CliproxyLatency,
  advanced: EditAdvanced,
  bulk: BulkActions,
  extensions: ExtensionCleanup,
  windows: WindowArranger,
  results: Results,
  settings: Settings
};

export default function App() {
  const page = useAppStore((state) => state.page);
  const initialize = useAppStore((state) => state.initialize);
  const bindJobEvents = useAppStore((state) => state.bindJobEvents);
  const Page = pages[page];

  useEffect(() => {
    void initialize();
    return bindJobEvents();
  }, [bindJobEvents, initialize]);

  return (
    <AppShell>
      <AnimatePresence mode="wait">
        <motion.div
          key={page}
          initial={{ opacity: 0, y: 7 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full"
        >
          <Page />
        </motion.div>
      </AnimatePresence>
    </AppShell>
  );
}
