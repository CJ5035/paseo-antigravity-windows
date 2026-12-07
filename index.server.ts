import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mcpLazyProxySettings, stallRecoverySettings, usageQuotaSettings } from "./shared/settings";
import {
  createMcpProxySettingsStore,
  createRecoverySettingsStore,
  createUsageSettingsStore,
} from "./server/settings-store";
import { provider } from "./server/provider";
import { Usage } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const recoverySettings = server.registerSettings(stallRecoverySettings);
  const settingsStore = createRecoverySettingsStore(recoverySettings);
  const usageSettings = server.registerSettings(usageQuotaSettings);
  const usageSettingsStore = createUsageSettingsStore(usageSettings);
  const usage = new Usage({ settingsStore: usageSettingsStore });
  const mcpProxyStore = createMcpProxySettingsStore(server.registerSettings(mcpLazyProxySettings));

  server.registerUsageSource(usage.registration());
  server.registerProvider(provider({ settingsStore, mcpProxyStore }));
  return () => {
    usage.dispose();
    settingsStore.dispose();
    usageSettingsStore.dispose();
    mcpProxyStore.dispose();
  };
}
