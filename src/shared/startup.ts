export type StartupStatus =
  | { available: false; enabled: false }
  | { available: true; enabled: boolean; disabledBySystem: boolean }

export interface StartupAPI {
  getStatus(): Promise<StartupStatus>
  setEnabled(enabled: boolean): Promise<StartupStatus>
}
