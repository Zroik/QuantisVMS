import { defineStore } from "pinia";
import { ref, computed } from "vue";
import type { HttpTransportPort } from "../services/apiClient.js";

export interface User {
  id: number;
  username: string;
  role: string;
}

const sessionCleanupListeners = new Set<() => void>();

export function onAuthCleared(listener: () => void): () => void {
  sessionCleanupListeners.add(listener);
  return () => sessionCleanupListeners.delete(listener);
}

export const useAuthStore = defineStore("auth", () => {
  const token = ref<string | null>(null);
  const user = ref<User | null>(null);
  const isLoading = ref<boolean>(false);
  const error = ref<string | null>(null);
  let authEpoch = 0;

  const isAuthenticated = computed(() => Boolean(token.value));
  const isAdmin = computed(() => user.value?.role === "admin");

  const setTokens = (newAccess: string) => {
    token.value = newAccess;
  };

  const clearAuth = () => {
    authEpoch++;
    refreshPromise = null;
    token.value = null;
    user.value = null;
    error.value = null;
    for (const fn of sessionCleanupListeners) {
      try {
        fn();
      } catch {}
    }
  };

  const login = async (username: string, password: string): Promise<boolean> => {
    const opEpoch = ++authEpoch;
    isLoading.value = true;
    error.value = null;
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify({ username, password }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (opEpoch === authEpoch) {
          error.value = data.error || data.message || "Authentication failed";
        }
        return false;
      }

      const data = await res.json();
      if (opEpoch !== authEpoch) return false;
      setTokens(data.accessToken);
      user.value = data.user;
      return true;
    } catch (err: any) {
      if (opEpoch === authEpoch) {
        error.value = err.message || "Network error during login";
      }
      return false;
    } finally {
      if (opEpoch === authEpoch) {
        isLoading.value = false;
      }
    }
  };

  let refreshPromise: Promise<boolean> | null = null;

  const refreshAccessToken = async (transport: HttpTransportPort = fetch): Promise<boolean> => {
    if (refreshPromise) return refreshPromise;
    const opEpoch = authEpoch;
    const pending = (async () => {
      try {
        const res = await transport("/api/auth/refresh", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
        });

        if (!res.ok) {
          if (opEpoch === authEpoch) {
            clearAuth();
          }
          return false;
        }

        const data = await res.json();
        if (opEpoch !== authEpoch) {
          return false;
        }
        if (typeof data?.accessToken !== "string" || data.accessToken.length === 0) {
          clearAuth();
          return false;
        }
        setTokens(data.accessToken);
        return true;
      } catch {
        return false;
      }
    })();
    refreshPromise = pending;
    try {
      return await pending;
    } finally {
      if (refreshPromise === pending) {
        refreshPromise = null;
      }
    }
  };

  const fetchCurrentUser = async (): Promise<boolean> => {
    if (!token.value) return false;
    const opEpoch = authEpoch;
    try {
      let res = await fetch("/api/auth/me", {
        headers: {
          Authorization: `Bearer ${token.value}`,
          "X-Requested-With": "XMLHttpRequest",
        },
      });

      if (res.status === 401) {
        if (opEpoch !== authEpoch) return false;
        const refreshed = await refreshAccessToken();
        if (!refreshed || opEpoch !== authEpoch || !token.value) return false;
        res = await fetch("/api/auth/me", {
          headers: {
            Authorization: `Bearer ${token.value}`,
            "X-Requested-With": "XMLHttpRequest",
          },
        });
      }

      if (!res.ok) return false;
      const data = await res.json();
      if (opEpoch !== authEpoch || !token.value || !data?.user) return false;
      user.value = data.user;
      return true;
    } catch {
      return false;
    }
  };

  const logout = async () => {
    clearAuth();
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
    }).catch(() => {});
  };

  return {
    token,
    user,
    isLoading,
    error,
    isAuthenticated,
    isAdmin,
    setTokens,
    login,
    logout,
    clearAuth,
    fetchCurrentUser,
    refreshAccessToken,
  };
});
