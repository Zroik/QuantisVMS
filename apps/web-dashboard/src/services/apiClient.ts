import { useAuthStore } from "../stores/auth.js";

export type HttpTransportPort = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiRequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
}

const defaultFetchTransport: HttpTransportPort = (input, init) => fetch(input, init);

export class ApiClient {
  private transport: HttpTransportPort;
  private onSessionExpiredHook: (() => void) | null = null;

  constructor(transport: HttpTransportPort = defaultFetchTransport) {
    this.transport = transport;
  }

  setTransport(transport: HttpTransportPort): void {
    this.transport = transport;
  }

  setOnSessionExpired(hook: (() => void) | null): void {
    this.onSessionExpiredHook = hook;
  }

  async rawFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const authStore = useAuthStore();
    const headers = new Headers(init?.headers || {});

    if (!headers.has("X-Requested-With")) {
      headers.set("X-Requested-With", "XMLHttpRequest");
    }
    if (authStore.token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${authStore.token}`);
    }

    let res = await this.transport(input, {
      ...init,
      headers,
      credentials: init?.credentials ?? "include",
    });

    if (res.status === 401 && authStore.token) {
      const refreshed = await authStore.refreshAccessToken(this.transport);
      if (refreshed && authStore.token) {
        headers.set("Authorization", `Bearer ${authStore.token}`);
        res = await this.transport(input, {
          ...init,
          headers,
          credentials: init?.credentials ?? "include",
        });
      } else {
        authStore.clearAuth();
        if (this.onSessionExpiredHook) {
          this.onSessionExpiredHook();
        } else if (typeof window !== "undefined" && window.location.pathname !== "/login") {
          window.location.replace("/login");
        }
      }
    }

    return res;
  }

  async request<T = any>(path: string, options: ApiRequestOptions = {}): Promise<T> {
    const { body, headers: rawHeaders, ...rest } = options;
    const headers = new Headers(rawHeaders || {});
    let serializedBody: BodyInit | undefined;

    if (body !== undefined) {
      if (
        typeof body === "string" ||
        body instanceof Blob ||
        body instanceof FormData ||
        body instanceof URLSearchParams ||
        body instanceof ArrayBuffer
      ) {
        serializedBody = body as BodyInit;
      } else {
        if (!headers.has("Content-Type")) {
          headers.set("Content-Type", "application/json");
        }
        serializedBody = JSON.stringify(body);
      }
    }

    const res = await this.rawFetch(path, {
      ...rest,
      headers,
      body: serializedBody,
    });

    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new ApiError(
        payload?.error || payload?.message || `HTTP ${res.status}`,
        res.status,
        payload?.details
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return (await res.json()) as T;
  }
}

export const apiClient = new ApiClient();
