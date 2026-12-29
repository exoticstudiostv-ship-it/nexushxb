import {
  AuthError,
  MissingIdentityError,
  acceptInvite,
  getUser,
  handleAuthCallback,
  login,
  logout,
  onAuthChange,
  oauthLogin,
  requestPasswordRecovery,
  signup,
  updateUser,
  getSettings,
} from "@netlify/identity";
import { setupTrackPlayer } from "./track-player.js";
import { clearSelectedVideo, getSelectedVideo, reconcileYouTubeSelection, setSelectedVideo } from "./selected-video.js";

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
let headerBalanceUserId = null;
let publicKitUserId = null;
let seller = null;
let paypalReady = false;
let listingsCache = [];
let listingsLoaded = false;
let listingScope = "all";
let listingRequest = 0;
let creatorSearchRequest = 0;
let friendsRequest = 0;
const refreshTrackButtons = setupTrackPlayer($("trackPlayer"));

function openC(title, html, variant = "default") {
  $("cmodal").classList.toggle("auth-modal", variant === "auth" || variant === "video");
  $("cmodal").classList.toggle("video-selector-modal", variant === "video");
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
  if (err?.status === 404 || /not found/i.test(err?.message || "")) {
    return "Google sign-in isn't available on this local preview. Enable Google in Netlify Identity for the deployed site.";
  }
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
  const signupTabs = `<div class="tabs"><span class="on" aria-current="page">Join Nexus</span><button type="button" data-mode="login">Log in</button></div>`;
  const noteHtml = note ? `<p class="form-note">${esc(note)}</p>` : "";
  const intro = mode === "signup"
    ? `<div class="auth-intro auth-signup-title"><h3>20 seconds and you’re in.</h3></div>`
    : `<div class="auth-intro"><p class="auth-kicker">NEXUS MEMBER ACCESS</p><h3>${mode === "login" ? "Welcome back." : mode === "forgot" ? "Get back to creating." : mode === "reset" ? "Choose a new password." : "Finish setting up."}</h3><p>${mode === "login" ? "Sign in to reconnect with your creative community." : mode === "forgot" ? "We’ll send you a secure password reset link." : "Your NEXUS account is almost ready."}</p></div>`;

  if (mode === "signup") {
    openC(
      "NEXUS",
      `<section class="auth-signup-welcome">
         ${intro}
         <p class="auth-next-label">Next, on Google</p>
         <div class="auth-benefits">
           <div><span class="auth-step-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"></circle><path d="M4 21v-2a8 8 0 0 1 16 0v2z"></path></svg></span><b>Pick your YouTube account</b><span class="auth-check" aria-hidden="true">✓</span></div>
           <div><span class="auth-step-icon auth-youtube-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="4"></rect><path d="m10 9 5 3-5 3z"></path></svg></span><b>Approve YouTube access next</b><span class="auth-check" aria-hidden="true">✓</span></div>
           <div><span class="auth-step-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"></circle><path d="M4 21v-2a8 8 0 0 1 16 0v2z"></path></svg></span><b>Set up your NEXUS profile</b><span class="auth-check" aria-hidden="true">✓</span></div>
         </div>
         <ul class="auth-assurances"><li><span class="auth-assurance-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg></span>We won’t post or change anything on YouTube</li><li><span class="auth-assurance-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20 12v9H4v-9M2 7h20v5H2zM12 21V7m0 0H8.5a2.5 2.5 0 1 1 2.2-3.7L12 7Zm0 0h3.5a2.5 2.5 0 1 0-2.2-3.7L12 7Z"></path></svg></span>Free to join, no card</li></ul>
         ${noteHtml}<p class="form-err" id="authOauthError" role="alert"></p><button type="button" class="auth-confirm-btn auth-google-btn" id="authGoogle"><span class="auth-google-mark" aria-hidden="true">G</span>Continue with Google</button>
         <p class="auth-login-prompt">Or continue with <button type="button" id="authContinue">email</button> · <button type="button" data-mode="login">Log in</button></p>
       </section>
       <section class="auth-signup-details" hidden>
       <div class="auth-intro"><p class="auth-kicker">CREATE YOUR ACCOUNT</p><h3>Let’s set up your profile.</h3><p>Use your email to join NEXUS.</p></div>
       <button type="button" class="auth-back" data-mode="signup">← Back</button>${signupTabs}${noteHtml}<form id="authForm" novalidate>
        <label class="field">Your name<input name="name" autocomplete="name" required maxlength="60" placeholder="How the community will see you"></label>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="zequelbeatz@gmail.com"></label>
        <label class="field">Password<input name="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters"></label>
        <label class="field">What do you create?<select name="role">${roleOptions()}</select></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Create account</button></div>
       </form></section>`,
      "auth",
    );
  } else if (mode === "login") {
    openC(
      "NEXUS",
      `<section class="auth-signup-welcome" hidden>
         <div class="auth-intro auth-signup-title"><h3>Welcome back.</h3></div>
         <p class="auth-next-label">Next, on Google</p>
         <div class="auth-benefits">
           <div><span class="auth-step-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"></circle><path d="M4 21v-2a8 8 0 0 1 16 0v2z"></path></svg></span><b>Pick your YouTube account</b><span class="auth-check" aria-hidden="true">✓</span></div>
           <div><span class="auth-step-icon auth-youtube-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="4"></rect><path d="m10 9 5 3-5 3z"></path></svg></span><b>Approve YouTube access next</b><span class="auth-check" aria-hidden="true">✓</span></div>
           <div><span class="auth-step-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"></circle><path d="M4 21v-2a8 8 0 0 1 16 0v2z"></path></svg></span><b>Return to your NEXUS profile</b><span class="auth-check" aria-hidden="true">✓</span></div>
         </div>
         <ul class="auth-assurances"><li><span class="auth-assurance-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg></span>We won’t post or change anything on YouTube</li><li><span class="auth-assurance-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20 12v9H4v-9M2 7h20v5H2zM12 21V7m0 0H8.5a2.5 2.5 0 1 1 2.2-3.7L12 7Zm0 0h3.5a2.5 2.5 0 1 0-2.2-3.7L12 7Z"></path></svg></span>Free to join, no card</li></ul>
         ${noteHtml}<p class="form-err" id="authOauthError" role="alert"></p><button type="button" class="auth-confirm-btn auth-google-btn" id="authGoogle"><span class="auth-google-mark" aria-hidden="true">G</span>Continue with Google</button>
         <p class="auth-login-prompt">Or continue with <button type="button" id="authContinue">email</button> · <button type="button" data-mode="signup">Join Nexus</button></p>
       </section>
       <section class="auth-login-details">
       <div class="auth-intro"><p class="auth-kicker">NEXUS MEMBER ACCESS</p><h3>Welcome back.</h3><p>Sign in to reconnect with your creative community.</p></div>
       <button type="button" class="auth-back" data-mode="login">← Back</button>${tabs}${noteHtml}<form id="authForm" novalidate>
        <button type="button" class="auth-confirm-btn auth-google-btn" id="authGoogleDetails"><span class="auth-google-mark" aria-hidden="true">G</span>Continue with Google</button>
        <p class="auth-login-prompt">Or sign in with email</p>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <label class="field">Password<input name="password" type="password" autocomplete="current-password" required></label>
        <p class="form-note"><button type="button" class="linkish" data-mode="forgot">Forgot your password?</button></p>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button><button type="submit" class="btn">Log in</button></div>
      </form></section>`,
      "auth",
    );
  } else if (mode === "forgot") {
    openC(
      "NEXUS",
      `${intro}<p class="form-note">Enter the email you joined with and we'll send you a link to choose a new password.</p><form id="authForm" novalidate>
        <label class="field">Email address<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="button" class="btn ghost" data-mode="login">Back to log in</button><button type="submit" class="btn">Send reset link</button></div>
      </form>`,
      "auth",
    );
  } else if (mode === "reset" || mode === "invite") {
    openC(
      "NEXUS",
      `${intro}<form id="authForm" novalidate>
        <label class="field">New password<input name="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters"></label>
        <p class="form-err" role="alert"></p>
        <div class="modal-actions"><button type="submit" class="btn">Save password</button></div>
      </form>`,
      "auth",
    );
  }

  const body = $("cBody");
  body.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => openAuth(b.dataset.mode, note)));
  body.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeC));
  body.querySelector("#authContinue")?.addEventListener("click", () => {
    body.querySelector(".auth-signup-welcome").hidden = true;
    const details = body.querySelector(".auth-signup-details") || body.querySelector(".auth-login-details");
    if (details) details.hidden = false;
    details?.querySelector("input")?.focus();
  });
  async function startGoogleLogin(errorId) {
    const error = body.querySelector(errorId);
    if (error) error.textContent = "";
    try {
      const settings = await getSettings();
      if (!settings.providers.google) {
        if (error) error.textContent = "Google sign-in isn't enabled for this NEXUS site yet.";
        return;
      }
      oauthLogin("google");
    } catch (err) {
      if (err instanceof AuthError && err.message === "Redirecting to OAuth provider") return;
      if (error) error.textContent = authMessage(err);
    }
  }
  body.querySelector("#authGoogle")?.addEventListener("click", () => startGoogleLogin("#authOauthError"));
  body.querySelector("#authGoogleDetails")?.addEventListener("click", () => startGoogleLogin(".auth-login-details .form-err"));
  $("authForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitAuth(mode, e.currentTarget);
  });
}

