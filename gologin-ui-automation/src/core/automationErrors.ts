export class SelectorNotSupportedError extends Error {
  readonly code = "SELECTOR_NOT_SUPPORTED";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SelectorNotSupportedError";
  }
}

export class ProfileNotFoundError extends Error {
  readonly code = "PROFILE_NOT_FOUND";
  constructor(profile: string, options?: ErrorOptions) {
    super(`Profile was not found: ${profile}`, options);
    this.name = "ProfileNotFoundError";
  }
}

export class UiTimeoutError extends Error {
  readonly code = "UI_TIMEOUT";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UiTimeoutError";
  }
}

export class VerificationUnknownError extends Error {
  readonly code = "VERIFICATION_UNKNOWN";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VerificationUnknownError";
  }
}
