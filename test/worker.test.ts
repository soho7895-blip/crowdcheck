import { startWorker } from "./helpers";
import { runApiSuite } from "./api-suite";

// Cloudflare Workers + D1 (miniflare)
runApiSuite("Cloudflare", async () => {
  const mf = await startWorker();
  return {
    dispatchFetch: (url, init) => mf.dispatchFetch(url, init as never) as unknown as Promise<Response>,
    dispose: () => mf.dispose(),
  };
});