async function submitAuth(mode, form) {
  const f = Object.fromEntries(new FormData(form));
  const email = String(f.email || "").trim();
  const identifier = email;
  const password = String(f.password || "");
  setError(form, "");

  if ((mode === "signup" || mode === "forgot") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return setError(form, "Enter a valid email address.");
  }
  if (mode === "login" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier)) {
    return setError(form, "Enter your email address.");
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
          "NEXUS",
          `<div class="auth-intro"><p class="auth-kicker">ONE LAST STEP</p><h3>Check your inbox.</h3><p>We sent a confirmation link to <b>${esc(email)}</b>. Open it to activate your account and sign in.</p></div><button type="button" class="auth-confirm-btn" onclick="closeC()">Got it</button>`,
          "auth",
        );
      }
    } else if (mode === "login") {
      const user = await login(identifier, password);
      await finishLogin(user, `Welcome back, ${displayName(user)}!`);
    } else if (mode === "forgot") {
      await requestPasswordRecovery(email);
      openC(
        "NEXUS",
        `<div class="auth-intro"><p class="auth-kicker">PASSWORD RECOVERY</p><h3>Check your inbox.</h3><p>If an account exists for <b>${esc(email)}</b>, a reset link is on its way.</p></div><button type="button" class="auth-confirm-btn" onclick="closeC()">Got it</button>`,
        "auth",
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
  window.go?.("feed");
  await refreshAccount();
  await loadFriends();
  searchCreators();
  const next = afterAuth;
  afterAuth = null;
  if (next) next();
  syncYouTubeOnLogin();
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
    <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap"><button type="button" class="btn ghost" id="acctLogout">Log out</button><span style="display:flex;gap:8px"><button type="button" class="btn ghost" id="acctProfile">Media Kit</button><button type="button" class="btn" id="acctEdit">Edit profile</button></span></div>`,
  );
  $("acctLogout").addEventListener("click", doLogout);
  $("acctProfile").addEventListener("click", () => {
    closeC();
    window.go?.("media-kit");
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
  } catch (err) {
    notify(`Couldn't log out: ${authMessage(err)}`);
    return;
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
  if (!u) closeAccountMenu();
  const sharedKit = sharedMediaKitReference();
  document.body.classList.remove("auth-pending");
  document.body.classList.toggle("guest-mode", !u && !sharedKit);
  document.body.classList.toggle("member-mode", !!u && !sharedKit);
  document.body.classList.toggle("public-kit-mode", !!sharedKit);
  const join = $("joinBtn");
  const avatar = $("topAvatar");
  const accountName = $("topAccountName");
  const homeEyebrow = $("memberHomeEyebrow");
  const homeTitle = $("memberHomeTitle");
  const homeDescription = $("memberHomeDescription");
  if (homeEyebrow) homeEyebrow.textContent = u ? "WELCOME BACK TO NEXUS" : "A home for the creative community";
  if (homeTitle) homeTitle.textContent = u ? `Welcome back, ${displayName(u)}.` : "Your people. Your sound. Your next big thing.";
  if (homeDescription) homeDescription.textContent = u
    ? "Discover creator videos, meet your next collaborators, and keep your creative work moving."
    : "NEXUS brings artists, producers, DJs, creators and collaborators together in one place. Share what you're making and find the people who can help bring it to life.";
  if (join) join.style.display = u ? "none" : "";
  if (avatar) {
    avatar.textContent = u ? initials(u) : "N";
    avatar.title = u ? `${displayName(u)} · Account` : "Join or log in";
  }
  if (accountName) accountName.textContent = u ? displayName(u) : "Account";
  if ((u?.id || null) !== headerBalanceUserId) {
    headerBalanceUserId = u?.id || null;
    watchBalanceVersion++;
    $("topCreditAmount").textContent = u ? "…" : "—";
    $("topCredits").setAttribute("aria-label", u ? "Credit balance: loading" : "Log in to view credit balance");
    if (u) refreshWatchBalance(u.id);
  }
  document.querySelectorAll(".composer .avatar").forEach((a) => (a.textContent = u ? initials(u) : "N"));
  renderSelectedVideo();
  if ($("page-watch-earn")?.classList.contains("active") && watchAccountId !== (u?.id || null)) loadWatchEarn();
  if ($("page-youtube")?.classList.contains("active") && youtubeLibraryAccountId !== (u?.id || null)) loadYouTubeLibrary();
  if ($("page-my-earnings")?.classList.contains("active")) loadMyEarnings();
  if ($("page-campaign")?.classList.contains("active") && campaignAccountId !== (u?.id || null)) loadCampaigns();
  if (sharedKit && publicKitUserId && $("kitFriendControls")) renderKitFriendControls(publicKitUserId);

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

// ---------- member media kits ----------

function sharedMediaKitReference() {
  const handle = location.pathname.match(/^\/kit\/([^/]+)\/?$/);
  if (handle) return { value: handle[1], byHandle: true };
  const userId = new URLSearchParams(location.search).get("kit");
  return userId ? { value: userId, byHandle: false } : null;
}

function mediaKitShareUrl(userId, slug = "") {
  if (slug) return new URL(`/kit/${encodeURIComponent(slug)}`, location.origin).toString();
  const url = new URL("/", location.origin);
  url.searchParams.set("kit", userId);
  return url.toString();
}

function suggestedMediaKitSlug(user, kit) {
  const base = (user?.email?.split("@")[0] || kit.displayName || "")
    .toLowerCase().replace(/[^a-z0-9_-]+/g, "").replace(/^[-_]+|[-_]+$/g, "").slice(0, 30);
  return base.length >= 3 ? base : `creator${base}`.slice(0, 30);
}

function mediaKitPreviewMarkup(kit, owner = false, shareUrl = "") {
  const name = kit.displayName || "NEXUS creator";
  const initials = name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
  const niches = String(kit.niches || "").split(",").map((niche) => niche.trim()).filter(Boolean);
  const number = (value) => new Intl.NumberFormat("en-US").format(Number(value) || 0);
  const socialLinks = [
    ["YouTube", kit.youtubeUrl],
    ["Instagram", kit.instagramUrl],
    ["TikTok", kit.tiktokUrl],
  ].filter(([, url]) => url).map(([label, url]) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`).join("");
  return `<div class="kit-layout">
    <div class="kit-banner">
      <img class="kit-cover-image" data-kit-image-preview="cover" alt=""${kit.coverImageUrl ? ` src="${esc(kit.coverImageUrl)}"` : " hidden"}>
      <span class="kit-banner-brand">NEXUS</span><strong>Creator Media Kit</strong>
      ${owner ? `<label class="kit-image-edit kit-cover-edit"><input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-kit-image="cover"><span>Edit cover</span></label><p class="kit-image-status kit-cover-status" data-kit-image-status="cover" role="status"></p>` : ""}
    </div>
    <aside class="kit-profile">
      <div class="kit-avatar" aria-hidden="true"><span${kit.avatarImageUrl ? " hidden" : ""}>${esc(initials || "N")}</span><img data-kit-image-preview="avatar" alt=""${kit.avatarImageUrl ? ` src="${esc(kit.avatarImageUrl)}"` : " hidden"}></div>
      ${owner ? `<label class="kit-image-edit kit-avatar-edit"><input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-kit-image="avatar"><span>Edit photo</span></label><p class="kit-image-status" data-kit-image-status="avatar" role="status"></p>` : ""}
      <h1>${esc(name)}</h1>
      <p class="kit-role">${esc(kit.creativeRole || "Creator")}</p>
      <div class="kit-profile-stats"><span><span id="kitSubscribersSide">${number(kit.subscribers)}</span> subscribers</span><span>${number(kit.averageViews)} avg. views</span></div>
      ${niches.length ? `<div class="kit-tags">${niches.map((niche) => `<span>${esc(niche)}</span>`).join("")}</div>` : ""}
      ${kit.bio ? `<p class="kit-bio">${esc(kit.bio)}</p>` : ""}
      ${socialLinks ? `<div class="kit-socials">${socialLinks}</div>` : ""}
      ${owner ? `<button type="button" class="kit-share" id="copyMediaKit">${!kit.isPublic ? "Publish &amp; share" : kit.slug ? "Share Media Kit" : "Create link &amp; share"}</button>${kit.isPublic
        ? `<a class="kit-public-link" href="${esc(shareUrl)}" target="_blank" rel="noopener noreferrer">${esc(shareUrl)}</a>`
        : "<small>Publishing saves your edits and makes your kit and images visible to anyone with your link.</small>"}<p class="kit-share-error" role="alert"></p>` : ""}
      ${!owner ? '<div class="kit-friend-controls" id="kitFriendControls"></div>' : ""}
      <small>Powered by NEXUS</small>
    </aside>
    <div class="kit-main">
      <section class="kit-insights">
        <h2>Insights and Data</h2>
        ${kit.headline ? `<p class="kit-headline">${esc(kit.headline)}</p>` : ""}
        <div class="kit-stats">
          <div><span aria-hidden="true">♟</span><small>Subscribers</small><strong id="kitSubscribersMain">${number(kit.subscribers)}</strong></div>
          <div><span aria-hidden="true">♥</span><small>Engagement rate</small><strong>${(Number(kit.engagementRate) || 0).toFixed(2)}%</strong></div>
          <div><span aria-hidden="true">▶</span><small>Total YouTube videos</small><strong id="kitYouTubeCount">—</strong></div>
          <div><span aria-hidden="true">◉</span><small>Average views</small><strong>${number(kit.averageViews)}</strong></div>
        </div>
        <p class="kit-disclaimer">When connected, subscribers and video count come from YouTube. Other audience figures are creator-submitted and are not independently verified by NEXUS.</p>
        ${niches.length ? `<h3>Creative focus</h3><div class="kit-tags kit-tags-left">${niches.map((niche) => `<span>${esc(niche)}</span>`).join("")}</div>` : ""}
      </section>
    </div>
    <section class="kit-videos">
      <h2>YouTube videos</h2>
      <div id="kitYouTube"><p role="status">Loading YouTube videos…</p></div>
    </section>
  </div>`;
}

function renderMediaKit(kit) {
  const panel = $("mediaKitPanel");
  if (!panel) return;
  const ownerId = currentUser?.id;
  let shareUrl = currentUser ? mediaKitShareUrl(currentUser.id, kit.slug) : "";
  panel.innerHTML = `${mediaKitPreviewMarkup(kit, true, shareUrl)}
    <details class="panel media-kit-editor">
    <summary>Edit Media Kit</summary>
    <h2>Your creator page</h2>
    <p class="muted">Add the details you want brands and collaborators to see. Your media kit is saved to your member account.</p>
    <form id="mediaKitForm" novalidate>
      <div class="media-kit-form-grid">
        <label>Creator or channel name<input name="displayName" maxlength="60" required value="${esc(kit.displayName || "")}"></label>
        <label>Creative role<input name="creativeRole" maxlength="60" value="${esc(kit.creativeRole || "Creator")}"></label>
        <label>Media Kit link name<input name="slug" minlength="3" maxlength="30" required value="${esc(kit.slug || suggestedMediaKitSlug(currentUser, kit))}" autocomplete="off"><small>This name is public. Use 3–30 letters or numbers, with hyphens or underscores inside.</small></label>
        <label>Headline<input name="headline" maxlength="120" placeholder="What you make and who you make it for" value="${esc(kit.headline || "")}"></label>
        <label>Niches<input name="niches" maxlength="240" placeholder="Hip-hop, production, design" value="${esc(kit.niches || "")}"></label>
      </div>
      <label>About<textarea name="bio" maxlength="1000" placeholder="Introduce your work and the collaborations you're looking for.">${esc(kit.bio || "")}</textarea></label>
      <div class="media-kit-form-grid">
        <label>YouTube link<input name="youtubeUrl" type="url" maxlength="500" placeholder="https://youtube.com/@yourchannel" value="${esc(kit.youtubeUrl || "")}"></label>
        <label>Instagram link<input name="instagramUrl" type="url" maxlength="500" placeholder="https://instagram.com/yourname" value="${esc(kit.instagramUrl || "")}"></label>
        <label>TikTok link<input name="tiktokUrl" type="url" maxlength="500" placeholder="https://tiktok.com/@yourname" value="${esc(kit.tiktokUrl || "")}"></label>
        <label>Subscribers<input name="subscribers" type="number" min="0" max="1000000000" step="1" value="${Number(kit.subscribers) || 0}"></label>
        <label>Average views<input name="averageViews" type="number" min="0" max="1000000000" step="1" value="${Number(kit.averageViews) || 0}"></label>
        <label>Engagement rate (%)<input name="engagementRate" type="number" min="0" max="100" step="0.01" value="${Number(kit.engagementRate) || 0}"></label>
      </div>
      <p class="media-kit-disclaimer">Audience figures are creator-submitted and are not independently verified by NEXUS.</p>
      <label class="media-kit-publish"><input name="isPublic" type="checkbox"${kit.isPublic ? " checked" : ""}><span><b>Publish my media kit</b><br><small class="muted">Anyone with your link can view the public details above.</small></span></label>
      <p class="form-err" role="alert"></p>
      <div class="media-kit-form-actions"><button type="submit" class="btn">Save media kit</button></div>
    </form>
    <div class="media-kit-share">${kit.isPublic
      ? `<code>${esc(shareUrl)}</code><a class="btn small" href="${esc(shareUrl)}" target="_blank" rel="noopener noreferrer">Open my page</a>`
      : `<p class="muted">Publish your media kit to activate your personal share link.</p>`}
    </div>
    </details>`;

  const imageInputs = panel.querySelectorAll("[data-kit-image]");
  const form = $("mediaKitForm");
  const shareButton = $("copyMediaKit");
  imageInputs.forEach((input) => input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    const kind = input.dataset.kitImage;
    const status = panel.querySelector(`[data-kit-image-status="${kind}"]`);
    const submit = form.querySelector('button[type="submit"]');
    status.textContent = "Uploading image…";
    imageInputs.forEach((item) => { item.disabled = true; });
    submit.disabled = true;
    shareButton.disabled = true;
    try {
      const body = new FormData();
      body.append("image", file);
      const saved = await api(`/api/media-kit/me/image/${kind}`, { method: "POST", body });
      if (!panel.isConnected || currentUser?.id !== ownerId || !input.isConnected) return;
      const preview = panel.querySelector(`[data-kit-image-preview="${kind}"]`);
      preview.src = saved[`${kind}ImageUrl`];
      preview.hidden = false;
      if (kind === "avatar") preview.previousElementSibling.hidden = true;
      status.textContent = "Image saved.";
    } catch (err) {
      if (currentUser?.id === ownerId && input.isConnected) status.textContent = err.message;
    } finally {
      input.value = "";
      imageInputs.forEach((item) => { item.disabled = false; });
      submit.disabled = false;
      shareButton.disabled = false;
    }
  }));

  $("mediaKitForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    fields.isPublic = form.elements.isPublic.checked;
    setBusy(form, true, "Saving…");
    imageInputs.forEach((input) => { input.disabled = true; });
    shareButton.disabled = true;
    try {
      const saved = await api("/api/media-kit/me", { method: "PUT", body: JSON.stringify(fields) });
      renderMediaKit(saved);
      notify(saved.isPublic ? "Your public media kit is saved." : "Your media kit is saved privately.");
    } catch (err) {
      setError(form, err.message);
    } finally {
      setBusy(form, false);
      imageInputs.forEach((input) => { input.disabled = false; });
      shareButton.disabled = false;
    }
  });

  shareButton.addEventListener("click", async () => {
    if (!kit.isPublic || !kit.slug) {
      const fields = Object.fromEntries(new FormData(form));
      fields.isPublic = true;
      const error = panel.querySelector(".kit-share-error");
      error.textContent = "";
      shareButton.disabled = true;
      shareButton.textContent = "Publishing…";
      setBusy(form, true, "Saving…");
      imageInputs.forEach((input) => { input.disabled = true; });
      try {
        const saved = await api("/api/media-kit/me", { method: "PUT", body: JSON.stringify(fields) });
        if (currentUser?.id !== ownerId || !shareButton.isConnected) return;
        shareUrl = mediaKitShareUrl(ownerId, saved.slug);
        renderMediaKit(saved);
      } catch (err) {
        if (currentUser?.id === ownerId && shareButton.isConnected) error.textContent = err.message;
        return;
      } finally {
        shareButton.disabled = false;
        shareButton.textContent = kit.isPublic ? "Create link & share" : "Publish & share";
        setBusy(form, false);
        imageInputs.forEach((input) => { input.disabled = false; });
      }
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      notify("Media kit link copied.");
    } catch {
      window.prompt("Copy your NEXUS media kit link:", shareUrl);
    }
  });
  loadKitYouTube(true);
}

async function loadMediaKit() {
  if (!requireAccount("Join NEXUS or log in to build your media kit.", loadMediaKit)) return;
  const panel = $("mediaKitPanel");
  panel.innerHTML = '<p class="muted" role="status">Loading your media kit…</p>';
  try {
    const kit = await api("/api/media-kit/me");
    if (currentUser) renderMediaKit(kit);
  } catch (err) {
    panel.innerHTML = `<p class="form-err" role="alert">${esc(err.message)}</p><button class="btn small" id="retryMediaKit">Try again</button>`;
    $("retryMediaKit").addEventListener("click", loadMediaKit);
  }
}

function renderPublicMediaKit(kit) {
  publicKitUserId = kit.userId;
  $("publicKitContent").innerHTML = mediaKitPreviewMarkup(kit);
  renderKitFriendControls(kit.userId);
  loadKitYouTube(false, kit.userId);
}

async function renderKitFriendControls(recipientId) {
  const controls = $("kitFriendControls");
  if (!controls) return;
  const request = Symbol("kit-friend-request");
  controls.friendRequest = request;
  const userId = currentUser?.id;
  if (!userId) {
    controls.innerHTML = '<button type="button" class="btn small" data-kit-login>Log in to add friend</button>';
    controls.querySelector("[data-kit-login]").addEventListener("click", () => {
      afterAuth = () => renderKitFriendControls(recipientId);
      openAuth("login", "Log in to send a friend request.");
    });
    return;
  }
  if (userId === recipientId) {
    controls.innerHTML = '<a class="btn small" href="/?page=media-kit">Edit your Media Kit</a>';
    return;
  }
  controls.innerHTML = '<p>Loading friendship…</p>';
  try {
    const records = await api("/api/friends");
    if (!controls.isConnected || controls.friendRequest !== request || currentUser?.id !== userId) return;
    const friendship = records.find((record) => record.profile.userId === recipientId);
    const actions = friendship?.status === "accepted"
      ? '<span>Friends</span> <button type="button" class="btn small ghost" data-kit-action="remove">Remove friend</button>'
      : friendship?.status === "outgoing"
        ? '<button type="button" class="btn small ghost" data-kit-action="remove">Cancel request</button>'
        : friendship?.status === "incoming"
          ? '<button type="button" class="btn small" data-kit-action="accept">Accept request</button> <button type="button" class="btn small ghost" data-kit-action="remove">Decline</button>'
          : '<button type="button" class="btn small" data-kit-action="add">Add friend</button>';
    controls.innerHTML = `${actions}<p class="kit-friend-error" role="alert"></p>`;
    controls.querySelectorAll("[data-kit-action]").forEach((button) => button.addEventListener("click", async () => {
      controls.querySelectorAll("button").forEach((item) => { item.disabled = true; });
      try {
        const action = button.dataset.kitAction;
        if (action === "add") await api("/api/friends", { method: "POST", body: JSON.stringify({ recipientId }) });
        else await api(`/api/friends/${friendship.id}`, { method: action === "accept" ? "PUT" : "DELETE" });
        if (currentUser?.id !== userId || !controls.isConnected || controls.friendRequest !== request) return;
        await Promise.all([renderKitFriendControls(recipientId), loadFriends()]);
      } catch (err) {
        if (currentUser?.id !== userId || !controls.isConnected || controls.friendRequest !== request) return;
        controls.querySelector(".kit-friend-error").textContent = err.message;
        controls.querySelectorAll("button").forEach((item) => { item.disabled = false; });
      }
    }));
  } catch (err) {
    if (!controls.isConnected || controls.friendRequest !== request || currentUser?.id !== userId) return;
    controls.innerHTML = `<p class="kit-friend-error" role="alert">${esc(err.message)}</p><button type="button" class="btn small" data-kit-retry>Try again</button>`;
    controls.querySelector("[data-kit-retry]").addEventListener("click", () => renderKitFriendControls(recipientId));
  }
}

async function connectYouTube() {
  const result = await api("/api/youtube/connect", { method: "POST" });
  const url = new URL(result.url);
  if (url.protocol !== "https:" || url.hostname !== "accounts.google.com") throw new Error("Invalid Google connection URL.");
  location.assign(url.href);
}

async function syncYouTubeOnLogin() {
  const userId = currentUser?.id;
  if (!userId) return;
  const key = `nexus-youtube-attempt:${userId}`;
  if (sessionStorage.getItem(key)) return;
  sessionStorage.setItem(key, "1");
  try {
    const status = await api("/api/youtube/status");
    if (currentUser?.id !== userId) return;
    if (!status.connected) {
      if (getSelectedVideo(userId)?.provider === "youtube") {
        clearSelectedVideo(userId);
        renderSelectedVideo();
      }
      notify("Connect your YouTube channel from your Media Kit.");
    } else await syncYouTubeLibrary();
  } catch (err) {
    notify(`YouTube sync: ${err.message} Open Media Kit to retry.`);
  }
}

async function syncYouTubeLibrary() {
  const userId = currentUser?.id;
  if (!userId) throw new Error("Please log in to sync YouTube.");
  let pageToken = "";
  let firstVideo = null;
  const publicVideoIds = new Set();
  const seenPages = new Set();
  do {
    if (currentUser?.id !== userId) throw new Error("The signed-in account changed.");
    const data = await api("/api/youtube/sync", { method: "POST", body: JSON.stringify({ pageToken }) });
    if (!Array.isArray(data.publicVideoIds)) throw new Error("YouTube returned an unexpected video list.");
    data.publicVideoIds.forEach((id) => publicVideoIds.add(id));
    if (!firstVideo && data.firstPublicVideo) firstVideo = data.firstPublicVideo;
    pageToken = data.nextPageToken || "";
    if (pageToken && seenPages.has(pageToken)) throw new Error("YouTube returned a repeated page.");
    if (pageToken) seenPages.add(pageToken);
  } while (pageToken);
  if (currentUser?.id === userId && reconcileYouTubeSelection(userId, firstVideo, publicVideoIds)) {
    renderSelectedVideo();
  }
  if (currentUser?.id === userId && $("page-watch-earn")?.classList.contains("active")) loadWatchEarn();
}

async function loadKitYouTube(owner, userId = "") {
  const container = $("kitYouTube");
  if (!container) return;
  const loadId = Symbol("youtube-load");
  container.youtubeLoadId = loadId;
  const endpoint = owner ? "/api/youtube/me/videos" : `/api/youtube/public/${encodeURIComponent(userId)}/videos`;
  let pageToken = "";
  const seenPages = new Set();
  const seenVideos = new Set();
  try {
    do {
      const data = await api(endpoint + (pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ""));
      if (!container.isConnected || container.youtubeLoadId !== loadId) return;
      if (!data.connected) {
        container.innerHTML = owner
          ? '<p>Connect your own YouTube channel. Choose the Google account and channel you want to use, even if its email differs from your NEXUS login. Only public videos appear on your shared Media Kit.</p><button class="btn small" type="button" data-connect-youtube>Connect YouTube</button>'
          : "<p>This creator has not connected YouTube.</p>";
        container.querySelector("[data-connect-youtube]")?.addEventListener("click", async (event) => {
          event.currentTarget.disabled = true;
          try { await connectYouTube(); }
          catch (err) { event.currentTarget.disabled = false; container.insertAdjacentHTML("beforeend", `<p role="alert">${esc(err.message)}</p>`); }
        });
        return;
      }
      if (!pageToken) {
        const count = $("kitYouTubeCount");
        if (count && data.channel.videoCount !== null) count.textContent = new Intl.NumberFormat("en-US").format(Number(data.channel.videoCount));
        const subscribers = data.channel.subscribers === null ? "—" : new Intl.NumberFormat("en-US").format(Number(data.channel.subscribers));
        if ($("kitSubscribersSide")) $("kitSubscribersSide").textContent = subscribers;
        if ($("kitSubscribersMain")) $("kitSubscribersMain").textContent = subscribers;
        container.innerHTML = `<p>${esc(data.channel.title)}${owner ? " · Private and unlisted videos are visible only to you." : ""}</p>
          ${owner ? '<p>Wrong channel? Reconnect and choose the Google account and channel you want to use.</p><div class="kit-youtube-actions"><button class="btn small ghost" type="button" data-reconnect-youtube>Reconnect</button><button class="btn small ghost" type="button" data-disconnect-youtube>Disconnect</button></div>' : ""}
          <div class="kit-video-grid"></div><p data-youtube-status role="status">Loading videos…</p>`;
        container.querySelector("[data-reconnect-youtube]")?.addEventListener("click", async (event) => {
          event.currentTarget.disabled = true;
          try { await connectYouTube(); }
          catch (err) { event.currentTarget.disabled = false; container.querySelector("[data-youtube-status]").textContent = err.message; }
        });
        container.querySelector("[data-disconnect-youtube]")?.addEventListener("click", async (event) => {
          if (!window.confirm("Remove your saved YouTube connection? You can also revoke access in your Google Account.")) return;
          event.currentTarget.disabled = true;
          try {
            const userId = currentUser.id;
            await api("/api/youtube/connection", { method: "DELETE" });
            if (getSelectedVideo(userId)?.provider === "youtube") clearSelectedVideo(userId);
            if (currentUser?.id !== userId) return;
            renderSelectedVideo();
            sessionStorage.setItem(`nexus-youtube-attempt:${userId}`, "1");
            loadKitYouTube(true);
          } catch (err) { event.currentTarget.disabled = false; container.querySelector("[data-youtube-status]").textContent = err.message; }
        });
      }
      const grid = container.querySelector(".kit-video-grid");
      for (const video of data.videos) {
        if (seenVideos.has(video.id) || !/^[a-zA-Z0-9_-]{11}$/.test(video.id)) continue;
        seenVideos.add(video.id);
        const card = document.createElement("article");
        card.className = "kit-video";
        card.innerHTML = `<button type="button" class="kit-video-play" aria-label="Play ${esc(video.title)}"><img src="https://i.ytimg.com/vi/${video.id}/hqdefault.jpg" alt="" loading="lazy"><span aria-hidden="true">▶</span></button><strong>${esc(video.title)}</strong>${owner && video.privacy !== "public" ? `<small>${esc(video.privacy)} · Only you can see this here</small>` : ""}<a href="https://www.youtube.com/watch?v=${video.id}" target="_blank" rel="noopener noreferrer">Open on YouTube</a>`;
        card.querySelector("button").addEventListener("click", (event) => {
          const frame = document.createElement("iframe");
          frame.src = `https://www.youtube-nocookie.com/embed/${video.id}?autoplay=1`;
          frame.title = video.title;
          frame.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
          frame.allowFullscreen = true;
          event.currentTarget.replaceWith(frame);
        });
        grid.append(card);
      }
      pageToken = data.nextPageToken || "";
      if (pageToken && seenPages.has(pageToken)) throw new Error("YouTube returned a repeated page. Please try again.");
      if (pageToken) seenPages.add(pageToken);
      container.querySelector("[data-youtube-status]").textContent = pageToken ? `Loading videos (${seenVideos.size} found)…` : (seenVideos.size ? `${seenVideos.size} videos` : "No videos to show.");
    } while (pageToken);
  } catch (err) {
    if (!container.isConnected || container.youtubeLoadId !== loadId) return;
    container.innerHTML = `<p role="alert">${esc(err.message)}</p><button type="button" class="btn small" data-retry-youtube>Try again</button>${owner ? ' <button type="button" class="btn small ghost" data-connect-youtube>Reconnect YouTube</button>' : ""}`;
    container.querySelector("[data-retry-youtube]").addEventListener("click", () => loadKitYouTube(owner, userId));
    container.querySelector("[data-connect-youtube]")?.addEventListener("click", async (event) => {
      event.currentTarget.disabled = true;
      try { await connectYouTube(); }
      catch (error) { event.currentTarget.disabled = false; container.querySelector("[role=alert]").textContent = error.message; }
    });
  }
}

