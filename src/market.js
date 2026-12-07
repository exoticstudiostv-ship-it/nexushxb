import {
  AuthError,
  MissingIdentityError,
  acceptInvite,
  getUser,
  handleAuthCallback,
  login,
  logout,
  onAuthChange,
  requestPasswordRecovery,
  signup,
  updateUser,
} from "@netlify/identity";
import { setupTrackPlayer } from "./track-player.js";

// ---------- helpers ----------

const $ = (id) => document.getElementById(id);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const money = (cents, currency = "USD") =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
const notify = (msg) => window.toast?.(msg);

const ROLES = ["Artist / Musician", "Producer / Engineer", "DJ", "Video / Visual Creator", "Other creative"];
const CATEGORIES = ["Beats", "Mixing & mastering", "Visuals & design", "Video", "Vocals & features", "Lessons", "Service"];
const CATEGORY_ICONS = {
  Beats: "♫",
  "Mixing & mastering": "🎚️",
  "Visuals & design": "🎨",
  Video: "🎬",
  "Vocals & features": "🎙️",
  Lessons: "📚",
  Service: "✧",
};

let currentUser = null;
let seller = null;
let paypalReady = false;
let listingsCache = [];
let listingsLoaded = false;
let listingScope = "all";
let listingRequest = 0;
let creatorSearchRequest = 0;
let friendsRequest = 0;
const refreshTrackButtons = setupTrackPlayer($("trackPlayer"));

function openC(title, html) {
  $("cTitle").textContent = title;
  $("cBody").innerHTML = html;
  $("cmodal").classList.add("show");
  $("cBody").querySelector("input:not([type=hidden]),textarea,select")?.focus();
  refreshTrackButtons();
}
function closeC() {
  $("cmodal").classList.remove("show");
}

function setError(form, msg) {
  const el = form.querySelector(".form-err");
  if (el) el.textContent = msg || "";
}

function setBusy(form, busy, label) {
  const btn = form.querySelector("button[type=submit]");
  if (!btn) return;
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.textContent = label || "Working…";
  } else if (btn.dataset.label) {
    btn.textContent = btn.dataset.label;
  }
  btn.disabled = busy;
}

async function api(path, opts = {}) {
  const token = currentUser?.token?.access_token;
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers: {
      ...(opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const err = new Error(data?.error || "Something went wrong. Please try again.");
    err.status = res.status;
    throw err;
  }
  return data;
}

function authMessage(err) {
  if (err instanceof MissingIdentityError) return "Accounts aren't switched on for this site yet. Please try again soon.";
  const msg = err?.message || "";
  if (/not confirmed/i.test(msg)) return "Confirm your email first. Check your inbox for the link we sent you.";
  if (/already (been )?registered|already exists/i.test(msg)) return "That email already has an account. Log in instead.";
  if (err instanceof AuthError) {
    if (err.status === 401 || /invalid|no user/i.test(msg)) return "That email and password don't match.";
    if (err.status === 403) return "New signups are closed right now.";
    if (err.status === 429) return "Too many attempts. Wait a few minutes and try again.";
    if (err.status === 422) return msg || "Check your email and password and try again.";
  }
  return msg || "Something went wrong. Please try again.";
}

const displayName = (u) => (u?.name || u?.email?.split("@")[0] || "Creator").trim();
const creativeRole = (u) => u?.userMetadata?.creative_role || "Creator";
const initials = (u) =>
  displayName(u)
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase() || "Y";

// ---------- accounts ----------

let afterAuth = null;

function roleOptions(selected) {
  return ROLES.map((r) => `<option${r === selected ? " selected" : ""}>${esc(r)}</option>`).join("");
}

function openAuth(mode = "signup", note = "") {
  if (currentUser && mode !== "reset" && mode !== "invite") return openAccount();
  const tabs = `<div class="tabs"><button type="button" class="${mode === "signup" ? "on" : ""}" data-mode="signup">Join Nexus</button><button type="button" class="${mode === "login" ? "on" : ""}" data-mode="login">Log in</button></div>`;
  const noteHtml = note ? `<p class="form-note">${esc(note)}</p>` : "";

  if (mode === "signup") {
    openC(
      "Join the creative community",
      `${tabs}${noteHtml}<form id="authForm" novalidate>
        <label class="field">Your name<input name="name" autocomplete="name" required maxlength="60" placeholder="How the community will see you"></label>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <label class="field">Password<input name="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters"></label>
        <label class="field">What do you create?<select name="role">${roleOptions()}</select></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Create account</button></div>
      </form>`,
    );
  } else if (mode === "login") {
    openC(
      "Welcome back",
      `${tabs}${noteHtml}<form id="authForm" novalidate>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <label class="field">Password<input name="password" type="password" autocomplete="current-password" required></label>
        <p class="form-note"><button type="button" class="linkish" data-mode="forgot">Forgot your password?</button></p>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Log in</button></div>
      </form>`,
    );
  } else if (mode === "forgot") {
    openC(
      "Reset your password",
      `<p class="form-note">Enter the email you joined with and we'll send you a link to choose a new password.</p><form id="authForm" novalidate>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-mode="login">Back to log in</button><button type="submit" class="btn">Send reset link</button></div>
      </form>`,
    );
  } else if (mode === "reset" || mode === "invite") {
    openC(
      mode === "reset" ? "Choose a new password" : "Finish setting up your account",
      `<form id="authForm" novalidate>
        <label class="field">New password<input name="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters"></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="submit" class="btn">Save password</button></div>
      </form>`,
    );
  }

  const body = $("cBody");
  body.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => openAuth(b.dataset.mode, note)));
  body.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeC));
  $("authForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitAuth(mode, e.currentTarget);
  });
}

async function submitAuth(mode, form) {
  const f = Object.fromEntries(new FormData(form));
  const email = String(f.email || "").trim();
  const password = String(f.password || "");
  setError(form, "");

  if ((mode === "signup" || mode === "login" || mode === "forgot") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return setError(form, "Enter a valid email address.");
  }
  if (mode === "signup" && String(f.name || "").trim().length < 2) return setError(form, "Add your name.");
  if ((mode === "signup" || mode === "reset" || mode === "invite") && password.length < 8) {
    return setError(form, "Use a password with at least 8 characters.");
  }
  if (mode === "login" && !password) return setError(form, "Enter your password.");

  setBusy(form, true);
  try {
    if (mode === "signup") {
      const user = await signup(email, password, { full_name: String(f.name).trim(), creative_role: f.role });
      if (user.confirmedAt) {
        await finishLogin(user, `Welcome to Nexus, ${displayName(user)}!`);
      } else {
        openC(
          "Check your inbox",
          `<div class="center"><div class="big-ico">✉</div><p>We sent a confirmation link to <b>${esc(email)}</b>.</p><p class="muted" style="font-size:13px">Click it to activate your account and you'll be logged in automatically. If it's not there in a few minutes, check your spam folder.</p><button class="btn" onclick="closeC()">Got it</button></div>`,
        );
      }
    } else if (mode === "login") {
      const user = await login(email, password);
      await finishLogin(user, `Welcome back, ${displayName(user)}!`);
    } else if (mode === "forgot") {
      await requestPasswordRecovery(email);
      openC(
        "Check your inbox",
        `<div class="center"><div class="big-ico">✉</div><p>If an account exists for <b>${esc(email)}</b>, a password reset link is on its way.</p><button class="btn" onclick="closeC()">Got it</button></div>`,
      );
    } else if (mode === "reset") {
      await updateUser({ password });
      closeC();
      notify("Password updated. You're logged in.");
      await refreshAccount();
    } else if (mode === "invite") {
      const user = await acceptInvite(pendingInviteToken, password);
      pendingInviteToken = null;
      await finishLogin(user, `Welcome to Nexus, ${displayName(user)}!`);
    }
  } catch (err) {
    setError(form, authMessage(err));
  } finally {
    setBusy(form, false);
  }
}

