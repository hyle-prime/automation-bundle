import { createServer } from "node:net";
import type { Locator, Page } from "playwright";
import { goToProfileList } from "../gologin/navigator.js";
import {
  readProfileRuntime,
  readVerifiedProfileIdentity,
  startProfile,
  stopProfile
} from "../gologin/profileRuntime.js";
import { placeholders } from "../gologin/selectors.js";
import { waitForSpecificDebugEndpoint } from "./profileBrowserCdp.js";
import type { RuntimeSettings } from "./types.js";
import type { Logger } from "../utils/logger.js";
import { waitForEnabled } from "../utils/wait.js";
import { abortableDelay } from "../utils/retry.js";

export interface ProfileBrowserLaunchConfiguration {
  startUrl: string;
  launchArgs: string;
}

export interface ProfileDebugSession {
  profileName: string;
  port: number;
  endpoint: string;
  original: ProfileBrowserLaunchConfiguration;
  applied: ProfileBrowserLaunchConfiguration;
  startedByOperation: true;
}

async function uniqueVisible(locator: Locator, description: string): Promise<Locator> {
  const count = await locator.count();
  if (count !== 1) {
    throw new Error(`${description} must resolve to exactly one element; observed ${count}.`);
  }
  if (!(await locator.isVisible().catch(() => false))) {
    throw new Error(`${description} is not visible.`);
  }
  return locator;
}