async function loadPublicMediaKit(userId, byHandle = false) {
  const content = $("publicKitContent");
  if (!userId || userId.length > 200) {
    content.innerHTML = "<p>This media kit link is invalid.</p>";
    return;
  }
  try {
    const path = byHandle ? `/api/media-kit/by-handle/${encodeURIComponent(userId)}` : `/api/media-kit/${encodeURIComponent(userId)}`;
    renderPublicMediaKit(await api(path));
  } catch (err) {
    content.innerHTML = `<p>${esc(err.status === 404 ? "This media kit is private or could not be found." : err.message)}</p><p><a href="/">Visit NEXUS</a></p>`;
  }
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
    const { profile, listings, friendship, hasPublicMediaKit } = await api(`/api/creators/${encodeURIComponent(id)}`);
    const own = profile.userId === currentUser?.id;
    const friendAction = friendship?.status === "accepted" ? '<span class="pill">✓ Friends</span>'
      : friendship?.status === "outgoing" ? '<span class="pill">Request sent</span>'
      : friendship?.status === "incoming" ? '<button class="btn ghost" id="reviewFriend">Review request</button>'
      : '<button class="btn ghost" id="addFriend">＋ Add friend</button>';
    const items = listings.map((listing) => `<div class="market-item"><div class="meta"><strong>${esc(listing.title)}</strong><p>${esc(listing.category)}</p><b>${money(listing.priceCents, listing.currency)}</b></div><div class="item-actions">${listingPreviewButton(listing)}<button class="btn small" data-profile-listing="${listing.id}">${own ? "Edit listing" : "Purchase now"}</button></div></div>`).join("");
    const kitLink = own
      ? '<button class="btn small" id="profileOwnKit">Open my Media Kit</button>'
      : hasPublicMediaKit
        ? `<a class="btn small" href="${esc(mediaKitShareUrl(id))}" target="_blank" rel="noopener noreferrer">Open Media Kit</a>`
        : "";
    openC(profile.displayName, `<div class="post-head"><div class="avatar">${esc(profile.displayName.slice(0, 2).toUpperCase())}</div><div class="meta"><strong>${esc(profile.displayName)}</strong><small>${esc(profile.creativeRole)}</small></div></div><p>${esc(profile.bio || "No bio added yet.")}</p><div class="creator-actions item-actions">${kitLink}${own ? "" : `${friendAction}<button class="btn" id="profileMessage">Message</button>`}</div><h3>Marketplace</h3>${items || '<p class="muted">No marketplace listings yet.</p>'}<div class="modal-actions"><button class="btn ghost" data-close>Close</button></div>`);
    $("cBody").querySelector("[data-close]").addEventListener("click", closeC);
    $("profileOwnKit")?.addEventListener("click", () => { closeC(); window.go?.("media-kit"); });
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

async function openCreditPurchase() {
  if (!requireAccount("Log in to purchase credits for your account.", openCreditPurchase)) return;
  const userId = currentUser.id;
  openC("Buy credits", `<div class="center"><h3>30 credits for $5 USD</h3><p class="muted">Pay securely with Stripe. Credits are added after your payment is confirmed.</p><button type="button" class="btn" id="buyCreditsCard" disabled>Checking Stripe checkout…</button><p class="form-err" id="creditCheckoutStatus" role="status"></p><div id="creditPurchaseHistory"><p class="muted">Checking previous payments…</p></div></div>`);
  const container = $("creditPurchaseHistory");
  const cardButton = $("buyCreditsCard");
  const checkoutStatus = $("creditCheckoutStatus");
  cardButton.addEventListener("click", async () => {
    cardButton.disabled = true;
    cardButton.textContent = "Opening Stripe…";
    try {
      const { checkoutUrl } = await api("/api/stripe-credit-purchases/checkout", { method: "POST", body: "{}" });
      if (currentUser?.id !== userId || !cardButton.isConnected) return;
      window.location.href = checkoutUrl;
    } catch (err) {
      if (currentUser?.id !== userId || !cardButton.isConnected) return;
      cardButton.disabled = false;
      cardButton.textContent = "Pay by card";
      checkoutStatus.textContent = err.message;
    }
  });
  try {
    const account = await api("/api/me");
    if (currentUser?.id !== userId || !cardButton.isConnected) return;
    cardButton.textContent = "Pay by card";
    cardButton.disabled = !account.stripeCreditsReady;
    checkoutStatus.textContent = account.stripeCreditsReady ? "" : "Stripe checkout isn't connected yet.";
  } catch (err) {
    if (currentUser?.id !== userId || !cardButton.isConnected) return;
    cardButton.textContent = "Card checkout unavailable";
    checkoutStatus.textContent = `Could not check checkout: ${err.message}`;
  }
  try {
    const purchases = await api("/api/credit-purchases");
    if (currentUser?.id !== userId || !container.isConnected) return;
    container.innerHTML = purchases.length
      ? `<p class="muted">Already approved a PayPal payment? Check it here.</p>${purchases.map((purchase) =>
        `<p><button type="button" class="btn small ghost" data-credit-order="${esc(purchase.orderId)}">Check ${purchase.status === "pending" ? "processing" : "previous"} payment · ${esc(new Date(purchase.createdAt).toLocaleDateString())}</button></p>`).join("")}`
      : "";
    container.querySelectorAll("[data-credit-order]").forEach((button) => button.addEventListener("click", () => confirmCreditPurchase(button.dataset.creditOrder)));
  } catch (err) {
    if (currentUser?.id === userId && container.isConnected) container.innerHTML = `<p class="form-err" role="alert">Could not load previous payments: ${esc(err.message)}</p>`;
  }
}

async function confirmCreditPurchase(orderId) {
  if (!requireAccount("Log in to the account that started this payment.", () => confirmCreditPurchase(orderId))) return;
  const userId = currentUser.id;
  openC("Checking payment", `<div class="center"><div class="spinner"></div><p class="muted">Confirming your payment with PayPal…</p></div>`);
  try {
    const result = await api("/api/credit-purchases/capture", { method: "POST", body: JSON.stringify({ orderId }) });
    if (currentUser?.id !== userId) return;
    const done = result.status === "completed";
    if (done && sessionStorage.getItem("nexus-credit-return") === orderId) sessionStorage.removeItem("nexus-credit-return");
    showWatchBalance(result.quarters);
    openC(done ? "Payment confirmed" : "Payment processing", `<div class="center"><p>${done
      ? "Your balance includes the 30 credits from this purchase."
      : "PayPal is still processing this payment. No credits have been added yet; use Promote to check it again."}</p><button type="button" class="btn" onclick="closeC()">Done</button></div>`);
  } catch (err) {
    if (currentUser?.id !== userId) return;
    openC("Payment not confirmed", `<div class="center"><p>${esc(err.message)}</p><p class="muted">Use Promote to check a previous payment again, or contact support.</p><button type="button" class="btn" onclick="closeC()">Close</button></div>`);
  }
}

function handleCreditReturn() {
  const url = new URL(location.href);
  const stripeState = url.searchParams.get("stripeCredits");
  if (stripeState) {
    url.searchParams.delete("stripeCredits");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    notify(stripeState === "cancel"
      ? "Checkout cancelled. No credits were added."
      : "Stripe is processing your payment. Credits will appear after confirmation.");
  }
  const state = url.searchParams.get("credits");
  if (state) {
    const orderId = url.searchParams.get("token");
    url.searchParams.delete("credits");
    url.searchParams.delete("token");
    url.searchParams.delete("PayerID");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (state === "cancel") {
      notify("Checkout cancelled. No credits were added.");
      return;
    }
    if (state !== "return" || !orderId || !/^[a-z0-9-]{5,64}$/i.test(orderId)) {
      notify("PayPal did not return a valid payment. Use Promote to check previous payments.");
      return;
    }
    sessionStorage.setItem("nexus-credit-return", orderId);
  }
  const pendingOrder = sessionStorage.getItem("nexus-credit-return");
  if (pendingOrder) confirmCreditPurchase(pendingOrder);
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
 else if(t==="post"){window.go?.("community");let n=document.querySelector('#feedPosts [data-post-id="'+id+'"]');if(!n){await loadPosts();n=document.querySelector('#feedPosts [data-post-id="'+id+'"]');}if(n)n.scrollIntoView({behavior:"smooth",block:"center"});else notify("This post may have been removed.");}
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

let watchVideos = [];
let watchCursor = null;
let watchSeed = null;
let watchIndex = 0;
let watchRequest = 0;
let watchAdvancing = false;
let watchAccountId = null;
let watchBalanceVersion = 0;
let lastWatchVideoId = null;
let watchWaitingForDifferentVideo = false;
const watchSessions = new Map();
let watchTimer = null;

function showWatchBalance(quarters) {
  const points = `${(quarters / 4).toFixed(2)} points`;
  $("topCreditAmount").textContent = (quarters / 4).toFixed(2);
  $("topCredits").setAttribute("aria-label", `Credit balance: ${points}`);
  $("watchBalance").textContent = `Credit balance: ${points}`;
  $("earningsCredits").textContent = points;
  campaignQuarters = quarters;
  renderCampaignControls();
}

function loadMyEarnings() {
  if (!currentUser) {
    $("earningsCredits").textContent = "Log in to view your credits.";
    $("watchBalance").textContent = "Log in to view your credit balance.";
    return;
  }
  $("earningsCredits").textContent = "Loading…";
  $("watchBalance").textContent = "Loading credit balance…";
  refreshWatchBalance(currentUser.id);
}

async function refreshWatchBalance(userId) {
  const version = ++watchBalanceVersion;
  try {
    const result = await api("/api/watch-rewards");
    if (version === watchBalanceVersion && currentUser?.id === userId) showWatchBalance(result.quarters);
  } catch {
    if (version === watchBalanceVersion && currentUser?.id === userId) {
      $("watchBalance").textContent = "Credit balance could not be loaded.";
      $("earningsCredits").textContent = "Credits could not be loaded.";
      $("topCreditAmount").textContent = "—";
      $("topCredits").setAttribute("aria-label", "Credit balance could not be loaded");
    }
  }
}

function updateWatchSessions() {
  const cards = $("watchEarnPosts")?.querySelectorAll("[data-watch-key]") || [];
  cards.forEach((card) => {
    const session = watchSessions.get(card.dataset.watchKey);
    const status = card.querySelector(".watch-session");
    if (!session || session.userId !== currentUser?.id) { status.innerHTML = ""; return; }
    if (session.completed) {
      status.textContent = "Points already earned for this video.";
    } else if (session.pending) {
      status.textContent = "Starting your timer…";
    } else {
      const seconds = Math.max(0, Math.ceil((session.readyAt - Date.now()) / 1000));
      if (seconds) {
        status.textContent = `Return here in ${seconds} seconds to answer the question.`;
      } else if (!status.querySelector("button")) {
        status.innerHTML = `<p>Do you want more from this channel?</p><div class="watch-answer"><button type="button" data-answer="yes">Yes</button><button type="button" data-answer="no">No</button></div><p class="watch-answer-error" role="alert"></p>`;
        status.querySelectorAll("[data-answer]").forEach((button) => button.addEventListener("click", async () => {
          const request = watchRequest;
          const index = watchIndex;
          status.querySelectorAll("button").forEach((item) => { item.disabled = true; });
          try {
            const result = await api(`/api/watch-rewards/${card.dataset.watchKey}/complete`, {
              method: "POST", body: JSON.stringify({ wantsMore: button.dataset.answer === "yes" }),
            });
            if (session.userId !== currentUser?.id) return;
            session.completed = true;
            watchBalanceVersion++;
            showWatchBalance(result.quarters);
            refreshWatchBalance(session.userId);
            updateWatchSessions();
            notify(result.awarded ? "You earned 0.25 Nexus points." : "Points were already earned for this video.");
            if (request === watchRequest && index === watchIndex && card.isConnected &&
                $("page-watch-earn")?.classList.contains("active")) {
              await advanceWatchVideos();
            }
          } catch (error) {
            status.querySelector(".watch-answer-error").textContent = error.message;
            status.querySelectorAll("button").forEach((item) => { item.disabled = false; });
          }
        }));
      }
    }
  });
}

function renderWatchVideos() {
  const target = $("watchEarnPosts");
  const skip = $("watchSkip");
  $("watchError").textContent = "";
  skip.disabled = watchVideos.length <= 1 && !watchCursor;
  if (!watchVideos.length) {
    target.innerHTML = `<p class="watch-message">${watchWaitingForDifferentVideo ? "No different videos are available yet. Check back later." : watchCursor ? "No videos on this page. Select Skip to keep looking." : "No public videos from other channels are available yet."}</p>`;
    return;
  }
  const visibleVideos = watchVideos.slice(watchIndex, watchIndex + 2);
  lastWatchVideoId = visibleVideos.at(-1)?.id || lastWatchVideoId;
  if (lastWatchVideoId && currentUser?.id) localStorage.setItem(`nexusLastWatchVideo:${currentUser.id}`, lastWatchVideoId);
  target.innerHTML = `<div class="watch-videos">${visibleVideos.map((video) => {
    const title = video.caption || video.mediaName || "Community video";
    const youtube = video.provider === "youtube" && /^[a-zA-Z0-9_-]{11}$/.test(video.id);
    const postId = !youtube && Number.isSafeInteger(video.id) && video.id > 0 ? video.id : null;
    if (!youtube && !postId) return "";
    const url = youtube ? `https://www.youtube.com/watch?v=${video.id}` : `/api/posts/${postId}/media`;
    const key = youtube ? `youtube/${video.id}` : `post/${postId}`;
    const authorName = esc(youtube ? video.channelName || "YouTube channel" : video.authorName || "Creator");
    const author = youtube
      ? /^[a-zA-Z0-9_-]{1,200}$/.test(video.channelId || "")
        ? `<a class="watch-author" href="https://www.youtube.com/channel/${encodeURIComponent(video.channelId)}" target="_blank" rel="noopener noreferrer">${authorName}</a>`
        : authorName
      : video.authorId && video.authorId === currentUser?.id
      ? `<button type="button" class="watch-author" data-watch-own-kit>${authorName}</button>`
      : video.authorHasPublicKit && video.authorId
      ? `<a class="watch-author" href="${esc(mediaKitShareUrl(video.authorId))}" target="_blank" rel="noopener noreferrer">${authorName}</a>`
      : video.authorHasProfile && video.authorId
        ? `<button type="button" class="watch-author" data-watch-profile="${esc(video.authorId)}">${authorName}</button>`
        : authorName;
    return `<article class="watch-video" data-watch-key="${key}">
      <a class="watch-youtube-preview watch-open" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(title)} in a new tab">
        ${youtube ? `<img src="https://i.ytimg.com/vi/${video.id}/hqdefault.jpg" alt="" loading="lazy">` : `<video muted playsinline preload="metadata" src="${url}"></video>`}<span aria-hidden="true">▶</span>
      </a>
      <div class="watch-video-details"><strong>${esc(title)}</strong><small>${youtube ? "Channel" : "Shared by"} ${author}</small>
        <small>${youtube ? "YouTube video" : "Nexus-hosted video"} · 0.25 points once</small>
        <a class="watch-play watch-open" href="${url}" target="_blank" rel="noopener noreferrer">▶ Watch in a new tab</a>
        <div class="watch-session" aria-live="polite"></div><p class="watch-video-error" role="alert"></p>
      </div>
    </article>`;
  }).join("")}</div>${visibleVideos.length === 1 && !watchCursor ? '<p class="watch-message">No second video is available in this shuffle.</p>' : ""}`;
  target.querySelectorAll("[data-watch-profile]").forEach((button) => button.addEventListener("click", () => openCreatorProfile(button.dataset.watchProfile)));
  target.querySelectorAll("[data-watch-own-kit]").forEach((button) => button.addEventListener("click", () => window.go?.("media-kit")));
  target.querySelectorAll("[data-watch-key]").forEach((card) => {
    const error = card.querySelector(".watch-video-error");
    card.querySelectorAll(".watch-open").forEach((link) => link.addEventListener("click", async (event) => {
      event.preventDefault();
      error.textContent = "";
      if (!currentUser) {
        openAuth("login", "Log in to earn Nexus points.");
        return;
      }
      const videoWindow = window.open("", "_blank");
      if (!videoWindow) {
        error.textContent = "Your browser blocked the video tab. Allow pop-ups and try again.";
        return;
      }
      try {
        videoWindow.opener = null;
        const [provider, videoId] = card.dataset.watchKey.split("/");
        videoWindow.location.replace(`/watch-video.html?provider=${encodeURIComponent(provider)}&id=${encodeURIComponent(videoId)}`);
      } catch {
        videoWindow.close();
        error.textContent = "The video tab could not be opened. Please try again.";
        return;
      }
      const id = card.dataset.watchKey;
      const userId = currentUser.id;
      const balanceVersion = watchBalanceVersion;
      if (watchSessions.get(id)?.pending) return;
      watchSessions.set(id, { userId, pending: true });
      updateWatchSessions();
      try {
        const result = await api(`/api/watch-rewards/${id}/start`, { method: "POST" });
        if (currentUser?.id !== userId) return;
        watchSessions.set(id, { userId, completed: result.completed, readyAt: Date.now() + result.remainingSeconds * 1000 });
        if (balanceVersion === watchBalanceVersion) showWatchBalance(result.quarters);
        updateWatchSessions();
      } catch (err) {
        if (currentUser?.id === userId) {
          watchSessions.delete(id);
          updateWatchSessions();
          error.textContent = err.message;
        }
      }
    }));
  });
  updateWatchSessions();
  if (!watchTimer) watchTimer = setInterval(updateWatchSessions, 1000);
}

async function fetchWatchVideos(after, seed, library = false) {
  const params = seed == null ? "" : `?seed=${encodeURIComponent(seed)}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
  const data = await api(`/api/youtube/${library ? "library" : "watch-videos"}${params}`);
  if (!Array.isArray(data?.videos) || !data.videos.every((video) => video.provider === "youtube" && /^[a-zA-Z0-9_-]{11}$/.test(video.id)) ||
      !Number.isInteger(data.seed) || !(data.nextCursor === null || typeof data.nextCursor === "string")) {
    throw new Error("The video list returned an unexpected response.");
  }
  return data;
}

