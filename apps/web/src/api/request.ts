export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string; problems?: string[] };
      detail = body.problems?.join('；') || body.message || body.error || detail;
    } catch {
      // Ignore parse failure
    }
    throw new ApiError(detail, res.status);
  }
  if (res.status === 204) return {} as T;
  return (await res.json()) as T;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