async function finishLogin(user, message) {
  currentUser = user;
  closeC();
  notify(message);
  await refreshAccount();
  await loadFriends();
  searchCreators();
  const next = afterAuth;
  afterAuth = null;
  if (next) next();
}

function requireAccount(note, next) {
  if (currentUser) return true;
  afterAuth = next;
  openAuth("signup", note);
  return false;
}

function openAccount() {
  if (!currentUser) return openAuth("login");
  const u = currentUser;
  openC(
    "Your account",
    `<div class="post-head" style="margin-bottom:14px"><div class="avatar" style="width:52px;height:52px;font-size:19px">${esc(initials(u))}</div><div class="meta"><strong style="font-size:16px">${esc(displayName(u))}</strong><small>${esc(u.email)} · ${esc(creativeRole(u))}</small></div></div>
    <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap"><button type="button" class="btn ghost" id="acctLogout">Log out</button><span style="display:flex;gap:8px"><button type="button" class="btn ghost" id="acctProfile">View profile</button><button type="button" class="btn" id="acctEdit">Edit profile</button></span></div>`,
  );
  $("acctLogout").addEventListener("click", doLogout);
  $("acctProfile").addEventListener("click", () => {
    closeC();
    window.go?.("profile");
  });
  $("acctEdit").addEventListener("click", openProfileEditor);
}

function openProfileEditor() {
  if (!requireAccount("Create an account to set up your profile.", openProfileEditor)) return;
  const u = currentUser;
  const role = creativeRole(u);
  const roles = ROLES.includes(role) ? ROLES : [role, ...ROLES];
  openC(
    "Edit your profile",
    `<form id="profileForm" novalidate>
      <label class="field">Display name<input name="name" maxlength="60" required value="${esc(displayName(u))}"></label>
      <label class="field">What do you create?<select name="role">${roles.map((r) => `<option${r === role ? " selected" : ""}>${esc(r)}</option>`).join("")}</select></label>
      <label class="field">Bio<textarea name="bio" maxlength="500" placeholder="What you make, what you're looking for, where people can find your work…">${esc(u.userMetadata?.bio || "")}</textarea></label>
      <p class="form-err" role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Save profile</button></div>
    </form>`,
  );
  $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
  $("profileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form));
    const name = String(f.name || "").trim();
    if (name.length < 2) return setError(form, "Add your display name.");
    setBusy(form, true, "Saving…");
    try {
      const bio = String(f.bio || "").trim();
      currentUser = await updateUser({ data: { full_name: name, creative_role: f.role, bio } });
      await api("/api/profile", { method: "PUT", body: JSON.stringify({ displayName: name, creativeRole: f.role, bio }) });
      closeC();
      renderAccount();
      searchCreators();
      notify("Profile saved.");
    } catch (err) {
      setError(form, authMessage(err));
    } finally {
      setBusy(form, false);
    }
  });
}

async function doLogout() {
  try {
    await logout();
  } catch {
    /* session is cleared locally either way */
  }
  currentUser = null;
  seller = null;
  closeC();
  renderAccount();
  renderShop(null);
  resetMarketplaceAccount();
  loadFriends();
  searchCreators();
  loadVip();
  notify("You're logged out.");
}

function renderAccount() {
  const u = currentUser;
  const join = $("joinBtn");
  const avatar = $("topAvatar");
  if (join) join.style.display = u ? "none" : "";
  if (avatar) {
    avatar.textContent = u ? initials(u) : "N";
    avatar.title = u ? `${displayName(u)} · Account` : "Join or log in";
  }
  document.querySelectorAll(".composer .avatar").forEach((a) => (a.textContent = u ? initials(u) : "N"));

  const profile = $("page-profile")?.querySelector(".panel");
  if (!profile) return;
  if (!u) {
    profile.innerHTML = `<div class="center"><div class="big-ico">◉</div><h3>Claim your spot on Nexus</h3><p class="muted">Create a free account to build your creative profile, sell in the marketplace and connect with collaborators.</p><button class="btn" data-auth="signup">Join Nexus</button> <button class="btn ghost" data-auth="login">Log in</button></div>`;
    profile.querySelectorAll("[data-auth]").forEach((b) => b.addEventListener("click", () => openAuth(b.dataset.auth)));
    return;
  }
  const bio = u.userMetadata?.bio;
  profile.innerHTML = `<div class="post-head"><div class="avatar" style="width:62px;height:62px;font-size:22px">${esc(initials(u))}</div><div class="meta"><strong style="font-size:18px">${esc(displayName(u))}</strong><small>${esc(u.email)} · ${esc(creativeRole(u))}</small></div><button class="btn small ghost" id="profileEdit">Edit profile</button></div><p class="${bio ? "" : "muted"}" style="white-space:pre-line">${esc(bio || "Tell the community what you create, what you're looking for and where people can find your work.")}</p><span class="pill">${esc(creativeRole(u))}</span>${seller ? '<span class="pill">Marketplace seller</span>' : ""}${vip?.isOwner ? '<span class="pill" style="border-color:#f3c96966;color:#fbe7b5">◆ VIP vault owner</span>' : vip?.isVip ? '<span class="pill" style="border-color:#f3c96966;color:#fbe7b5">◆ VIP member</span>' : ""}<span class="pill">Member since ${esc(new Date(u.createdAt || Date.now()).toLocaleDateString("en-US", { month: "short", year: "numeric" }))}</span>`;
  $("profileEdit").addEventListener("click", openProfileEditor);
  let postsPanel = $("profilePosts");
  if (!postsPanel) {
    postsPanel = document.createElement("div");
    postsPanel.id = "profilePosts";
    postsPanel.className = "panel";
    postsPanel.style.cssText = "padding:18px;margin-top:14px";
    profile.parentElement.insertBefore(postsPanel, profile.nextSibling);
  }
  loadMyPosts();
}


// ---------- friends ----------

let friendsByMember = new Map();
let friendsMemberId = null;

function friendButtonHtml(id) {
  if (!currentUser || !id || currentUser.id === id) return "";
  const record = friendsMemberId === currentUser.id ? friendsByMember.get(id) : null;
  if (record?.status === "accepted") return '<span class="pill">✓ Friends</span>';
  if (record?.status === "outgoing") return `<button class="btn small ghost" data-friend-remove="${record.id}" title="Cancel friend request">Request sent</button>`;
  if (record?.status === "incoming") return `<button class="btn small" data-friend-accept="${record.id}">Accept friend</button>`;
  return `<button class="btn small" data-friend-add="${esc(id)}">＋ Add friend</button>`;
}

function renderFriendsBadge(count) {
  const badge = $("friendsBadge");
  if (!badge) return;
  badge.hidden = count < 1;
  badge.textContent = count > 9 ? "9+" : String(count || "");
  badge.setAttribute("aria-label", count ? `${count} friend request${count === 1 ? "" : "s"} waiting` : "");
}

async function searchCreators(term = $("memberQuery")?.value || "") {
  const grid = $("creatorGrid");
  if (!grid) return;
  const query = term.trim();
  const request = ++creatorSearchRequest;
  grid.innerHTML = `<p class="muted">Loading ${query ? "matching members" : "recent members"}…</p>`;
  try {
    const people = await api(`/api/creators?q=${encodeURIComponent(query)}`);
    if (request !== creatorSearchRequest) return;
    const cards = people.map((person) => {
      const own = person.userId === currentUser?.id;
      return `<article class="creator-card"><div class="post-head"><div class="avatar">${esc(person.displayName.slice(0, 2).toUpperCase())}</div><div class="meta"><strong>${esc(person.displayName)}${own ? " (you)" : ""}</strong><small>${esc(person.creativeRole)}</small></div></div><p>${esc(person.bio || "Nexus member")}</p><div class="item-actions" style="justify-content:flex-start"><button class="btn small" data-profile="${esc(person.userId)}">View profile</button>${own ? "" : ` <button class="btn small ghost" data-message="${esc(person.userId)}">Message</button> ${friendButtonHtml(person.userId)}`}</div></article>`;
    }).join("");
    grid.innerHTML = `<div class="directory-heading"><strong>${query ? "Search results" : "Recently joined members"}</strong><span class="muted">${people.length === 60 ? "Showing " : ""}${people.length} member${people.length === 1 ? "" : "s"}</span></div>${cards || `<p class="muted">${query ? "No members match that search. Try a name, creative role, or keyword." : "No members are listed yet."}</p>`}`;
    grid.querySelectorAll("[data-profile]").forEach((button) => button.addEventListener("click", () => openCreatorProfile(button.dataset.profile)));
    grid.querySelectorAll("[data-message]").forEach((button) => button.addEventListener("click", () => openConversation(button.dataset.message)));
    grid.querySelectorAll("[data-friend-add]").forEach((button) => button.addEventListener("click", () => sendFriendRequest(button, button.dataset.friendAdd)));
    grid.querySelectorAll("[data-friend-accept], [data-friend-remove]").forEach((button) => button.addEventListener("click", updateFriendship));
  } catch (err) {
    if (request === creatorSearchRequest) grid.innerHTML = `<p class="muted">${esc(err.message)}</p>`;
  }
}

