import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { clearSelectedVideo, getSelectedVideo, reconcileYouTubeSelection, setSelectedVideo } from "./selected-video.js";

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};
beforeEach(() => storage.clear());

test("video choices stay separate when accounts share a browser", () => {
  setSelectedVideo("a", { provider: "youtube", videoId: "publicVid01", title: "Channel A" });
  setSelectedVideo("b", { provider: "youtube", videoId: "otherVid001", title: "Channel B" });
  assert.equal(getSelectedVideo("a").title, "Channel A");
  assert.equal(getSelectedVideo("b").title, "Channel B");
  assert.equal(getSelectedVideo(null), null);
  clearSelectedVideo("b");
  assert.equal(getSelectedVideo("b"), null);
  assert.equal(getSelectedVideo("a").title, "Channel A");
});

test("legacy selection migrates only to its named account", () => {
  localStorage.setItem("nexusSelectedVideo", JSON.stringify({ userId: "a", provider: "youtube", videoId: "publicVid01" }));
  assert.equal(getSelectedVideo("b"), null);
  assert.equal(getSelectedVideo("a").videoId, "publicVid01");
  assert.equal(localStorage.getItem("nexusSelectedVideo"), null);
  localStorage.setItem("nexusSelectedVideo", JSON.stringify({ provider: "youtube", videoId: "otherVid001" }));
  assert.equal(getSelectedVideo("b"), null);
});

test("sync replaces a video from a different channel but preserves valid and hosted choices", () => {
  const first = { id: "otherVid001", title: "Channel B" };
  const videos = new Set([first.id]);
  setSelectedVideo("a", { provider: "youtube", videoId: "publicVid01", title: "Channel A" });
  assert.equal(reconcileYouTubeSelection("a", first, videos), true);
  assert.equal(getSelectedVideo("a").videoId, first.id);
  assert.equal(reconcileYouTubeSelection("a", first, videos), false);
  assert.equal(reconcileYouTubeSelection("a", null, new Set()), true);
  assert.equal(getSelectedVideo("a"), null);
  setSelectedVideo("a", { provider: "post", url: "/api/posts/1/media" });
  assert.equal(reconcileYouTubeSelection("a", first, videos), false);
  assert.equal(getSelectedVideo("a").provider, "post");
});
