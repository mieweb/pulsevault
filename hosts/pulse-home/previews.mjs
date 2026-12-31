import { readFile } from "node:fs/promises";
import { readPublishedTitleCard } from "@mieweb/pulsevault/core";

// Only the configured origin, server-created UUIDs and validated dimensions enter the HTML.
// Neither a draft name nor any playback credentials belong in the public preview.
function page(url, video, { width, height }) {
  const image = url + "/image.jpg";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, noarchive">
  <title>Watch a Pulse</title>
  <meta property="og:title" content="Watch a Pulse">
  <meta property="og:type" content="video.other">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="${image}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="${width}">
  <meta property="og:image:height" content="${height}">
  <meta property="og:image:alt" content="Title card selected by the creator of this Pulse">
  <style>
    body { margin: 0; background: #181819; color: #f5f3ef; font: 1rem/1.5 system-ui, sans-serif; }
    main { display: grid; place-items: center; min-height: 100svh; text-align: center; }
    img, video { display: block; width: 100%; max-height: 84svh; object-fit: contain; }
    video { height: 100svh; max-height: 100svh; }
    p { margin: 1rem; }
  </style>
  <script src="/pulsevault/preview.js" defer></script>
</head>
<body>
  <main data-video="${video}">
    <img src="${image}" alt="Title card selected by the creator of this Pulse">
    <p>Open the full link from the sender to play this Pulse.</p>
  </main>
</body>
</html>`;
}

export function registerPreviews(app, { local, quota, baseUrl, now }) {
  const route = "/pulsevault/previews/:key";
  const options = { config: { rateLimit: { max: 60 } } };
  app.get("/pulsevault/preview.js", options, async (_request, reply) => {
    return reply.type("application/javascript").send(await readFile(new URL("./preview.js", import.meta.url)));
  });

  async function serve(request, reply, image) {
    const { key } = request.params;
    const grant = quota.preview(key, now());
    if (!grant) return reply.code(404).send();
    const video = await local.describeArtifact(grant.video);
    if (video?.generation !== grant.generation || video.context?.anonymous !== true) return reply.code(404).send();
    const card = await readPublishedTitleCard(local, video);
    if (!card || grant.expires <= now()) return reply.code(404).send();
    if (image) return reply.type("image/jpeg").send(card.jpeg);
    reply.header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    return reply.type("text/html").send(page(baseUrl + "/previews/" + key, grant.video, card));
  }

  app.get(route, options, (request, reply) => serve(request, reply, false));
  app.get(route + "/image.jpg", options, (request, reply) => serve(request, reply, true));
}