let youtubeLibraryRequest = 0;
let youtubeLibraryCursor = null;
let youtubeLibrarySeed = null;
let youtubeLibraryAccountId = null;
const youtubeLibraryIds = new Set();

async function loadYouTubeLibrary(append = false) {
  const target = $("youtubeLibrary");
  const status = $("youtubeLibraryStatus");
  const more = $("youtubeLibraryMore");
  const userId = currentUser?.id || null;
  const request = ++youtubeLibraryRequest;
  delete more.dataset.retry;
  if (!append) {
    target.innerHTML = "";
    youtubeLibraryIds.clear();
    youtubeLibraryCursor = null;
    youtubeLibrarySeed = null;
    youtubeLibraryAccountId = userId;
  }
  more.hidden = true;
  if (!userId) {
    status.textContent = "Log in to explore member videos.";
    return;
  }
  status.textContent = "Loading member videos…";
  try {
    const data = await fetchWatchVideos(append ? youtubeLibraryCursor : null, append ? youtubeLibrarySeed : null, true);
    if (request !== youtubeLibraryRequest || currentUser?.id !== userId) return;
    if (append && data.nextCursor && data.nextCursor === youtubeLibraryCursor) throw new Error("The video list returned a repeated page.");
    youtubeLibraryCursor = data.nextCursor;
    youtubeLibrarySeed = data.seed;
    for (const video of data.videos) {
      if (youtubeLibraryIds.has(video.id)) continue;
      youtubeLibraryIds.add(video.id);
      const card = document.createElement("article");
      card.className = "youtube-library-card";
      card.innerHTML = `<a href="https://www.youtube.com/watch?v=${video.id}" target="_blank" rel="noopener noreferrer"><img src="https://i.ytimg.com/vi/${video.id}/hqdefault.jpg" alt="" loading="lazy"><div><strong>${esc(video.caption || "YouTube video")}</strong><small>${esc(video.channelName || "YouTube channel")}</small></div></a>`;
      target.append(card);
    }
    status.textContent = youtubeLibraryIds.size ? "" : youtubeLibraryCursor
      ? "No public videos on this page. Load more to keep looking."
      : "No public member videos are available yet.";
    more.hidden = !youtubeLibraryCursor;
    more.textContent = "Load more";
  } catch (err) {
    if (request !== youtubeLibraryRequest || currentUser?.id !== userId) return;
    status.textContent = `Could not load member videos: ${err.message}`;
    more.hidden = false;
    more.textContent = "Try again";
    more.dataset.retry = append ? "more" : "first";
  }
}

