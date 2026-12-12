/** HTTP publish to an ODIN feed gate and an ARGUS observation adapter. */

export interface PublishTarget {
  feedUrl?: string;
  feedToken?: string;
  argusUrl?: string;
  mapUrl?: string;
}

export interface PostResult {
  url: string;
  status: number;
  body: unknown;
}

async function postJson(url: string, token: string | undefined, body: unknown): Promise<PostResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { url, status: res.status, body: parsed };
}

export async function publishBundle(
  target: PublishTarget,
  bundle: { reports: unknown[]; argusObservations: unknown[]; mapLayer: unknown },
): Promise<{ delivery: 'stored' | 'posted' | 'failed'; results: PostResult[] }> {
  const jobs: Array<Promise<PostResult>> = [];
  if (target.feedUrl) jobs.push(postJson(target.feedUrl, target.feedToken, { reports: bundle.reports }));
  if (target.argusUrl) jobs.push(postJson(target.argusUrl, target.feedToken, { observations: bundle.argusObservations }));
  if (target.mapUrl) jobs.push(postJson(target.mapUrl, target.feedToken, bundle.mapLayer));
  if (!jobs.length) return { delivery: 'stored', results: [] };
  const results: PostResult[] = [];
  let failed = false;
  for (const job of jobs) {
    try {
      const result = await job;
      results.push(result);
      if (result.status < 200 || result.status >= 300) failed = true;
    } catch (err) {
      failed = true;
      results.push({ url: 'unreachable', status: 0, body: (err as Error).message });
    }
  }
  return { delivery: failed ? 'failed' : 'posted', results };
}
