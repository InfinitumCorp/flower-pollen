/** HTTP publish to an ODIN feed gate and an ARGUS observation adapter. */

export interface PublishTarget {
  feedUrl?: string;
  feedToken?: string;
  argusUrl?: string;
  /** ARGUS adapter credential. `feedToken` is ODIN's and is never sent to ARGUS. */
  argusToken?: string;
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
    // A redirect is a failed delivery. Following one can turn the POST into a GET whose 200 reads as
    // delivered, or send the document to a host that was never configured.
    redirect: 'manual',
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

/** One JSON POST. No URL means the caller stores the document and does not call out. */
export async function postDocument(
  url: string | undefined,
  token: string | undefined,
  body: unknown,
): Promise<{ delivery: 'stored' | 'posted' | 'failed'; status: number | null }> {
  if (!url) return { delivery: 'stored', status: null };
  try {
    const result = await postJson(url, token, body);
    const ok = result.status >= 200 && result.status < 300;
    return { delivery: ok ? 'posted' : 'failed', status: result.status };
  } catch {
    return { delivery: 'failed', status: 0 };
  }
}

export async function publishBundle(
  target: PublishTarget,
  bundle: { reports: unknown[]; argusObservations: unknown[]; mapLayer: unknown },
): Promise<{ delivery: 'stored' | 'posted' | 'failed'; results: PostResult[] }> {
  const jobs: Array<Promise<PostResult>> = [];
  // The POSTs run in parallel, so each gets its failure handler as it starts: a rejection left
  // unhandled while an earlier POST is still pending would exit the process.
  const start = (url: string, token: string | undefined, body: unknown) => jobs.push(postJson(url, token, body)
    .catch((err: Error) => ({ url: 'unreachable', status: 0, body: err.message })));
  if (target.feedUrl) start(target.feedUrl, target.feedToken, { reports: bundle.reports });
  if (target.argusUrl) start(target.argusUrl, target.argusToken, { observations: bundle.argusObservations });
  if (target.mapUrl) start(target.mapUrl, target.feedToken, bundle.mapLayer);
  if (!jobs.length) return { delivery: 'stored', results: [] };
  const results = await Promise.all(jobs);
  const failed = results.some((r) => r.status < 200 || r.status >= 300);
  return { delivery: failed ? 'failed' : 'posted', results };
}