$("youtubeLibraryMore").addEventListener("click", () => {
  const append = $("youtubeLibraryMore").dataset.retry !== "first";
  delete $("youtubeLibraryMore").dataset.retry;
  loadYouTubeLibrary(append);
});

async function fillWatchVideos(index, request, userId) {
  const seenCursors = new Set();
  while (watchVideos.length - index < 2 && watchCursor) {
    if (seenCursors.has(watchCursor)) throw new Error("The video list returned a repeated page.");
    seenCursors.add(watchCursor);
    const data = await fetchWatchVideos(watchCursor, watchSeed);
    if (request !== watchRequest || currentUser?.id !== userId) return false;
    watchCursor = data.nextCursor;
    const seenVideos = new Set(watchVideos.map((video) => video.id));
    for (const video of data.videos) {
      if (!seenVideos.has(video.id)) {
        watchVideos.push(video);
        seenVideos.add(video.id);
      }
    }
  }
  return true;
}

async function loadWatchEarn() {
  const target = $("watchEarnPosts");
  if (!target) return;
  const request = ++watchRequest;
  const userId = currentUser?.id || null;
  if (watchAccountId !== userId) lastWatchVideoId = userId ? localStorage.getItem(`nexusLastWatchVideo:${userId}`) : null;
  watchAccountId = userId;
  $("watchSkip").disabled = true;
  $("watchError").textContent = "";
  if (!userId) {
    $("watchBalance").textContent = "Log in to earn Nexus points.";
    target.innerHTML = '<p class="watch-message">Log in to see videos from other channels.</p>';
    return;
  }
  refreshWatchBalance(userId);
  target.innerHTML = '<p class="watch-message" role="status">Loading creator videos…</p>';
  try {
    const data = await fetchWatchVideos();
    if (request !== watchRequest || currentUser?.id !== userId) return;
    watchVideos = [...new Map(data.videos.map((video) => [video.id, video])).values()];
    watchCursor = data.nextCursor;
    watchSeed = data.seed;
    watchIndex = 0;
    watchWaitingForDifferentVideo = false;
    if (!await fillWatchVideos(watchIndex, request, userId)) return;
    if (watchVideos[0]?.id === lastWatchVideoId) {
      const previous = watchVideos.shift();
      if (!await fillWatchVideos(0, request, userId)) return;
      if (watchVideos.length) watchVideos.splice(1, 0, previous);
      else watchWaitingForDifferentVideo = true;
    }
    renderWatchVideos();
  } catch {
    if (request !== watchRequest) return;
    target.innerHTML = '<p class="watch-message">Creator videos could not be loaded. <button type="button" class="linkish" data-retry-watch>Try again</button></p>';
    target.querySelector("[data-retry-watch]").addEventListener("click", loadWatchEarn);
  }
}