function searchAll() {
  const term = $("search").value.trim();
  $("memberQuery").value = term;
  window.go?.("discover");
  searchCreators(term);
}

async function openCreatorProfile(id) {
  try {
    const { profile, listings, friendship } = await api(`/api/creators/${encodeURIComponent(id)}`);
    const own = profile.userId === currentUser?.id;
    const friendAction = friendship?.status === "accepted" ? '<span class="pill">✓ Friends</span>'
      : friendship?.status === "outgoing" ? '<span class="pill">Request sent</span>'
      : friendship?.status === "incoming" ? '<button class="btn ghost" id="reviewFriend">Review request</button>'
      : '<button class="btn ghost" id="addFriend">＋ Add friend</button>';
    const items = listings.map((listing) => `<div class="market-item"><div class="meta"><strong>${esc(listing.title)}</strong><p>${esc(listing.category)}</p><b>${money(listing.priceCents, listing.currency)}</b></div><div class="item-actions">${listingPreviewButton(listing)}<button class="btn small" data-profile-listing="${listing.id}">${own ? "Edit listing" : "Purchase now"}</button></div></div>`).join("");
    openC(profile.displayName, `<div class="post-head"><div class="avatar">${esc(profile.displayName.slice(0, 2).toUpperCase())}</div><div class="meta"><strong>${esc(profile.displayName)}</strong><small>${esc(profile.creativeRole)}</small></div></div><p>${esc(profile.bio || "No bio added yet.")}</p>${own ? "" : `<div class="creator-actions item-actions">${friendAction}<button class="btn" id="profileMessage">Message</button></div>`}<h3>Marketplace</h3>${items || '<p class="muted">No marketplace listings yet.</p>'}<div class="modal-actions"><button class="btn ghost" data-close>Close</button></div>`);
    $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
    $("profileMessage")?.addEventListener("click", () => openConversation(id));
    $("reviewFriend")?.addEventListener("click", () => {
      closeC();
      window.go?.("friends");
    });
    $("addFriend")?.addEventListener("click", (event) => sendFriendRequest(event.currentTarget, id));
    $("cBody").querySelectorAll("[data-profile-listing]").forEach((button) => button.addEventListener("click", () => {
      const listing = listings.find((item) => item.id === Number(button.dataset.profileListing));
      window.go?.("market");
      if (own) openListingForm(listing);
      else openListing(listing.id, listing);
    }));
  } catch (err) {
    notify(err.message);
  }
}

async function sendFriendRequest(button, recipientId) {
  if (!requireAccount("Join Nexus or log in to send friend requests.", () => openCreatorProfile(recipientId))) return;
  const userId = currentUser.id;
  button.disabled = true;
  button.textContent = "Sending…";
  try {
    await api("/api/friends", { method: "POST", body: JSON.stringify({ recipientId }) });
    if (currentUser?.id !== userId) return;
    const status = document.createElement("span");
    status.className = "pill";
    status.textContent = "Request sent";
    button.replaceWith(status);
    notify("Friend request sent.");
    await loadFriends();
    searchCreators();
  } catch (err) {
    if (currentUser?.id !== userId) return;
    notify(err.message);
    button.disabled = false;
    button.textContent = "＋ Add friend";
    if (err.status === 409) {
      await loadFriends();
      searchCreators();
    }
  }
}

function friendSection(title, records, empty) {
  const rows = records.map(({ id, status, profile }) => {
    const controls = status === "accepted"
      ? `<button class="btn small" data-friend-chat="${esc(profile.userId)}">Message</button><button class="btn small ghost" data-friend-remove="${id}">Remove friend</button>`
      : status === "incoming"
        ? `<button class="btn small" data-friend-accept="${id}">Accept</button><button class="btn small ghost" data-friend-remove="${id}">Decline</button>`
        : `<button class="btn small ghost" data-friend-remove="${id}">Cancel request</button>`;
    return `<div class="market-item"><div class="avatar" aria-hidden="true">${esc(profile.displayName.slice(0, 2).toUpperCase())}</div><div class="meta"><strong><button class="linkish" data-friend-profile="${esc(profile.userId)}">${esc(profile.displayName)}</button></strong><p>${esc(profile.creativeRole)}</p></div><div class="item-actions">${controls}</div></div>`;
  }).join("");
  return `<section class="panel friend-panel"><h2>${title} <span class="pill">${records.length}</span></h2>${rows || `<p class="muted">${empty}</p>`}</section>`;
}

async function loadFriends() {
  const panel = $("friendsPanel");
  const request = ++friendsRequest;
  const userId = currentUser?.id ?? null;
  if (friendsMemberId !== userId) {
    friendsMemberId = userId;
    friendsByMember.clear();
    renderFriendsBadge(0);
  }
  if (!userId) {
    panel.innerHTML = '<div class="panel friend-panel"><p class="muted">Log in to see your friends and manage requests.</p><button class="btn small" data-friends-login>Log in</button></div>';
    panel.querySelector("[data-friends-login]").addEventListener("click", () => openAuth("login"));
    return;
  }
  panel.innerHTML = '<div class="panel friend-panel"><p class="muted">Loading your friends…</p></div>';
  try {
    const records = await api("/api/friends");
    if (request !== friendsRequest || currentUser?.id !== userId) return;
    const accepted = records.filter(({ status }) => status === "accepted");
    const incoming = records.filter(({ status }) => status === "incoming");
    const outgoing = records.filter(({ status }) => status === "outgoing");
    friendsByMember = new Map(records.map((record) => [record.profile.userId, record]));
    renderFriendsBadge(incoming.length);
    panel.innerHTML = `${friendSection("Your friends", accepted, "No friends yet. Find a member to send your first request.")}<div class="friend-requests">${friendSection("Incoming requests", incoming, "No incoming requests.")}${friendSection("Sent requests", outgoing, "No pending sent requests.")}</div>`;
    panel.querySelectorAll("[data-friend-profile]").forEach((button) => button.addEventListener("click", () => openCreatorProfile(button.dataset.friendProfile)));
    panel.querySelectorAll("[data-friend-chat]").forEach((button) => button.addEventListener("click", () => openConversation(button.dataset.friendChat)));
    panel.querySelectorAll("[data-friend-accept], [data-friend-remove]").forEach((button) => button.addEventListener("click", updateFriendship));
  } catch (err) {
    if (request !== friendsRequest || currentUser?.id !== userId) return;
    panel.innerHTML = `<div class="panel friend-panel"><p class="muted">${esc(err.message)}</p><button class="btn small ghost" data-friends-retry>Try again</button></div>`;
    panel.querySelector("[data-friends-retry]").addEventListener("click", loadFriends);
  }
}

