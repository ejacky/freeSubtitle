import type { Settings } from '../lib/settings/schema';
import type { Secrets } from '../lib/settings/store';

export async function resetSettingsAndSession(args: {
  activeTabId?: number;
  stop: () => Promise<void>;
  reset: () => Promise<Settings>;
  apply: (settings: Settings, secrets: Secrets) => void;
  secrets: Secrets;
}): Promise<Settings> {
  if (args.activeTabId !== undefined) await args.stop();
  const settings = await args.reset();
  args.apply(settings, args.secrets);
  return settings;
}
