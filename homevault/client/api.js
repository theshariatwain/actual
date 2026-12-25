export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** The server could not be reached, as opposed to having said no. */
export class OfflineError extends Error {
  constructor() {
    super('Your Linux machine cannot be reached right now');
  }
}

export async function api(method, url, body, { timeout = 12_000 } = {}) {
  const raw = body instanceof Blob;
  let res;
  let data;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'X-Homevault': '1',
        ...(body && !raw ? { 'Content-Type': 'application/json' } : {}),
      },
      body: raw ? body : body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    // A proxy in front reports a dead server with its own error page.
    if ([502, 503, 504].includes(res.status)) throw new OfflineError();
    data = await res.json();
  } catch {
    throw new OfflineError();
  }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Request failed', data);
  return data;
}

export const fileUrl = path =>
  `/files/${path.split('/').map(encodeURIComponent).join('/')}`;
