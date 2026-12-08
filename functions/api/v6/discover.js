export async function onRequest(context) {
  const upstream = "https://memeradar-v6-public.varmaabhi47.workers.dev/discover";
  return new Response(null, { status: 302, headers: { Location: upstream, "Cache-Control": "no-store" } });
}