async function advanceWatchVideos() {
  if (watchAdvancing) return;
  watchAdvancing = true;
  const request = watchRequest;
  const userId = currentUser?.id;
  $("watchSkip").disabled = true;
  $("watchError").textContent = "";
  try {
    const nextIndex = watchIndex + 2;
    if (nextIndex < watchVideos.length || watchCursor) {
      if (!await fillWatchVideos(nextIndex, request, userId)) return;
      if (nextIndex >= watchVideos.length) {
        await loadWatchEarn();
        return;
      }
      watchIndex = nextIndex;
    } else {
      await loadWatchEarn();
      return;
    }
    renderWatchVideos();
  } catch {
    if (request !== watchRequest) return;
    $("watchError").textContent = "More videos could not be loaded. Try Skip again.";
    $("watchSkip").disabled = false;
  } finally {
    watchAdvancing = false;
  }
}

$("watchSkip")?.addEventListener("click", advanceWatchVideos);

let campaignAccountId = null;
let campaignQuarters = null;
let campaignList = [];
let campaignRequest = 0;
let campaignBusy = false;
let campaignMessage = "";
let campaignRefreshInFlight = false;

function campaignSelection() {
  const costCredits = Number(document.querySelector('input[name="campaign-watches"]:checked')?.value);
  const video = getSelectedVideo(currentUser?.id);
  return { costCredits, videoId: video?.provider === "youtube" ? video.videoId : "" };
}

