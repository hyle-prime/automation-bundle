import type { Page } from "playwright";
import type { Defaults } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { goToDefaultSettings } from "./navigator.js";
import { chooseTextOption, fillIfVisible } from "./formControls.js";
import { verifyValue } from "./verifier.js";
import { operationOutcome } from "../core/operationOutcome.js";
import type { ItemOutcome, OperationOutcome } from "../core/types.js";

async function setInput(
  page: Page,
  logger: Logger,
  name: string,
  placeholder: string | RegExp,
  value: string
): Promise<ItemOutcome> {
  const locator = page.getByPlaceholder(placeholder).first();
  if (!(await fillIfVisible(locator, value))) {
    await logger.write({ action: `default:${name}`, status: "warning", message: "Field not present in this UI version" });
    return {
      id: name,
      phase: "default-settings",
      status: "failed",
      error: { code: "FIELD_NOT_SUPPORTED", message: "Field is not present in this UI version.", retryable: false }
    };
  }
  const status = await verifyValue(locator, value);
  await logger.write({ action: `default:${name}`, status, message: status === "success" ? "Value verified" : "Could not verify auto-save" });
  return {
    id: name,
    phase: "default-settings",
    status: status === "success" ? "success" : status === "failed" ? "failed" : "unknown"
  };
}

export async function applyDefaultSettings(page: Page, defaults: Defaults, logger: Logger): Promise<OperationOutcome> {
  await goToDefaultSettings(page);
  const items: ItemOutcome[] = [];

  if (defaults.language) items.push(await setInput(page, logger, "language", "Auto", defaults.language));
  if (defaults.dns) items.push(await setInput(page, logger, "dns", "Custom DNS", defaults.dns));
  if (defaults.startUrl) items.push(await setInput(page, logger, "startUrl", "Add start URL", defaults.startUrl));
  if (defaults.launchArgs) {
    items.push(await setInput(page, logger, "launchArgs", /Launch arguments/, defaults.launchArgs.join("\n")));
  }
  if (defaults.bookmarks) {
    items.push(await setInput(page, logger, "bookmarks", /folder::name::url/, defaults.bookmarks.join("\n")));
  }
  if (defaults.os) {
    const label = defaults.os === "Windows" ? "Windows 10" : defaults.os;
    const option = page.getByText(label, { exact: true }).last();
    if (await option.isVisible().catch(() => false)) {
      await option.click();
      await logger.write({ action: "default:os", status: "success", message: `Selected ${label}` });
      items.push({ id: "os", phase: "default-settings", status: "unknown" });
    } else {
      await logger.write({ action: "default:os", status: "warning", message: `${label} was not found` });
      items.push({
        id: "os",
        phase: "default-settings",
        status: "failed",
        error: { code: "OPTION_NOT_FOUND", message: `${label} was not found.`, retryable: false }
      });
    }
  }

  const minResolution = defaults.minResolution ?? defaults.resolution;
  const maxResolution = defaults.maxResolution ?? defaults.resolution;
  if (minResolution) {
    const changed = await chooseTextOption(page, "Minimal screen resolution", minResolution);
    await logger.write({ action: "default:minResolution", status: changed ? "success" : "warning", message: changed ? minResolution : "Selector not confirmed" });
    items.push({ id: "minResolution", phase: "default-settings", status: changed ? "success" : "failed" });
  }
  if (maxResolution) {
    const changed = await chooseTextOption(page, "Maximum screen resolution", maxResolution);
    await logger.write({ action: "default:maxResolution", status: changed ? "success" : "warning", message: changed ? maxResolution : "Selector not confirmed" });
    items.push({ id: "maxResolution", phase: "default-settings", status: changed ? "success" : "failed" });
  }

  for (const [field, value] of Object.entries({
    timezone: defaults.timezone,
    webrtc: defaults.webrtc,
    userAgentMode: defaults.userAgentMode,
    extensions: defaults.extensions?.join(", ")
  })) {
    if (value) {
      await logger.write({
        action: `default:${field}`,
        status: "warning",
        message: "GoLogin 4.3.3 default settings page does not expose this field; use create/edit profile fallback"
      });
      items.push({
        id: field,
        phase: "default-settings",
        status: "failed",
        error: {
          code: "FIELD_NOT_SUPPORTED",
          message: "This field is not exposed by the current default settings UI.",
          retryable: false
        }
      });
    }
  }
  return operationOutcome(items);
}