async function updateFriendship(event) {
  const button = event.currentTarget;
  const userId = currentUser?.id;
  const { friendAccept, friendRemove } = button.dataset;
  const removed = { Decline: "Friend request declined.", "Cancel request": "Friend request canceled.", "Request sent": "Friend request canceled.", "Remove friend": "Friend removed." };
  const rowButtons = button.parentElement.querySelectorAll("button");
  rowButtons.forEach((item) => { item.disabled = true; });
  try {
    await api(`/api/friends/${friendAccept || friendRemove}`, { method: friendAccept ? "PUT" : "DELETE" });
    if (currentUser?.id !== userId) return;
    notify(friendAccept ? "Friend request accepted." : removed[button.textContent]);
    await loadFriends();
    searchCreators();
  } catch (err) {
    if (currentUser?.id !== userId) return;
    notify(err.message);
    if (err.status === 404) {
      await loadFriends();
      searchCreators();
    } else rowButtons.forEach((item) => { item.disabled = false; });
  }
}
async function openConversation(id){if(!currentUser)return openAuth('login','Log in to message creators.');try{const p=await api('/api/creators/'+encodeURIComponent(id));const msgs=(await api('/api/messages?with='+encodeURIComponent(id))).slice().reverse();const rows=msgs.map(m=>'<p style="text-align:'+(m.senderId===currentUser.id?'right':'left')+'"><span style="display:inline-block;padding:9px 12px;border-radius:12px;background:'+(m.senderId===currentUser.id?'#49356d':'#252536')+'">'+esc(m.body)+'</span></p>').join('');openC('Chat with '+p.profile.displayName,'<div style="max-height:300px;overflow:auto">'+(rows||'<p class="muted">Say hello and start the conversation.</p>')+'</div><form id="messageForm"><label class="field">Message<textarea name="body" required maxlength="2000" placeholder="Write a message…"></textarea></label><p class="form-err"></p><div class="modal-actions"><button type="button" class="btn ghost" data-close>Close</button><button class="btn" type="submit">Send</button></div></form>');$('cBody').querySelector('[data-close]').addEventListener('click',closeC);$('messageForm').addEventListener('submit',async e=>{e.preventDefault();const form=e.currentTarget,body=String(new FormData(form).get('body')||'').trim();if(!body)return;setBusy(form,true,'Sending…');try{await api('/api/messages',{method:'POST',body:JSON.stringify({recipientId:id,body})});await openConversation(id);}catch(err){setError(form,err.message);}finally{setBusy(form,false);}});}catch(e){notify(e.message);}}
async function loadMessages(){const panel=$('messagesPanel');if(!panel)return;if(!currentUser){panel.innerHTML='<p class="muted">Log in to see your messages.</p>';return;}try{const msgs=await api('/api/messages'),ids=[...new Set(msgs.map(m=>m.senderId===currentUser.id?m.recipientId:m.senderId))];if(!ids.length){panel.innerHTML='<p class="muted">No messages yet. Find a creator and start a conversation.</p><button class="btn" onclick="go(\'discover\')">Discover creators</button>';return;}const cards=await Promise.all(ids.map(async id=>{try{const p=await api('/api/creators/'+encodeURIComponent(id));return '<div class="market-item"><div class="avatar">'+esc(p.profile.displayName.slice(0,2).toUpperCase())+'</div><div class="meta"><strong>'+esc(p.profile.displayName)+'</strong></div><button class="btn small" data-chat="'+esc(id)+'">Open chat</button></div>';}catch{return '';}}));panel.innerHTML=cards.join('');panel.querySelectorAll('[data-chat]').forEach(b=>b.addEventListener('click',()=>openConversation(b.dataset.chat)));}catch(e){panel.innerHTML='<p class="muted">'+esc(e.message)+'</p>';}}

// ---------- marketplace ----------

function trackPlayButton(source, title, artist, preview = false) {
  return `<button class="btn${preview ? " small ghost" : ""}" type="button" data-play-track="${esc(source)}" data-track-title="${esc(title)}" data-track-artist="${esc(artist)}"${preview ? ' data-track-preview' : ''} aria-label="Play ${preview ? "preview of " : ""}${esc(title)}">${preview ? "Play preview" : "Play"}</button>`;
}

function listingPreviewButton(listing) {
  return listing.previewUrl ? trackPlayButton(listing.previewUrl, listing.title, listing.sellerName, true) : "";
}

async function refreshAccount() {
  try {
    const me = await api("/api/me");
    seller = me.seller;
    paypalReady = !!me.paypalReady;
  } catch (err) {
    seller = null;
    console.warn("NEXUS profile sync failed:", err);
  }
  renderAccount();
  renderListings();
  await Promise.all([loadShop(), loadVip()]);
}

async function loadListings() {
  const list = $("marketList");
  if (!list) return;
  const request = ++listingRequest;
  try {
    const results = await api(listingScope === "mine" ? "/api/listings?mine=1" : "/api/listings");
    if (request !== listingRequest) return;
    listingsCache = results;
    listingsLoaded = true;
  } catch {
    if (request !== listingRequest) return;
    listingsLoaded = false;
    list.innerHTML = `<p class="muted" style="margin:6px 0">We couldn't load listings right now. <button class="linkish" id="retryListings">Try again</button></p>`;
    $("retryListings").addEventListener("click", loadListings);
    return;
  }
  renderListings();
}

function setListingScope(scope) {
  if (scope === "mine" && !requireAccount("Log in to see and edit your listings.", () => setListingScope("mine"))) return;
  if (scope === listingScope && listingsLoaded) return;
  listingScope = scope;
  listingsCache = [];
  listingsLoaded = false;
  document.querySelectorAll("[data-listing-scope]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.listingScope === scope)));
  $("marketListHeading").textContent = scope === "mine" ? "My listings" : "Available now";
  $("marketList").innerHTML = '<p class="muted" style="margin:6px 0">Loading listings…</p>';
  loadListings();
}

function resetMarketplaceAccount() {
  if (listingScope === "mine") setListingScope("all");
  else renderListings();
}

function renderListings() {
  const list = $("marketList");
  if (!list || !listingsLoaded) return;
  if (!listingsCache.length) {
    list.innerHTML = `<div class="center" style="padding:14px 0"><div class="big-ico">◈</div><p class="muted">${listingScope === "mine" ? "You don’t have any active listings yet." : "No listings yet. Be the first creator to sell here."}</p><button class="btn small" data-new-listing>＋ Create listing</button></div>`;
  } else {
    list.innerHTML = listingsCache
      .map(
        (l) => `<div class="market-item">${l.imageUrl ? `<img src="${esc(l.imageUrl)}" alt="${esc(l.title)}" style="width:76px;height:76px;object-fit:cover;border-radius:10px;flex:0 0 76px">` : `<div class="market-thumb">${CATEGORY_ICONS[l.category] || "✧"}</div>`}<div class="meta"><strong>${esc(l.title)}</strong><p>${esc(l.category)} · ${esc(l.sellerName)}</p><b>${money(l.priceCents, l.currency)}</b></div><div class="item-actions">${listingPreviewButton(l)}<button class="btn small ghost" onclick="shareNexusItem('listing',${l.id})">↗ Share</button>${currentUser?.id === l.sellerId ? `<button class="btn small ghost" data-view="${l.id}">View</button><button class="btn small" data-edit-listing="${l.id}">Edit listing</button>` : `<button class="btn small" data-view="${l.id}">Purchase now</button>`}</div></div>`,
      )
      .join("");
  }
  list.querySelectorAll("[data-edit-listing]").forEach((b) => b.addEventListener("click", () => openListingForm(listingsCache.find((l) => l.id === Number(b.dataset.editListing)))));
  list.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => openListing(Number(b.dataset.view))));
  list.querySelector("[data-new-listing]")?.addEventListener("click", () => openListingForm());
  refreshTrackButtons();
}