function campaignRequestKey(userId, videoId, costCredits) {
  return `nexusCampaignRequest:${userId}:${videoId}:${costCredits}`;
}

function renderCampaignControls() {
  const start = $("campaignStart");
  if (!start) return;
  const { costCredits, videoId } = campaignSelection();
  const pending = currentUser && videoId && localStorage.getItem(campaignRequestKey(currentUser.id, videoId, costCredits));
  const validVideo = /^[a-zA-Z0-9_-]{11}$/.test(videoId || "");
  const enough = Number.isInteger(campaignQuarters) && campaignQuarters >= costCredits * 4;
  const active = campaignList.some((campaign) => campaign.status === "active");
  $("campaignWatchCount").textContent = costCredits === 30 ? "30" : "20";
  $("campaignBalance").textContent = Number.isInteger(campaignQuarters) ? `Balance: ${(campaignQuarters / 4).toFixed(2)} credits` : "Credit balance unavailable";
  start.textContent = pending ? "Retry campaign request" : `Start campaign · ${costCredits} credits`;
  start.disabled = campaignBusy || !currentUser || campaignAccountId !== currentUser.id || !validVideo || (!enough && !pending) || (active && !pending);
  $("campaignStatus").textContent = campaignMessage || (!currentUser ? "Log in to start a campaign."
    : campaignAccountId !== currentUser.id ? "Loading campaigns…"
    : active && !pending ? "Finish or cancel your active campaign before starting another."
    : !validVideo ? "Choose a public video from your connected YouTube channel."
    : !enough && !pending ? `You need ${costCredits} credits for this package.` : "You will confirm before credits are spent.");
}

function renderCampaignHistory() {
  const target = $("campaignHistory");
  if (!target) return;
  target.innerHTML = campaignList.length ? campaignList.map((campaign) => `
    <div class="campaign-history-row">
      <strong>${esc(campaign.videoTitle)}</strong>
      <p>${campaign.deliveredWatches} / ${campaign.targetWatches} watches · ${esc(campaign.status)}</p>
      ${campaign.status === "cancelled" ? `<p>Refunded ${(campaign.refundedQuarters / 4).toFixed(2)} credits.</p>` : ""}
      ${campaign.status === "active" ? `<button type="button" data-cancel-campaign="${campaign.id}">Cancel campaign</button>` : ""}
    </div>`).join("") : "<p>No campaigns yet.</p>";
  target.querySelectorAll("[data-cancel-campaign]").forEach((button) => button.addEventListener("click", () => cancelCampaign(Number(button.dataset.cancelCampaign))));
}

async function loadCampaigns() {
  const request = ++campaignRequest;
  const userId = currentUser?.id || null;
  campaignAccountId = null;
  campaignQuarters = null;
  campaignList = [];
  campaignMessage = userId ? "Loading campaigns…" : "";
  renderCampaignControls();
  renderCampaignHistory();
  if (!userId) return;
  try {
    const data = await api("/api/watch-campaigns");
    if (request !== campaignRequest || currentUser?.id !== userId) return;
    campaignAccountId = userId;
    campaignList = data.campaigns;
    campaignMessage = "";
    watchBalanceVersion++;
    showWatchBalance(data.quarters);
    renderCampaignHistory();
  } catch (error) {
    if (request !== campaignRequest || currentUser?.id !== userId) return;
    campaignMessage = `Campaigns could not be loaded: ${error.message}`;
    $("campaignHistory").textContent = "Campaigns could not be loaded. Reopen this page to retry.";
    renderCampaignControls();
  }
}

async function refreshActiveCampaign() {
  const userId = currentUser?.id;
  if (!userId || campaignAccountId !== userId || campaignBusy || campaignRefreshInFlight ||
      document.hidden || !$("page-campaign")?.classList.contains("active") ||
      !campaignList.some((campaign) => campaign.status === "active")) return;
  const request = campaignRequest;
  campaignRefreshInFlight = true;
  try {
    const data = await api("/api/watch-campaigns");
    if (request !== campaignRequest || currentUser?.id !== userId || campaignBusy) return;
    campaignList = data.campaigns;
    if (campaignMessage.startsWith("Campaign progress could not be refreshed:")) campaignMessage = "";
    watchBalanceVersion++;
    showWatchBalance(data.quarters);
    renderCampaignHistory();
  } catch (error) {
    if (request === campaignRequest && currentUser?.id === userId && !campaignBusy) {
      campaignMessage = `Campaign progress could not be refreshed: ${error.message}`;
      renderCampaignControls();
    }
  } finally {
    campaignRefreshInFlight = false;
  }
}

setInterval(refreshActiveCampaign, 10_000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshActiveCampaign();
});

async function startCampaign() {
  const userId = currentUser?.id;
  const { costCredits, videoId } = campaignSelection();
  if (!userId || campaignBusy || $("campaignStart").disabled) return;
  const target = costCredits === 30 ? 30 : 20;
  if (!window.confirm(`Spend ${costCredits} credits for ${target} eligible watches? This video will receive VIP priority.`)) return;
  const key = campaignRequestKey(userId, videoId, costCredits);
  let requestId = localStorage.getItem(key);
  if (!requestId) {
    requestId = crypto.randomUUID();
    localStorage.setItem(key, requestId);
  }
  campaignBusy = true;
  campaignMessage = "Starting campaign…";
  renderCampaignControls();
  try {
    await api("/api/watch-campaigns", { method: "POST", body: JSON.stringify({ videoId, costCredits, requestId }) });
    localStorage.removeItem(key);
    if (currentUser?.id !== userId) return;
    await loadCampaigns();
    notify("Campaign started.");
  } catch (error) {
    if (currentUser?.id === userId) campaignMessage = `${error.message} Retry this request to avoid a duplicate charge.`;
  } finally {
    campaignBusy = false;
    renderCampaignControls();
  }
}

async function cancelCampaign(id) {
  const userId = currentUser?.id;
  const campaign = campaignList.find((item) => item.id === id && item.status === "active");
  if (!userId || !campaign || campaignBusy) return;
  const refund = (campaign.targetWatches - campaign.deliveredWatches) * campaign.costQuarters / campaign.targetWatches / 4;
  if (!window.confirm(`Cancel this campaign? Based on current progress, up to ${refund.toFixed(2)} credits will be refunded for undelivered watches.`)) return;
  campaignBusy = true;
  campaignMessage = "Cancelling campaign…";
  renderCampaignControls();
  try {
    await api(`/api/watch-campaigns/${id}/cancel`, { method: "POST", body: "{}" });
    if (currentUser?.id !== userId) return;
    await loadCampaigns();
    notify("Campaign cancelled.");
  } catch (error) {
    if (currentUser?.id === userId) campaignMessage = error.message;
  } finally {
    campaignBusy = false;
    renderCampaignControls();
  }
}

$("campaignStart")?.addEventListener("click", startCampaign);
document.querySelectorAll('input[name="campaign-watches"]').forEach((input) => input.addEventListener("change", () => {
  campaignMessage = "";
  renderCampaignControls();
}));

