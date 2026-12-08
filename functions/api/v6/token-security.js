export async function onRequest(context) {
  const incoming = new URL(context.request.url);
  const upstream = new URL("https://memeradar-v6-public.varmaabhi47.workers.dev/token-security");
  upstream.search = incoming.search;
  // Redirect to the public read-only Worker to avoid same-zone Pages subrequests.
  return new Response(null, {
    status: 302,
    headers: {
      "Location": upstream.toString(),
      "Cache-Control": "no-store"
    }
  });
}