async function openLaunchConfiguration(page: Page, profileName: string): Promise<{
  startUrl: Locator;
  launchArgs: Locator;
}> {
  await goToProfileList(page);
  const identity = await readVerifiedProfileIdentity(page, profileName, undefined, 30_000);
  if (identity.status !== "stopped") {
    throw new Error(`Profile ${profileName} must be stopped before opening registration settings.`);
  }
  const route = `#/update/${identity.profileId}`;
  const target = new URL(page.url());
  if (target.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(target.hostname)) {
    throw new Error("GoLogin profile settings navigation must remain on the local desktop origin.");
  }
  target.hash = route;
  await page.goto(target.toString(), {
    waitUntil: "domcontentloaded",
    timeout: 15_000
  });
  await page.waitForFunction(
    ({ expectedHash, expectedName }) => {
      if (window.location.hash !== expectedHash) return false;
      return [...document.querySelectorAll("input")].some((input) => {
        const rect = input.getBoundingClientRect();
        const style = getComputedStyle(input);
        return input.value === expectedName
          && rect.width > 0
          && rect.height > 0
          && style.visibility !== "hidden"
          && style.display !== "none";
      });
    },
    { expectedHash: route, expectedName: profileName },
    { timeout: 15_000 }
  );
  const save = page.getByRole("button", { name: "Save", exact: true }).filter({ visible: true });
  await save.waitFor({ state: "visible", timeout: 10_000 });
  await uniqueVisible(save, "Profile settings Save button");

  let advanced = page.getByRole("tab", { name: "Advanced", exact: true }).filter({ visible: true });
  const roleTabVisible = await advanced.waitFor({ state: "visible", timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  if (!roleTabVisible) {
    advanced = page.getByText("Advanced", { exact: true }).filter({ visible: true });
    await advanced.waitFor({ state: "visible", timeout: 5_000 });
  }
  advanced = await uniqueVisible(advanced, "Advanced settings tab");
  await advanced.click();

  const startUrl = page.getByPlaceholder(placeholders.startUrl).filter({ visible: true });
  const launchArgs = page.getByPlaceholder(placeholders.launchArgs).filter({ visible: true });
  await startUrl.waitFor({ state: "visible", timeout: 10_000 });
  await launchArgs.waitFor({ state: "visible", timeout: 10_000 });
  return {
    startUrl: await uniqueVisible(startUrl, "Start URL field"),
    launchArgs: await uniqueVisible(launchArgs, "Launch arguments field")
  };
}

async function readOpenConfiguration(page: Page, profileName: string): Promise<ProfileBrowserLaunchConfiguration> {
  const controls = await openLaunchConfiguration(page, profileName);
  return {
    startUrl: await controls.startUrl.inputValue(),
    launchArgs: await controls.launchArgs.inputValue()
  };
}

export async function readProfileBrowserLaunchConfiguration(
  page: Page,
  profileName: string
): Promise<ProfileBrowserLaunchConfiguration> {
  try {
    return await readOpenConfiguration(page, profileName);
  } finally {
    await goToProfileList(page).catch(() => undefined);
  }
}

async function saveUniqueProfileSettings(page: Page, timeoutMs: number): Promise<void> {
  const save = await uniqueVisible(
    page.getByRole("button", { name: "Save", exact: true }),
    "Profile settings Save button"
  );
  await waitForEnabled(save, timeoutMs);
  await save.click();
  await page.waitForURL(/#\/profileList/, { timeout: Math.max(30_000, timeoutMs) });
}

export async function writeProfileBrowserLaunchConfiguration(
  page: Page,
  profileName: string,
  configuration: ProfileBrowserLaunchConfiguration,
  timeoutMs: number
): Promise<ProfileBrowserLaunchConfiguration> {
  const controls = await openLaunchConfiguration(page, profileName);
  await controls.startUrl.fill(configuration.startUrl);
  await controls.launchArgs.fill(configuration.launchArgs);
  const beforeSave = {
    startUrl: await controls.startUrl.inputValue(),
    launchArgs: await controls.launchArgs.inputValue()
  };
  if (
    beforeSave.startUrl !== configuration.startUrl
    || beforeSave.launchArgs !== configuration.launchArgs
  ) {
    await goToProfileList(page).catch(() => undefined);
    throw new Error(`Profile launch configuration for ${profileName} did not accept exact values.`);
  }
  await saveUniqueProfileSettings(page, timeoutMs);
  const persisted = await readOpenConfiguration(page, profileName);
  await goToProfileList(page);
  if (
    persisted.startUrl !== configuration.startUrl
    || persisted.launchArgs !== configuration.launchArgs
  ) {
    throw new Error(`Profile launch configuration for ${profileName} failed read-back verification.`);
  }
  return persisted;
}

export function registrationLaunchArgs(original: string, port: number): string {
  const preserved = original
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^--remote-debugging-(?:address|port)(?:=|$)/i.test(line));
  return [
    ...preserved,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`
  ].join("\n");
}

export async function chooseLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a loopback debug port."));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) reject(error);
        else resolvePort(port);
      });
    });
  });
}

async function waitForStoppedRuntime(
  page: Page,
  profileName: string,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + Math.max(10_000, timeoutMs);
  while (true) {
    const remainingBeforeRead = deadline - Date.now();
    if (remainingBeforeRead <= 0) return false;
    const runtime = await readProfileRuntime(
      page,
      profileName,
      Math.min(1_000, remainingBeforeRead)
    ).catch(() => null);
    if (runtime?.status === "stopped") return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await abortableDelay(Math.min(250, remaining));
  }
}

async function restoreAfterPreparationFailure({
  page,
  profileName,
  original,
  settings,
  logger
}: {
  page: Page;
  profileName: string;
  original: ProfileBrowserLaunchConfiguration;
  settings: RuntimeSettings;
  logger: Logger;
}): Promise<void> {
  const runtime = await readProfileRuntime(page, profileName).catch(() => null);
  if (runtime?.status === "running") {
    await stopProfile(page, profileName, settings.timeoutMs);
  }
  if (!(await waitForStoppedRuntime(page, profileName, settings.timeoutMs))) {
    throw new Error(`Could not confirm ${profileName} stopped before preparation rollback.`);
  }
  await writeProfileBrowserLaunchConfiguration(
    page,
    profileName,
    original,
    settings.timeoutMs
  );
  await logger.write({
    action: "registration:profile-debug-rollback",
    profile: profileName,
    status: "success",
    message: "Registration debug launch configuration was rolled back after preparation failure"
  });
}

export async function prepareProfileDebugSession({
  page,
  profileName,
  settings,
  logger,
  signal
}: {
  page: Page;
  profileName: string;
  settings: RuntimeSettings;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<ProfileDebugSession> {
  signal?.throwIfAborted();
  const runtime = await readProfileRuntime(page, profileName);
  if (!runtime) throw new Error(`GoLogin profile ${profileName} was not found.`);
  if (runtime.status !== "stopped") {
    throw new Error(`GoLogin profile ${profileName} must be stopped before registration.`);
  }
  const original = await readProfileBrowserLaunchConfiguration(page, profileName);
  const port = await chooseLoopbackPort();
  const applied = {
    startUrl: "https://chatgpt.com/",
    launchArgs: registrationLaunchArgs(original.launchArgs, port)
  };
  let configurationMutated = false;
  try {
    // Treat the mutation as potentially committed before entering the write
    // helper. A Save may succeed even if its subsequent read-back fails, so
    // every error from this point must attempt restoration.
    configurationMutated = true;
    await writeProfileBrowserLaunchConfiguration(
      page,
      profileName,
      applied,
      settings.timeoutMs
    );
    await logger.write({
      action: "registration:profile-debug-configured",
      profile: profileName,
      status: "success",
      message: "Configured one loopback CDP port and ChatGPT Start URL for the registration run",
      details: { debugHost: "127.0.0.1", debugPort: port }
    });
    signal?.throwIfAborted();
    const startResult = await startProfile(page, profileName, settings.timeoutMs);
    const reconciled = await readProfileRuntime(page, profileName).catch(() => null);
    if (startResult !== "running" && reconciled?.status !== "running") {
      throw new Error(`GoLogin did not confirm that ${profileName} started.`);
    }
    const endpoint = await waitForSpecificDebugEndpoint({
      host: "127.0.0.1",
      port,
      timeoutMs: Math.max(30_000, settings.timeoutMs)
    });
    signal?.throwIfAborted();
    await logger.write({
      action: "registration:profile-debug-ready",
      profile: profileName,
      status: "success",
      message: "GoLogin profile browser CDP endpoint is reachable on loopback",
      details: {
        debugHost: "127.0.0.1",
        debugPort: port,
        targetCount: endpoint.targets.length
      }
    });
    return {
      profileName,
      port,
      endpoint: endpoint.endpoint,
      original,
      applied,
      startedByOperation: true
    };
  } catch (error) {
    if (!configurationMutated) throw error;
    let rollbackError: unknown;
    try {
      await restoreAfterPreparationFailure({
        page,
        profileName,
        original,
        settings,
        logger
      });
    } catch (failure) {
      rollbackError = failure;
    }
    if (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Registration profile preparation and rollback both failed for ${profileName}.`
      );
    }
    throw error;
  }
}

export async function cleanupProfileDebugSession({
  page,
  session,
  settings,
  logger
}: {
  page: Page;
  session: ProfileDebugSession;
  settings: RuntimeSettings;
  logger: Logger;
}): Promise<void> {
  const before = await readProfileRuntime(page, session.profileName).catch(() => null);
  if (before?.status === "running") {
    await stopProfile(page, session.profileName, settings.timeoutMs);
  }
  if (!(await waitForStoppedRuntime(page, session.profileName, settings.timeoutMs))) {
    throw new Error(`Could not confirm ${session.profileName} stopped during registration cleanup.`);
  }
  await writeProfileBrowserLaunchConfiguration(
    page,
    session.profileName,
    session.original,
    settings.timeoutMs
  );
  await logger.write({
    action: "registration:profile-cleanup",
    profile: session.profileName,
    status: "success",
    message: "Stopped the registration profile and restored its original launch configuration"
  });
}
