// The server can serve the image without seeing the fragment. Only a full link can start
// playback. The production player knows just the public Vault, never send another host's
// credentials there.
const main = document.querySelector("main");
const link = /^#id=([\da-f-]{36})&token=([\w.-]{1,4096})$/i.exec(location.hash);
if (link && link[1] === main.dataset.video && !location.search) {
  if (location.origin === "https://pulse.os.mieweb.org") {
    location.replace("https://mieweb.github.io/pulse/watch" + location.hash);
  } else {
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.poster = main.querySelector("img").src;
    video.src = "/pulsevault/artifacts/" + link[1] + "?token=" + link[2];
    main.replaceChildren(video);
  }
}