function openListing(id, l = listingsCache.find((item) => item.id === id)) {
  if (!l) return;
  const own = currentUser && currentUser.id === l.sellerId;
  const action = own
    ? `<div class="item-actions" style="justify-content:flex-start"><button class="btn" id="editListingDetail">✎ Edit your listing</button><button class="btn ghost" id="removeListingDetail">Remove</button></div><p class="form-note" style="margin-top:10px">You can update your listing details and preview any time.</p>`
    : paypalReady
      ? `<button class="pp-btn" id="buyBtn">Purchase now</button><p class="form-note center" style="margin-top:10px">Pay ${esc(l.sellerName)} directly through PayPal.</p>`
      : `<button class="pp-btn" disabled>Purchase now</button><p class="form-note center" style="margin-top:10px">Checkout isn't connected yet. Check back soon.</p>`;
  openC(
    l.title,
    `${l.imageUrl ? `<img src="${esc(l.imageUrl)}" alt="${esc(l.title)}" style="width:100%;max-height:300px;object-fit:contain;border-radius:12px;margin-bottom:14px">` : ""}<div class="detail-meta"><span class="pill">${esc(l.category)}</span><span class="pill">by ${esc(l.sellerName)}</span></div><div class="price-lg">${money(l.priceCents, l.currency)}</div>${l.description ? `<p style="white-space:pre-line;color:#dddbe7">${esc(l.description)}</p>` : ""}${l.previewUrl ? `<div class="track-post">${listingPreviewButton(l)}<strong>Listen before you buy</strong></div>` : ""}<p class="form-err" role="alert"></p>${action}`,
  );
  $("editListingDetail")?.addEventListener("click", () => openListingForm(l));
  $("removeListingDetail")?.addEventListener("click", async (e) => {
    if (!confirm("Remove this listing from the marketplace?")) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api(`/api/listings/${l.id}`, { method: "DELETE" });
      closeC();
      notify("Listing removed.");
      await loadListings();
      await refreshAccount();
    } catch (err) {
      btn.disabled = false;
      notify(err.message);
    }
  });
  $("buyBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Opening PayPal…";
    try {
      const { approveUrl } = await api("/api/checkout", { method: "POST", body: JSON.stringify({ listingId: id }) });
      window.location.href = approveUrl;
    } catch (err) {
      $("cBody").querySelector(".form-err").textContent = err.message;
      btn.disabled = false;
      btn.textContent = "Purchase now";
    }
  });
}

