// Placeholder adapter for platforms that are not implemented yet (e.g. Windows UI Automation).
// It reports capabilities honestly instead of pretending to work.
import type { ComputerAdapter, DesktopPermissions } from './computerAdapter';
import { UnsupportedPlatformError } from './computerAdapter';

const no = async (): Promise<never> => {
  throw new UnsupportedPlatformError(`Desktop control is not implemented on ${process.platform} yet. Browser and file features still work.`);
};

export class UnsupportedAdapter implements ComputerAdapter {
  readonly platform = process.platform;
  async permissions(): Promise<DesktopPermissions> {
    return { accessibility: null, screenRecording: null, helperAvailable: false, notes: [`Desktop control is not implemented on ${process.platform}. See docs/architecture/computer-adapter.md for the Windows UI Automation plan.`] };
  }
  requestPermissions = this.permissions;
  screenshot = no; screenSize = no; frontmostApp = no; runningApps = no; windows = no; accessibilityTree = no;
  pressElement = no; setElementValue = no; click = no; scroll = no; typeText = no; keyCombo = no; launchApp = no;
  activate = no; openFile = no; videoFrames = no;
}
