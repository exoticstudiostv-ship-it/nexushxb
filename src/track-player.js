export function setupTrackPlayer(player) {
  const audio = player.querySelector("audio");
  const label = player.querySelector(".track-label");
  const title = player.querySelector("#trackTitle");
  const artist = player.querySelector("#trackArtist");
  const status = player.querySelector("#trackStatus");
  const selector = "[data-play-track]";
  const playError = "This audio couldn’t play. Try again in a moment.";
  let trigger = null;
  let playbackRequest = 0;

  function refreshButtons() {
    const playing = !audio.paused && !audio.ended && !audio.error;
    const source = audio.getAttribute("src");
    document.querySelectorAll(selector).forEach((button) => {
      const action = playing && source === button.dataset.playTrack ? "Pause" : "Play";
      const preview = button.hasAttribute("data-track-preview");
      button.textContent = preview ? `${action} preview` : action;
      button.setAttribute("aria-label", `${action} ${preview ? "preview of " : ""}${button.dataset.trackTitle}`);
    });
  }

  document.addEventListener("click", async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest(selector);
    if (!button) return;
    trigger = button;
    const source = button.dataset.playTrack;
    const changed = audio.getAttribute("src") !== source;
    const request = ++playbackRequest;

    if (!changed && !audio.paused && !audio.ended && !audio.error) {
      audio.pause();
      return;
    }

    label.textContent = button.hasAttribute("data-track-preview") ? "Marketplace preview" : "Nexus player";
    title.textContent = button.dataset.trackTitle;
    artist.textContent = button.dataset.trackArtist;
    player.hidden = false;
    document.body.classList.add("has-track-player");
    status.textContent = "Loading track…";
    if (changed) audio.src = source;
    else if (audio.error) audio.load();

    try {
      await audio.play();
    } catch (error) {
      if (request === playbackRequest && !player.hidden && error?.name !== "AbortError") status.textContent = playError;
      refreshButtons();
    }
  });

  audio.addEventListener("play", refreshButtons);
  audio.addEventListener("playing", () => {
    status.textContent = "";
    refreshButtons();
  });
  audio.addEventListener("pause", () => {
    if (audio.paused && !audio.error) status.textContent = "";
    refreshButtons();
  });
  audio.addEventListener("ended", refreshButtons);
  audio.addEventListener("error", () => {
    if (!player.hidden && audio.error) status.textContent = playError;
    refreshButtons();
  });

  player.querySelector(".track-close").addEventListener("click", () => {
    playbackRequest++;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    player.hidden = true;
    document.body.classList.remove("has-track-player");
    status.textContent = "";
    refreshButtons();
    const focusTarget = trigger?.getClientRects().length ? trigger : document.querySelector(".nav [aria-current=page]");
    focusTarget?.focus({ preventScroll: true });
    trigger = null;
  });

  return refreshButtons;
}
