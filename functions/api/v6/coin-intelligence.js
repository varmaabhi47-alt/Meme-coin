export async function onRequest(context) {
  const incoming = new URL(context.request.url);
  const upstream = new URL("https://memeradar-v6-public.varmaabhi47.workers.dev/coin-intelligence");
  upstream.search = incoming.search;
  return new Response(null, { status: 302, headers: { Location: upstream.toString(), "Cache-Control": "no-store" } });
}
