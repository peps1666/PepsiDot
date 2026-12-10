export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function api<T = any>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method, signal,
    headers: { 'x-pepsidot': '1', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const raw = await response.text();
  let result;
  try { result = JSON.parse(raw); }
  catch {
    throw new ApiError(response.ok ? '网关返回了无效的数据' : `请求失败（HTTP ${response.status}）`, response.status);
  }
  if (!response.ok && !result?.conflict) {
    throw new ApiError(typeof result?.error === 'string' ? result.error : `请求失败（HTTP ${response.status}）`, response.status);
  }
  return result;
}

export type Api = typeof api;