function openListingForm(existing = null) {
  if (!requireAccount("Create a free account to start selling on Nexus.", () => openListingForm(existing))) return;
  if (existing && existing.sellerId !== currentUser.id) return notify("You can only edit your own listings.");
  const payoutFields = existing || seller
    ? ""
    : `<div class="shop" style="margin:0 0 14px"><h3>Get paid for this listing</h3><p class="form-note" style="margin:2px 0 8px">Buyers pay you directly through PayPal. You can change these details later in Shop settings.</p><label class="field">Shop name<input name="shopName" maxlength="60" required value="${esc(displayName(currentUser))}"></label><label class="field">PayPal email<input name="paypalEmail" type="email" required value="${esc(currentUser.email)}"></label></div>`;
  openC(
    existing ? "Edit marketplace listing" : "Create a marketplace listing",
    `<form id="listingForm" novalidate>
      ${payoutFields}
      <label class="field">Title<input name="title" maxlength="100" required value="${esc(existing?.title || "")}" placeholder="e.g. Custom beat production"></label>
      <label class="field">Category<select name="category">${CATEGORIES.map((c) => `<option${c === existing?.category ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
      <label class="field">Price (USD)<input name="price" inputmode="decimal" required value="${existing ? (existing.priceCents / 100).toFixed(2) : ""}" placeholder="50"></label>
      <label class="field">Description<textarea name="description" maxlength="1000" placeholder="What buyers get, turnaround time, how you'll deliver…">${esc(existing?.description || "")}</textarea></label>
      ${existing?.imageUrl ? `<img src="${esc(existing.imageUrl)}" alt="Current listing image" style="width:100px;height:100px;object-fit:cover;border-radius:10px;margin:6px 0">` : ""}
      <label class="field">Listing image<input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif"></label><p class="form-note">${existing ? "Choose a new image only if you want to replace the current one." : "Add a cover image for your listing (optional)."} JPG, PNG, WEBP or GIF; max 12 MB.</p>
      <label class="field">${existing?.previewUrl ? "Replace audio preview" : "Audio preview (optional)"}<input name="preview" type="file" accept=".mp3,.wav,audio/mpeg,audio/wav" aria-describedby="listingPreviewNote"></label>
      <p class="form-note" id="listingPreviewNote">Upload a short MP3 or WAV clip, up to 10 MB. Anyone can play it before buying, so upload a sample rather than your full track.</p>
      ${existing?.previewUrl ? '<label class="listing-preview-remove"><input name="removePreview" type="checkbox"> Remove current preview</label>' : ""}
      <p class="form-err" role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">${existing ? "Save changes" : "Publish listing"}</button></div>
    </form>`,
  );
  $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
  $("listingForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    setError(form, "");
    setBusy(form, true, existing ? "Saving…" : "Publishing…");
    try {
      const data = new FormData(form);
      const preview = data.get("preview");
      if (preview?.size > 10 * 1024 * 1024) return setError(form, "Audio previews must be 10 MB or smaller.");
      if (preview?.size) data.delete("removePreview");
      for (const field of ["image", "preview"]) if (!data.get(field)?.size) data.delete(field);
      const body = data.has("image") || data.has("preview") ? data : JSON.stringify(Object.fromEntries(data));
      await api(existing ? `/api/listings/${existing.id}` : "/api/listings", { method: existing ? "PUT" : "POST", body });
      closeC();
      notify(existing ? "Your listing was updated." : "Your listing is live.");
      await loadListings();
      await refreshAccount();
    } catch (err) {
      if (err.status === 401) {
        afterAuth = () => openListingForm(existing);
        return openAuth("login", "Your session expired. Log in again to continue.");
      }
      setError(form, err.message);
    } finally {
      setBusy(form, false);
    }
  });
}

function openSellerSetup() {
  if (!requireAccount("Create a free account to start selling on Nexus.", openSellerSetup)) return;
  openC(
    seller ? "Shop settings" : "Set up your shop",
    `<p class="form-note">Buyers pay you directly through PayPal. Use the email address of the PayPal account where you want to receive payments.</p><form id="sellerForm" novalidate>
      <label class="field">Shop name<input name="displayName" maxlength="60" required value="${esc(seller?.displayName || displayName(currentUser))}"></label>
      <label class="field">PayPal email<input name="paypalEmail" type="email" required value="${esc(seller?.paypalEmail || currentUser.email || "")}"></label>
      <p class="form-err" role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Save</button></div>
    </form>`,
  );
  $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
  $("sellerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    setError(form, "");
    setBusy(form, true, "Saving…");
    try {
      seller = await api("/api/seller", { method: "PUT", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      renderAccount();
      await Promise.all([loadShop(), loadListings()]);
      closeC();
      notify("Shop settings saved.");
    } catch (err) {
      if (err.status === 401) return openAuth("login", "Your session expired. Log in again to continue.");
      setError(form, err.message);
    } finally {
      setBusy(form, false);
    }
  });
}

async function loadShop() {
  if (!currentUser || !seller) return renderShop(null);
  const userId = currentUser.id;
  try {
    const shop = await api("/api/shop");
    if (currentUser?.id === userId) renderShop(shop);
  } catch {
    if (currentUser?.id === userId) renderShop(null);
  }
}

function renderShop(shop) {
  const panel = $("shopPanel");
  if (!panel) return;
  if (!shop || !shop.seller) {
    panel.innerHTML = "";
    return;
  }
  const items = shop.listings.length
    ? shop.listings
        .map(
          (l) => `<div class="shop-row"><span>${esc(l.title)}<small>${money(l.priceCents, l.currency)}</small></span><span style="display:flex;gap:6px"><button class="btn small ghost" data-edit="${l.id}">Edit</button><button class="btn small ghost" data-remove="${l.id}">Remove</button></span></div>`,
        )
        .join("")
    : `<p class="muted" style="font-size:12px">No active listings.</p>`;
  const sales = [
    ...shop.pending.map(
      (s) => `<div class="shop-row"><span>${esc(s.title)}<small>${esc(s.buyerName || "Buyer")} · processing</small></span><b>${money(s.amountCents)}</b></div>`,
    ),
    ...shop.sales.map(
      (s) => `<div class="shop-row"><span>${esc(s.title)}<small>${esc(s.buyerName || s.buyerEmail || "Buyer")}${s.completedAt ? " · " + esc(new Date(s.completedAt).toLocaleDateString()) : ""}</small></span><b class="ok">${money(s.amountCents, s.currency)}</b></div>`,
    ),
  ].join("");
  panel.innerHTML = `<div class="shop"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><div><h3>${esc(shop.seller.displayName)} · Your shop</h3><small class="muted">Payouts to ${esc(shop.seller.paypalEmail)}</small></div><button class="btn small ghost" id="shopSettings">Shop settings</button></div><div class="shop-cols"><div><h4>Your listings</h4>${items}</div><div><h4>Sales</h4>${sales || '<p class="muted" style="font-size:12px">No sales yet.</p>'}</div></div></div>`;
  $("shopSettings").addEventListener("click", () => openSellerSetup());
  panel.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const listing = shop.listings.find((item) => item.id === Number(b.dataset.edit));
      if (listing) openListingForm(listing);
    }),
  );
  panel.querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Remove this listing from the marketplace?")) return;
      b.disabled = true;
      try {
        await api(`/api/listings/${b.dataset.remove}`, { method: "DELETE" });
        notify("Listing removed.");
        await Promise.all([loadShop(), loadListings()]);
      } catch (err) {
        notify(err.message);
        b.disabled = false;
      }
    }),
  );
}

async function handleCheckoutReturn() {
  const params = new URLSearchParams(location.search);
  const state = params.get("checkout");
  if (!state) return;
  const orderId = params.get("token");
  history.replaceState(null, "", location.pathname + location.hash);
  window.go?.("market");
  if (state === "cancel") return notify("Checkout cancelled. You haven't been charged.");
  if (state !== "return" || !orderId) return;

  openC("Completing your purchase", `<div class="center"><div class="spinner"></div><p class="muted">Confirming your payment with PayPal…</p></div>`);
  try {
    const r = await api("/api/checkout/capture", { method: "POST", body: JSON.stringify({ orderId }) });
    const done = r.status === "completed";
    openC(
      done ? "Payment complete" : "Payment processing",
      `<div class="center"><div class="big-ico">${done ? "✓" : "⏳"}</div><p><b>${esc(r.title)}</b> from ${esc(r.sellerName)}</p><div class="price-lg">${money(r.amountCents, r.currency)}</div><p class="muted" style="font-size:13px">${done ? `PayPal will email your receipt. ${esc(r.sellerName)} will be in touch to deliver your order.` : "PayPal is still processing this payment. You'll get an email from PayPal once it clears."}</p><button class="btn" onclick="closeC()">Done</button></div>`,
    );
    loadShop();
  } catch (err) {
    openC("Payment not completed", `<div class="center"><div class="big-ico">!</div><p>${esc(err.message)}</p><button class="btn" onclick="closeC()">Close</button></div>`);
  }
}

// ---------- VIP vault ----------

let vip = null;
let vipManageData = null;
let vipFilter = "All";
const VIP_ICONS = { Beat: "♫", Plugin: "🎛️" };

async function loadVip() {
  try {
    vip = await api("/api/vip");
  } catch {
    vip = null;
  }
  vipManageData = null;
  if (vip?.isOwner) {
    try {
      vipManageData = await api("/api/vip/manage");
    } catch {
      /* owner stats are optional */
    }
  }
  renderVip();
  renderAccount();
}

function openVip() {
  window.go?.("profile");
  setTimeout(() => $("vipPanel")?.scrollIntoView({ behavior: "smooth", block: "start" }), 250);
}

function renderVip() {
  const panel = $("vipPanel");
  if (!panel) return;
  const marketUnlock = $("vipMarketUnlock");
  if (marketUnlock) {
    marketUnlock.onclick = null;
    marketUnlock.disabled = false;
    if (vip?.isOwner) {
      marketUnlock.textContent = "Manage VIP Vault";
      marketUnlock.onclick = openVip;
    } else if (vip?.isVip) {
      marketUnlock.textContent = "Open VIP Vault";
      marketUnlock.onclick = openVip;
    } else if (vip?.pending) {
      marketUnlock.textContent = "Payment processing…";
      marketUnlock.disabled = true;
    } else if (vip?.paypalReady) {
      marketUnlock.textContent = "Purchase now";
      marketUnlock.onclick = startVipCheckout;
    } else {
      marketUnlock.textContent = "VIP checkout unavailable";
      marketUnlock.disabled = true;
    }
  }
  if (!vip) {
    panel.innerHTML = `<div class="vip-in"><span class="vip-badge">◆ VIP VAULT</span><p class="muted">We couldn't load the VIP vault right now. <button class="linkish" id="vipRetry">Try again</button></p></div>`;
    $("vipRetry").addEventListener("click", loadVip);
    return;
  }
  const price = money(vip.priceCents, vip.currency);
  const beats = vip.items.filter((i) => i.kind === "Beat").length;
  const plugins = vip.items.filter((i) => i.kind === "Plugin").length;
  const unlocked = vip.isVip;

  let side;
  if (vip.isOwner) {
    side = `<div class="vip-price"><button class="btn gold" id="vipAdd">＋ Add plugin or beat</button></div>`;
  } else if (unlocked) {
    side = `<div class="vip-price"><span class="pill" style="border-color:#f3c96966;color:#fbe7b5">✓ VIP member${vip.vipSince ? " since " + esc(new Date(vip.vipSince).toLocaleDateString("en-US", { month: "short", year: "numeric" })) : ""}</span></div>`;
  } else {
    const btn = vip.pending
      ? `<button class="btn gold" disabled>Payment processing…</button>`
      : vip.paypalReady
        ? `<button class="btn gold" data-vip-purchase>Purchase now</button>`
        : `<button class="btn gold" disabled>Purchase now</button>`;
    side = `<div class="vip-price"><b>${price}</b><small>ONE-TIME · LIFETIME ACCESS</small><div style="margin-top:10px">${btn}</div>${!vip.paypalReady && !vip.pending ? '<p class="form-note" style="margin:8px 0 0">Checkout opens soon.</p>' : ""}</div>`;
  }

  const sub = vip.isOwner
    ? "You run this vault. Add your plugins and beats with their Google Drive links. Only paying VIP members can download them."
    : unlocked
      ? "You're in. Every plugin and beat in the vault is yours to download, including everything added later."
      : `Exclusive plugins and beats. Pay ${price} once and download everything in the vault, plus every new drop.`;

  const owner =
    vip.isOwner && vipManageData
      ? `<div class="vip-owner"><div class="vip-stat"><b>${vipManageData.memberCount}</b><small>VIP members</small></div><div class="vip-stat"><b>${money(vipManageData.revenueCents, vipManageData.currency)}</b><small>Total earned</small></div><div class="vip-stat"><b>${vip.items.length}</b><small>Items in vault</small></div></div>`
      : "";

  const shown = vip.items.filter((i) => vipFilter === "All" || i.kind === vipFilter);
  const rows = shown.length
    ? shown
        .map((i) => {
          const action = vip.isOwner
            ? `<button class="btn small ghost" data-vip-dl="${i.id}">Preview download</button><button class="btn small ghost" data-vip-rm="${i.id}">Remove</button><button class="btn small gold" data-vip-edit="${i.id}">Edit item</button>`
            : unlocked
              ? `<button class="btn small gold" data-vip-dl="${i.id}">⬇ Download</button>`
              : `<span class="vip-lock">🔒 VIP</span>`;
          return `<div class="vip-item" data-vip-item="${i.id}">${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="${esc(i.title)} cover" style="width:76px;height:76px;object-fit:cover;border-radius:10px;flex:0 0 76px">` : `<div class="vip-thumb${i.kind === "Plugin" ? " plugin" : ""}">${VIP_ICONS[i.kind] || "◆"}</div>`}<div class="meta"><strong>${esc(i.title)}</strong><p>${esc(i.kind)}${i.description ? " · " + esc(i.description) : ""}</p></div><div class="item-actions"><button class="btn small ghost" onclick="shareNexusItem('vault',${i.id})">↗ Share</button>${action}</div></div>`;
        })
        .join("")
    : `<p class="muted" style="font-size:13px;margin:10px 0">${vip.isOwner ? "Your vault is empty. Add your first plugin or beat." : vip.items.length ? "Nothing here in this category yet." : "The first drops are on the way. Check back soon."}</p>`;

  const filters = ["All", "Beat", "Plugin"]
    .map((f) => `<button type="button" class="${vipFilter === f ? "on" : ""}" data-vip-filter="${f}">${f === "All" ? `All (${vip.items.length})` : f === "Beat" ? `Beats (${beats})` : `Plugins (${plugins})`}</button>`)
    .join("");

  const members =
    vip.isOwner && vipManageData?.members.length
      ? `<details style="margin-top:12px"><summary class="muted" style="cursor:pointer;font-size:12px">Recent VIP members</summary>${vipManageData.members
          .map((m) => `<div class="shop-row"><span>${esc(m.email)}<small>${m.completedAt ? esc(new Date(m.completedAt).toLocaleDateString()) : ""}</small></span><b class="ok">${money(m.amountCents, vipManageData.currency)}</b></div>`)
          .join("")}</details>`
      : "";

  panel.innerHTML = `<div class="vip-in"><div class="vip-head"><div><span class="vip-badge">◆ VIP VAULT</span><h3>Plugins &amp; beats</h3><p class="vip-sub">${esc(sub)}</p></div>${side}</div>${
    !unlocked ? '<div class="vip-perks"><span>♫ Exclusive beats</span><span>🎛️ Production plugins</span><span>⬇ Instant downloads</span><span>✦ Future drops included</span></div>' : ""
  }${owner}<div class="vip-filter">${filters}</div><div>${rows}</div>${members}</div>`;

  panel.querySelectorAll("[data-vip-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      vipFilter = b.dataset.vipFilter;
      renderVip();
    }),
  );
  panel.querySelectorAll("[data-vip-dl]").forEach((b) => b.addEventListener("click", () => vipDownload(Number(b.dataset.vipDl), b)));
  panel.querySelectorAll("[data-vip-edit]").forEach((button) => button.addEventListener("click", () => {
    const item = vip.items.find((entry) => entry.id === Number(button.dataset.vipEdit));
    if (item) openVipItemForm(item);
  }));
  panel.querySelectorAll("[data-vip-rm]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Remove this item from the VIP vault?")) return;
      b.disabled = true;
      try {
        await api(`/api/vip/items/${b.dataset.vipRm}`, { method: "DELETE" });
        notify("Removed from the vault.");
        await loadVip();
      } catch (err) {
        notify(err.message);
        b.disabled = false;
      }
    }),
  );
  $("vipAdd")?.addEventListener("click", () => openVipItemForm());
  panel.querySelector("[data-vip-purchase]")?.addEventListener("click", startVipCheckout);
}

async function vipDownload(id, btn) {
  // Open the tab right away so popup blockers allow it, then point it at the file.
  const tab = window.open("", "_blank");
  btn.disabled = true;
  try {
    const { url } = await api(`/api/vip/items/${id}/download`);
    if (tab) tab.location.href = url;
    else window.location.href = url;
  } catch (err) {
    tab?.close();
    if (err.status === 401) openAuth("login", "Log in again to download your VIP files.");
    else notify(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function startVipCheckout() {
  if (!requireAccount("Create a free account, then unlock VIP to download every plugin and beat.", startVipCheckout)) return;
  if (vip?.isVip) return openVip();
  openC("Unlock VIP", `<div class="center"><div class="spinner"></div><p class="muted">Opening PayPal…</p></div>`);
  try {
    const { approveUrl } = await api("/api/vip/checkout", { method: "POST", body: "{}" });
    window.location.href = approveUrl;
  } catch (err) {
    if (err.status === 401) return openAuth("login", "Your session expired. Log in again to continue.");
    openC("Couldn't start checkout", `<div class="center"><div class="big-ico">!</div><p>${esc(err.message)}</p><button class="btn" onclick="closeC()">Close</button></div>`);
  }
}

function openVipItemForm(existing = null) {
  openC(
    existing ? "Edit VIP item" : "Add to the VIP vault",
    `<form id="vipForm" novalidate>
      <label class="field">Type<select name="kind"><option value="Beat">Beat</option><option value="Plugin"${existing?.kind === "Plugin" ? " selected" : ""}>Plugin</option></select></label>
      <label class="field">Name<input name="title" maxlength="100" required value="${esc(existing?.title)}" placeholder="e.g. Midnight Drill Pack Vol. 1"></label>
      <label class="field">Google Drive link<input name="downloadUrl" type="url" ${existing ? "" : "required"} placeholder="https://drive.google.com/file/d/…"></label>
      <p class="form-note">${existing ? "Leave the link blank to keep the current file." : 'In Google Drive, set General access to "Anyone with the link". Members only see this link after they pay.'}</p>
      <label class="field">Description<textarea name="description" maxlength="1000" placeholder="BPM, key, formats (VST3 / AU), what's included…">${esc(existing?.description)}</textarea></label>
      <label class="field">Cover artwork<input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif"></label><p class="form-note">${existing ? "Choose a new image only to replace the current cover." : "Add beat cover or plugin artwork (JPG, PNG, WEBP or GIF; max 12 MB)."}</p>
      <p class="form-err" role="alert"></p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn gold">${existing ? "Save changes" : "Add to vault"}</button></div>
    </form>`,
  );
  $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
  $("vipForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    setError(form, "");
    setBusy(form, true, existing ? "Saving…" : "Adding…");
    try {
      await api(existing ? `/api/vip/items/${existing.id}` : "/api/vip/items", { method: existing ? "PUT" : "POST", body: new FormData(form) });
      closeC();
      notify(existing ? "VIP item updated." : "Added to the VIP vault.");
      await loadVip();
    } catch (err) {
      if (err.status === 401) return openAuth("login", "Your session expired. Log in again to continue.");
      setError(form, err.message);
    } finally {
      setBusy(form, false);
    }
  });
}

async function handleVipReturn() {
  const params = new URLSearchParams(location.search);
  const state = params.get("vip");
  if (!state) return;
  const orderId = params.get("token");
  history.replaceState(null, "", location.pathname + location.hash);
  openVip();
  if (state === "cancel") return notify("VIP checkout cancelled. You haven't been charged.");
  if (state !== "return" || !orderId) return;

  openC("Unlocking VIP", `<div class="center"><div class="spinner"></div><p class="muted">Confirming your payment with PayPal…</p></div>`);
  try {
    const r = await api("/api/vip/capture", { method: "POST", body: JSON.stringify({ orderId }) });
    const done = r.status === "completed";
    await loadVip();
    openC(
      done ? "Welcome to VIP" : "Payment processing",
      `<div class="center"><div class="big-ico">${done ? "◆" : "⏳"}</div><p>${done ? "You now have lifetime access to every plugin and beat in the vault." : "PayPal is still processing your payment. Your downloads unlock as soon as it clears."}</p><button class="btn gold" onclick="closeC()">${done ? "Start downloading" : "OK"}</button></div>`,
    );
  } catch (err) {
    openC("Payment not completed", `<div class="center"><div class="big-ico">!</div><p>${esc(err.message)}</p><button class="btn" onclick="closeC()">Close</button></div>`);
  }
}


async function openSharedNexusItem(){
 const p=new URLSearchParams(location.search),t=p.get("nexus"),id=Number(p.get("id"));if(!t||!Number.isInteger(id)||id<1)return;
 if(t==="listing"){window.go?.("market");if(listingsCache.some(x=>x.id===id))openListing(id);else notify("This listing is no longer available.");}
 else if(t==="post"){window.go?.("feed");let n=document.querySelector('#feedPosts [data-post-id="'+id+'"]');if(!n){await loadPosts();n=document.querySelector('#feedPosts [data-post-id="'+id+'"]');}if(n)n.scrollIntoView({behavior:"smooth",block:"center"});else notify("This post may have been removed.");}
 else if(t==="vault"){window.go?.("profile");let n=document.querySelector('[data-vip-item="'+id+'"]');if(n)n.scrollIntoView({behavior:"smooth",block:"center"});else notify("This vault item may no longer be available.");}
}
async function shareNexusItem(type,id){const u=new URL(location.origin+location.pathname);u.searchParams.set('nexus',type);u.searchParams.set('id',String(id));const link=u.toString();if(navigator.share){try{await navigator.share({title:'NEXUS',url:link});return;}catch(e){if(e&&e.name==='AbortError')return;}}try{await navigator.clipboard.writeText(link);notify('Share link copied to clipboard.');}catch(e){window.prompt('Copy your NEXUS share link:',link);}}

// ---------- persistent community posts ----------
function postMarkup(p) {
  const initialsText = String(p.authorName || "Creator").split(/\s+/).map(x => x[0]).join("").slice(0,2).toUpperCase();
  let media = "";
  if (p.mediaUrl && p.mediaType?.startsWith("image/")) media = `<img src="${esc(p.mediaUrl)}" alt="" style="width:100%;max-height:520px;object-fit:contain;border-radius:12px;margin:8px 0;background:#090910">`;
  else if (p.mediaUrl && p.mediaType?.startsWith("video/")) media = `<video controls playsinline preload="metadata" src="${esc(p.mediaUrl)}" style="width:100%;max-height:520px;border-radius:12px;margin:8px 0;background:#090910"></video>`;
  else if (p.mediaUrl && p.mediaType?.startsWith("audio/")) {
    const title = String(p.mediaName || "").replace(/\.[a-z0-9]{2,5}$/i, "").trim() || "Audio track";
    media = `<div class="track-post">${trackPlayButton(p.mediaUrl, title, p.authorName || "Creator")}<strong>${esc(title)}</strong></div>`;
  }
  const when = p.createdAt ? new Date(p.createdAt).toLocaleString() : "Just now";
  return `<article class="post" data-post-id="${p.id}"><div class="post-head"><div class="avatar">${esc(initialsText)}</div><div class="meta"><strong>${esc(p.authorName)} <span class="tag">${esc(p.authorRole || "Creator")}</span></strong><small>${esc(when)}</small></div><button class="btn small ghost" onclick="shareNexusItem('post',${p.id})">↗ Share</button></div>${p.caption ? `<p style="white-space:pre-wrap">${esc(p.caption)}</p>` : ""}${media}</article>`;
}
async function loadPosts() {
  const feed = $("feedPosts");
  if (!feed) return;
  try {
    const posts = await api("/api/posts");
    feed.innerHTML = posts.length ? posts.map(postMarkup).join("") : '<div class="panel" style="padding:20px;text-align:center"><p class="muted">No community posts yet. Be the first to share something.</p></div>';
    refreshTrackButtons();
  } catch {
    feed.innerHTML = '<div class="panel" style="padding:20px"><p class="muted">Community posts could not be loaded. <button type="button" class="linkish" data-retry-posts>Try again</button></p></div>';
    feed.querySelector("[data-retry-posts]").addEventListener("click", loadPosts);
  }
  await loadMyPosts();
}
async function loadMyPosts() {
  const target = $("profilePosts");
  if (!target) return;
  if (!currentUser) { target.innerHTML = ""; return; }
  try {
    const posts = await api("/api/posts?mine=1");
    target.innerHTML = `<div class="section-head"><h2>Your posts</h2><button class="btn small" onclick="openPostComposer()">＋ New post</button></div>${posts.length ? posts.map(postMarkup).join("") : '<p class="muted">Your posts will appear here and in the community feed.</p>'}`;
    refreshTrackButtons();
  } catch (err) { target.innerHTML = '<p class="muted">Your posts could not be loaded.</p>'; }
}
function openPostComposer() {
  if (!currentUser) return openAuth("login", "Log in to share with the Nexus community.");
  openC("Create a community post", `<form id="postForm" novalidate>
    <label class="field">What's on your mind?<textarea name="caption" maxlength="2000" placeholder="Share a release, idea, collaboration request or update…"></textarea></label>
    <label class="field">Add media (photo, video or audio)<input name="media" type="file" accept="image/*,video/*,audio/*"></label>
    <p class="form-note">Photos, videos and audio are supported. Maximum file size: 100 MB.</p>
    <p class="form-err" role="alert"></p>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Publish post</button></div>
  </form>`);
  const form = $("postForm");
  form.querySelector("[data-close]").addEventListener("click", closeC);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = form.elements.media.files[0];
    if (file && file.size > 100 * 1024 * 1024) return setError(form, "That file is over the 100 MB limit.");
    setError(form, "");
    setBusy(form, true, "Publishing…");
    try {
      const body = new FormData(form);
      await api("/api/posts", { method: "POST", body });
      closeC();
      notify("Your post is live in the community feed.");
      await loadPosts();
    } catch (err) {
      if (err.status === 401) return openAuth("login", "Your session expired. Log in again to publish.");
      setError(form, err.message);
    } finally { setBusy(form, false); }
  });
}
Object.assign(window, { openPostComposer, shareNexusItem, searchAll, searchCreators, openCreatorProfile, openConversation, loadMessages, loadFriends });

// ---------- boot ----------

let pendingInviteToken = null;

Object.assign(window, { openAuth, openAccount, openProfileEditor, openListingForm, openVip, closeC });

$("memberSearch")?.addEventListener("submit", (event) => {
  event.preventDefault();
  $("search").value = $("memberQuery").value;
  searchCreators();
});
$("search")?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) searchAll();
});
document.querySelectorAll("[data-listing-scope]").forEach((button) => button.addEventListener("click", () => setListingScope(button.dataset.listingScope)));

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("cmodal").classList.contains("show")) closeC();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && currentUser && $("page-friends").classList.contains("active")) loadFriends();
});

onAuthChange((event, user) => {
  if (event === "logout") {
    if (currentUser) {
      currentUser = null;
      seller = null;
      renderAccount();
      renderShop(null);
      resetMarketplaceAccount();
      loadFriends();
      searchCreators();
      loadVip();
    }
  } else if (event === "login" || event === "user_updated") {
    if (user && (!currentUser || currentUser.id !== user.id)) {
      currentUser = user;
      refreshAccount().then(() => loadFriends()).then(() => searchCreators());
    }
  }
});

async function boot() {
  const page = new URLSearchParams(location.search).get("page");
  if (["market", "discover", "friends"].includes(page)) window.go?.(page);
  try {
    const result = await handleAuthCallback();
    if (result) {
      history.replaceState(null, "", location.pathname + location.search);
      if (result.type === "confirmation") {
        currentUser = result.user;
        notify(`Email confirmed. Welcome to Nexus, ${displayName(result.user)}!`);
      } else if (result.type === "recovery") {
        currentUser = result.user;
        openAuth("reset");
      } else if (result.type === "invite") {
        pendingInviteToken = result.token;
        openAuth("invite");
      } else if (result.type === "email_change") {
        currentUser = result.user;
        notify("Your email address was updated.");
      } else if (result.user) {
        currentUser = result.user;
        notify(`Welcome, ${displayName(result.user)}!`);
      }
    }
  } catch (err) {
    history.replaceState(null, "", location.pathname + location.search);
    notify(err instanceof AuthError ? "That link has expired or was already used. Please try again." : authMessage(err));
  }

  if (!currentUser) currentUser = await getUser();
  renderAccount();
  await Promise.all([refreshAccount(), loadListings(), loadPosts()]);
  await loadFriends();
  searchCreators();
  loadMessages();
  handleCheckoutReturn();
  handleVipReturn();
  openSharedNexusItem();
}

boot();
