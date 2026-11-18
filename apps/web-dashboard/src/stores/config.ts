import { defineStore } from "pinia";
import {
  useSystemConfig,
  type PublicUiConfig,
  type SystemConfig,
} from "../modules/config/useSystemConfig.js";

export type { SystemConfig, PublicUiConfig };

export const useConfigStore = defineStore("config", () => {
  const sys = useSystemConfig();

  const fetchConfig = async () => {
    await sys.loadFullConfig();
  };

  const fetchPublicUiConfig = async () => {
    await sys.loadPublicUiConfig();
  };

  const saveConfig = async (partialUpdates?: Partial<SystemConfig>): Promise<boolean> => {
    if (partialUpdates) {
      Object.assign(sys.draft.value, partialUpdates);
    }
    return sys.save();
  };

  return {
    config: sys.draft,
    savedConfig: sys.saved,
    uiPublic: sys.uiPublic,
    isLoading: sys.isLoading,
    isSaving: sys.isSaving,
    error: sys.lastError,
    dirtyCount: sys.dirtyCount,
    fetchConfig,
    fetchPublicUiConfig,
    saveConfig,
  };
});
