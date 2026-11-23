import { useAuthStore } from "../stores/auth.js";

export type HttpTransportPort = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type ApiErrorCategory =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "network"
  | "aborted"
  | "server"
  | "client";

function categorizeStatus(status: number): ApiErrorCategory {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status >= 500) return "server";
  if (status >= 400) return "client";
  return "network";
}

export class ApiError extends Error {
  public readonly category: ApiErrorCategory;

  constructor(
    message: string,
    public readonly status: number,
    public readonly details?: unknown,
    category?: ApiErrorCategory
  ) {
    super(message);
    this.category = category || categorizeStatus(status);
    this.name = this.category === "aborted" ? "AbortError" : "ApiError";
  }

  get isAuth(): boolean {
    return this.category === "unauthorized";
  }

  get isForbidden(): boolean {
    return this.category === "forbidden";
  }

  get isNetwork(): boolean {
    return this.category === "network";
  }

  get isAborted(): boolean {
    return this.category === "aborted";
  }

  get isNotFound(): boolean {
    return this.category === "not_found";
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

    if (init?.signal?.aborted) {
      throw new ApiError("The operation was aborted", 0, undefined, "aborted");
    }

    if (!headers.has("X-Requested-With")) {
      headers.set("X-Requested-With", "XMLHttpRequest");
    }
    if (authStore.token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${authStore.token}`);
    }

    let res: Response;
    try {
      res = await this.transport(input, {
        ...init,
        headers,
        credentials: init?.credentials ?? "include",
      });
    } catch (err: any) {
      if (err?.name === "AbortError" || init?.signal?.aborted) {
        throw new ApiError("The operation was aborted", 0, undefined, "aborted");
      }
      if (err instanceof ApiError) throw err;
      throw new ApiError(err?.message || "Network request failed", 0, undefined, "network");
    }

    if (res.status === 401 && authStore.token) {
      if (init?.signal?.aborted) {
        throw new ApiError("The operation was aborted", 0, undefined, "aborted");
      }

      const refreshed = await authStore.refreshAccessToken(this.transport);
      if (init?.signal?.aborted) {
        throw new ApiError("The operation was aborted", 0, undefined, "aborted");
      }

      if (refreshed && authStore.token) {
        headers.set("Authorization", `Bearer ${authStore.token}`);
        try {
          res = await this.transport(input, {
            ...init,
            headers,
            credentials: init?.credentials ?? "include",
          });
        } catch (err: any) {
          if (err?.name === "AbortError" || init?.signal?.aborted) {
            throw new ApiError("The operation was aborted", 0, undefined, "aborted");
          }
          if (err instanceof ApiError) throw err;
          throw new ApiError(err?.message || "Network request failed", 0, undefined, "network");
        }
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
