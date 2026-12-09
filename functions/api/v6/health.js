export async function onRequest() {
  return new Response(null, {
    status: 302,
    headers: {
      Location: "https://memeradar-v6-public.varmaabhi47.workers.dev/health",
      "Cache-Control": "no-store"
    }
  });
}
