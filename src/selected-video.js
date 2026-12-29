const legacyKey = "nexusSelectedVideo";
const keyFor = (userId) => `${legacyKey}:${userId}`;

function parseSelection(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    console.warn("Could not read the saved video selection.", error);
    return null;
  }
}

export function getSelectedVideo(userId) {
  if (!userId) return null;
  const key = keyFor(userId);
  const stored = localStorage.getItem(key);
  if (stored !== null) {
    const selection = parseSelection(stored);
    return selection?.userId === userId ? selection : null;
  }
  const legacy = parseSelection(localStorage.getItem(legacyKey));
  if (legacy?.userId !== userId) return null;
  localStorage.setItem(key, JSON.stringify(legacy));
  localStorage.removeItem(legacyKey);
  return legacy;
}

export function setSelectedVideo(userId, selection) {
  localStorage.setItem(keyFor(userId), JSON.stringify({ ...selection, userId }));
}

export function clearSelectedVideo(userId) {
  localStorage.removeItem(keyFor(userId));
}

export function reconcileYouTubeSelection(userId, firstVideo, publicVideoIds) {
  const selected = getSelectedVideo(userId);
  if (selected && (selected.provider !== "youtube" || publicVideoIds.has(selected.videoId))) return false;
  if (firstVideo && /^[a-zA-Z0-9_-]{11}$/.test(firstVideo.id) && publicVideoIds.has(firstVideo.id)) {
    setSelectedVideo(userId, { provider: "youtube", videoId: firstVideo.id, title: firstVideo.title });
    return true;
  }
  if (selected) {
    clearSelectedVideo(userId);
    return true;
  }
  return false;
}
