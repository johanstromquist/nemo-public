const episodes = [
  "install",
  "setup",
  "team-control",
  "team-ui",
  "mcp",
  "artefacts",
  "workspace",
  "models",
  "chat",
  "history-access",
  "usage",
  "compaction",
  "archive",
  "system-notices",
];

for (const id of episodes) {
  const episode = document.getElementById(id);
  if (!episode) continue;

  const video = document.createElement("video");
  video.controls = true;
  video.preload = "none";
  video.playsInline = true;
  video.src = `site/videos/${id}.mp4?mix=2`;
  video.poster = `site/videos/${id}.jpg`;
  video.setAttribute("aria-label", episode.querySelector("h3").textContent);
  const captions = document.createElement("track");
  captions.kind = "captions";
  captions.label = "English";
  captions.srclang = "en";
  captions.src = `site/videos/${id}.en.vtt`;
  video.append(captions);
  episode.prepend(video);
}