function renderSelectedVideo() {
    const preview = $("homeVideoPreview");
    const title = $("homeVideoTitle");
    const views = $("homeVideoViews");
    const age = $("homeVideoAge");
    if (!preview || !title || !views || !age) return;
    const saved = getSelectedVideo(currentUser?.id);
    renderCampaignControls();
    const youtubeId = saved?.provider === "youtube" && /^[a-zA-Z0-9_-]{11}$/.test(saved.videoId) ? saved.videoId : "";
    const selected = !!(youtubeId || saved?.url);
    const image = youtubeId ? `<img src="https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg" alt="">` : "";
    const campaignPreview = $("campaignVideoPreview");
    const featuredPlayer = $("campaignFeaturedPlayer");
    const featuredTitle = $("campaignFeaturedTitle");
    const featuredChange = $("campaignFeaturedChange");
    const featuredFallback = $("campaignFeaturedFallback");
    if (campaignPreview) {
      campaignPreview.innerHTML = selected
        ? image || `<video muted preload="metadata" playsinline src="${esc(saved.url)}"></video>`
        : "▶";
    }
    if (featuredTitle) featuredTitle.textContent = selected ? saved.title || "Your selected video" : "No video selected";
    if (featuredChange) featuredChange.textContent = selected ? "Change video" : "Choose video";
    if (featuredFallback) {
      featuredFallback.hidden = !youtubeId;
      featuredFallback.innerHTML = youtubeId ? `<a href="https://www.youtube.com/watch?v=${youtubeId}" target="_blank" rel="noopener noreferrer">Open on YouTube</a>` : "";
    }
    if (featuredPlayer) {
      featuredPlayer.innerHTML = selected
        ? `<button type="button" aria-label="Play selected video">${image || `<video muted preload="metadata" playsinline src="${esc(saved.url)}"></video>`}<span class="campaign-featured-play" aria-hidden="true">▶</span></button>`
        : '<div class="campaign-featured-empty">Choose a video to preview</div>';
      featuredPlayer.querySelector("button")?.addEventListener("click", () => {
        const media = document.createElement(youtubeId ? "iframe" : "video");
        if (youtubeId) {
          media.src = `https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1`;
          media.title = saved.title || "Selected YouTube video";
          media.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
          media.allowFullscreen = true;
        } else {
          media.src = saved.url;
          media.controls = true;
          media.autoplay = true;
          media.playsInline = true;
        }
        featuredPlayer.replaceChildren(media);
      });
    }
    if (!selected) {
      preview.className = "home-video-preview";
      preview.innerHTML = '<span class="home-video-play" aria-hidden="true">▶</span>';
      title.textContent = "Choose a video to feature";
      views.textContent = "No video selected";
      age.textContent = "Connect YouTube or share a video";
      return;
    }
    preview.className = "home-video-preview";
    preview.innerHTML = `${image || `<video muted preload="metadata" playsinline src="${esc(saved.url)}"></video>`}<span class="home-video-play" aria-hidden="true">▶</span>`;
    title.textContent = saved.title || "Your newest video";
    views.textContent = "Selected video";
    age.textContent = youtubeId ? "From YouTube" : "From your posts";
  }

function stopCampaignVideo() {
  if ($("campaignFeaturedPlayer")?.querySelector("iframe, video[controls]")) renderSelectedVideo();
}

async function openVideoSelector() {
    if (!currentUser) return openAuth("login", "Log in to choose one of your videos.");
    const userId = currentUser.id;
    openC("Choose a video", '<div class="center"><div class="spinner"></div><p class="muted">Loading your videos…</p></div>', "auth");
    try {
      const posts = (await api("/api/posts?mine=1")).filter((post) => post.mediaUrl && post.mediaType?.startsWith("video/"));
      const youtube = [];
      let pageToken = "";
      const seenPages = new Set();
      do {
        const page = await api(`/api/youtube/me/videos${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ""}`);
        youtube.push(...page.videos.filter((video) => video.privacy === "public" && /^[a-zA-Z0-9_-]{11}$/.test(video.id)));
        pageToken = page.nextPageToken || "";
        if (pageToken && seenPages.has(pageToken)) throw new Error("YouTube returned a repeated page.");
        if (pageToken) seenPages.add(pageToken);
      } while (pageToken);
      if (currentUser?.id !== userId) throw new Error("The signed-in account changed. Please try again.");
      const videos = [
        ...youtube.map((video) => ({ provider: "youtube", id: video.id, title: video.title, createdAt: video.publishedAt })),
        ...posts.map((post) => ({ provider: "post", id: String(post.id), title: post.mediaName || post.caption || "Community video", createdAt: post.createdAt, url: post.mediaUrl })),
      ];
      if (!videos.length) {
        openC(
          "Choose a video",
          '<div class="video-selector-empty"><b>No public videos are available yet.</b><p class="muted">Connect YouTube in Media Kit or share a video post first.</p><button type="button" class="btn" onclick="closeC();go(\'media-kit\')">Open Media Kit</button></div>',
          "auth",
        );
        return;
      }
      openC(
        "Choose a video",
        `<div class="video-selector">${videos.map((video, index) => {
          const thumb = video.provider === "youtube" ? `<img src="https://i.ytimg.com/vi/${video.id}/hqdefault.jpg" alt="" loading="lazy">` : `<video muted preload="metadata" src="${esc(video.url)}"></video>`;
          return `<button type="button" data-video-index="${index}"><span class="video-selector-thumbnail">${thumb}</span><span class="meta"><strong>${esc(video.title)}</strong><small>${esc(video.provider === "youtube" ? "YouTube" : "Shared video")}</small></span><span class="video-selector-choice">Choose video →</span></button>`;
        }).join("")}</div>`,
        "video",
      );
      $("cBody").querySelectorAll("[data-video-index]").forEach((button) => button.addEventListener("click", () => {
        if (currentUser?.id !== userId) {
          closeC();
          notify("The signed-in account changed. Please choose a video again.");
          return;
        }
        const video = videos[Number(button.dataset.videoIndex)];
        if (!video) return;
        setSelectedVideo(userId, {
          provider: video.provider,
          ...(video.provider === "youtube" ? { videoId: video.id } : { url: video.url }),
          title: video.title,
        });
        renderSelectedVideo();
        closeC();
        notify("Video updated.");
      }));
    } catch (err) {
      openC(
        "Choose a video",
        `<div class="video-selector-empty"><b>Your videos could not be loaded.</b><p class="muted">${esc(err.message)}</p><button type="button" class="btn" onclick="closeC()">Close</button></div>`,
        "auth",
      );
    }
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
Object.assign(window, { openPostComposer, openVideoSelector, stopCampaignVideo, shareNexusItem, searchAll, searchCreators, openCreatorProfile, openConversation, loadMessages, loadFriends, loadMediaKit, loadWatchEarn, loadYouTubeLibrary, loadMyEarnings, loadCampaigns });

// ---------- boot ----------

let pendingInviteToken = null;

Object.assign(window, { openAuth, openAccount, openProfileEditor, openListingForm, openVip, openCreditPurchase, closeC });

function closeAccountMenu() {
  $("accountDropdown").hidden = true;
  $("accountMenuToggle").setAttribute("aria-expanded", "false");
}

$("accountMenuToggle").addEventListener("click", () => {
  if (!currentUser) return openAuth("login");
  const menu = $("accountDropdown");
  menu.hidden = !menu.hidden;
  $("accountMenuToggle").setAttribute("aria-expanded", String(!menu.hidden));
});
$("accountMenuProfile").addEventListener("click", () => {
  closeAccountMenu();
  window.go("media-kit");
});
$("accountMenuCredits").addEventListener("click", () => {
  closeAccountMenu();
  openCreditPurchase();
});
$("accountMenuLogout").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  closeAccountMenu();
  try {
    await doLogout();
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("click", (event) => {
  if (!$("accountMenu").contains(event.target)) closeAccountMenu();
});
document.addEventListener("focusin", (event) => {
  if (!$("accountMenu").contains(event.target)) closeAccountMenu();
});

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
  if (e.key !== "Escape") return;
  if (!$("accountDropdown").hidden) {
    closeAccountMenu();
    $("accountMenuToggle").focus();
  } else if ($("cmodal").classList.contains("show")) closeC();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && currentUser && $("page-friends").classList.contains("active")) loadFriends();
});

try {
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
        if ($("page-my-earnings")?.classList.contains("active")) loadMyEarnings();
        refreshAccount().then(() => loadFriends()).then(() => searchCreators());
        if (event === "login") syncYouTubeOnLogin();
      }
    }
  });
} catch (err) {
  if (!(err instanceof MissingIdentityError)) throw err;
}

async function boot() {
  let page = new URLSearchParams(location.search).get("page");
  const sharedKit = sharedMediaKitReference();
  const youtubeResult = new URLSearchParams(location.search).get("youtube");
  let callbackErrorNotice = "";
  try {
    const callbackParams = new URLSearchParams(location.hash.slice(1));
    const callbackError = callbackParams.get("error");
    if (callbackError) {
      history.replaceState(null, "", location.pathname + location.search);
      callbackErrorNotice = callbackParams.get("error_description") || `Google sign-in failed (${callbackError}). Please try again.`;
    }
    const result = callbackError ? null : await handleAuthCallback();
    if (result) {
      history.replaceState(null, "", location.pathname + location.search);
      if (result.type === "oauth" || result.type === "confirmation") {
        window.go?.("feed");
        page = null;
      }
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

  if (!currentUser) {
    try {
      currentUser = await getUser();
    } catch (err) {
      if (!(err instanceof MissingIdentityError)) throw err;
    }
  }
  renderSelectedVideo();
  renderAccount();
  if (youtubeResult) {
    const url = new URL(location.href);
    url.searchParams.delete("youtube");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (youtubeResult === "connected") {
      notify("YouTube connected. Your videos are loading.");
      if (currentUser) syncYouTubeLibrary().catch((err) => notify(`YouTube sync: ${err.message}`));
    }
    else if (youtubeResult === "denied") notify("YouTube access was not approved. Connect it from Media Kit when you’re ready.");
    else if (youtubeResult === "no-channel") notify("No YouTube channel was found for that Google account.");
    else notify("YouTube could not be connected. Please try again from Media Kit.");
  }
  if (callbackErrorNotice && !currentUser) openAuth("login", callbackErrorNotice);
  if (sharedKit) {
    await loadPublicMediaKit(sharedKit.value, sharedKit.byHandle);
    return;
  }
  if (currentUser && !youtubeResult) syncYouTubeOnLogin();
  if (page) window.go?.(page, false);
  await Promise.all([refreshAccount(), loadListings(), loadMyPosts()]);
  await loadFriends();
  searchCreators();
  loadMessages();
  handleCheckoutReturn();
  handleVipReturn();
  handleCreditReturn();
  openSharedNexusItem();
}

boot();
