import { apiClient } from "./apiClient.js";

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return apiClient.rawFetch(input, init);
}
