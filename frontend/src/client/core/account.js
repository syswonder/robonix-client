import { reloadScopedConversations } from "../chat/storage.js";
import { $, maybe, setText, t } from "./dom.js";
import { collectSettings } from "./settings.js";
import { state } from "./state.js";

const AUTH_STORAGE_PREFIX = "robonix.keystone.auth.";

let lastScopeKey = null;
let accountModalMode = "login"; // "login" | "register" | "change-password" | "profile"
let pendingPasswordChangeToken = "";
let pendingPasswordChangeExpiry = 0;
let pendingPasswordChangeCurrent = "";
let accountModalReturnFocus = null;

function authStorageKey(atlasEndpoint) {
  const clean = String(atlasEndpoint || "").trim();
  return clean ? `${AUTH_STORAGE_PREFIX}${clean}` : "";
}

export function loadStoredAuthToken(atlasEndpoint) {
  const key = authStorageKey(atlasEndpoint);
  if (!key) return "";
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return "";
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.token !== "string" || !parsed.token) return "";
    if (parsed.expiresAtMs && Number(parsed.expiresAtMs) <= Date.now()) {
      sessionStorage.removeItem(key);
      return "";
    }
    return parsed.token;
  } catch (_) {
    return "";
  }
}

export function saveStoredAuthToken(atlasEndpoint, token, expiresAtMs = 0) {
  const key = authStorageKey(atlasEndpoint);
  if (!key) return;
  try {
    if (!token) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify({ token, expiresAtMs: Number(expiresAtMs) || 0 }));
    }
  } catch (_) {
    // Ignore storage quota / privacy mode failures.
  }
}

export function clearStoredAuthToken(atlasEndpoint) {
  const key = authStorageKey(atlasEndpoint);
  if (!key) return;
  try {
    sessionStorage.removeItem(key);
  } catch (_) {
    // Ignore storage errors.
  }
}

export function isAccountLocked() {
  return Boolean(state.account.keystoneEnabled && !state.account.authenticated);
}

export function requireAccountReady() {
  if (!isAccountLocked()) return true;
  openAccountModal(state.account.passwordChangeRequired ? "change-password" : "login");
  return false;
}

function currentScopeSignature() {
  if (!state.account.keystoneEnabled) return "anon";
  if (!state.account.authenticated || !state.account.user?.userId) return "locked";
  return `u:${state.account.atlasEndpoint}:${state.account.user.userId}`;
}

function applyScopeChangeIfNeeded(preferredSessionId = "") {
  const nextSig = currentScopeSignature();
  if (lastScopeKey === nextSig) return;
  lastScopeKey = nextSig;
  reloadScopedConversations(preferredSessionId);
  window.dispatchEvent(new CustomEvent("robonix:account-change", { detail: { ...state.account } }));
}

export function renderAccountUi() {
  const badge = maybe("userBadge");
  const userEl = maybe("userDisplay");
  const gate = maybe("accountGateBanner");
  const gateText = maybe("accountGateText");
  const taskInput = maybe("taskInput");
  const sendBtn = maybe("sendTask");

  const enabled = Boolean(state.account.keystoneEnabled);
  const authed = Boolean(state.account.authenticated && state.account.user);
  const locked = enabled && !authed;

  if (badge) {
    badge.classList.toggle("keystone-enabled", enabled);
    badge.classList.toggle("keystone-signed-in", enabled && authed);
    badge.classList.toggle("keystone-locked", locked);
    if (enabled) {
      badge.removeAttribute("data-page-link");
      badge.title = authed
        ? t("Signed in as {user}. Click to manage account.", { user: state.account.user.username })
        : t("Keystone authentication required. Click to sign in.");
    } else {
      badge.setAttribute("data-page-link", "settings");
      badge.title = t("Current Operator. Click to edit in Settings.");
    }
  }

  if (userEl) {
    if (enabled) {
      if (authed) {
        const suffix = state.account.user.isAdmin ? " (admin)" : "";
        userEl.textContent = `${state.account.user.username}${suffix}`;
      } else {
        userEl.textContent = t("Sign in");
      }
    } else {
      userEl.textContent = state.settings.userId || "voice:client";
    }
  }

  if (gate) {
    gate.hidden = !locked;
  }
  if (gateText && locked) {
    gateText.textContent = state.account.passwordChangeRequired
      ? t("Sign in and update the initial password to continue.")
      : t("Keystone is enabled on this robot. Sign in to view your conversations and send commands.");
  }

  if (taskInput) {
    taskInput.disabled = locked;
    taskInput.placeholder = locked
      ? t("Sign in to send messages...")
      : t("Type a message or press F2 to speak...");
  }
  if (sendBtn && locked) {
    sendBtn.disabled = true;
  } else if (sendBtn && !state.busy) {
    sendBtn.disabled = false;
  }
  document.querySelectorAll("[data-page-action='voice-start']").forEach((btn) => {
    if (locked) btn.setAttribute("disabled", "disabled");
    else btn.removeAttribute("disabled");
  });
}

export async function refreshAccountStatus({ openModalIfRequired = false, preferredSessionId = "" } = {}) {
  const settings = collectSettings();
  const atlas = settings.atlasEndpoint || `${settings.robotHost || "127.0.0.1"}:${settings.atlasPort || 50051}`;
  const storedToken = loadStoredAuthToken(atlas);
  if (state.account.atlasEndpoint !== atlas) {
    state.account.atlasEndpoint = atlas;
    state.account.sessionToken = storedToken;
  } else if (!state.account.sessionToken && storedToken) {
    state.account.sessionToken = storedToken;
  }

  const payload = {
    settings: {
      ...settings,
      atlasEndpoint: atlas,
      authSessionToken: state.account.sessionToken || "",
    },
  };

  let data = null;
  try {
    const resp = await fetch("/api/account/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok) {
      // Atlas unreachable: keep previous scope or default unscoped offline view.
      state.account.checked = true;
      renderAccountUi();
      applyScopeChangeIfNeeded(preferredSessionId);
      return state.account;
    }
  } catch (_) {
    state.account.checked = true;
    renderAccountUi();
    applyScopeChangeIfNeeded(preferredSessionId);
    return state.account;
  }

  state.account.checked = true;
  state.account.atlasEndpoint = data.atlasEndpoint || atlas;
  state.account.keystoneEnabled = Boolean(data.keystoneEnabled);
  state.account.signupEnabled = data.signupEnabled === null ? null : Boolean(data.signupEnabled);
  state.account.passwordChangeRequired = Boolean(data.passwordChangeRequired);

  if (!state.account.keystoneEnabled) {
    state.account.authenticated = false;
    state.account.user = null;
    state.account.sessionToken = "";
  } else if (data.authenticated && data.user) {
    state.account.authenticated = true;
    state.account.user = data.user;
  } else {
    state.account.authenticated = false;
    state.account.user = data.user || null;
    if (data.sessionExpired) {
      state.account.sessionToken = "";
      clearStoredAuthToken(state.account.atlasEndpoint);
    }
  }

  renderAccountUi();
  applyScopeChangeIfNeeded(preferredSessionId);

  if (openModalIfRequired && isAccountLocked()) {
    openAccountModal(state.account.passwordChangeRequired ? "change-password" : "login");
  }
  return state.account;
}

function setAccountError(message) {
  const el = maybe("accountModalError");
  if (!el) return;
  if (!message) {
    el.textContent = "";
    el.hidden = true;
  } else {
    el.textContent = message;
    el.hidden = false;
  }
}

function renderAccountModalMode() {
  const titleEl = maybe("accountModalTitle");
  const subEl = maybe("accountModalSubtitle");
  const tabsEl = maybe("accountModalTabs");
  const tabLogin = maybe("accountTabLogin");
  const tabRegister = maybe("accountTabRegister");
  const loginForm = maybe("accountLoginForm");
  const registerForm = maybe("accountRegisterForm");
  const passwdForm = maybe("accountPasswordForm");
  const profileView = maybe("accountProfileView");

  setAccountError("");

  const showTabs = (accountModalMode === "login" || accountModalMode === "register") && state.account.signupEnabled !== false;
  if (tabsEl) tabsEl.hidden = !showTabs;
  if (tabLogin) tabLogin.classList.toggle("active", accountModalMode === "login");
  if (tabRegister) tabRegister.classList.toggle("active", accountModalMode === "register");

  if (loginForm) loginForm.hidden = accountModalMode !== "login";
  if (registerForm) registerForm.hidden = accountModalMode !== "register";
  if (passwdForm) passwdForm.hidden = accountModalMode !== "change-password";
  if (profileView) profileView.hidden = accountModalMode !== "profile";

  if (accountModalMode === "login") {
    if (titleEl) titleEl.textContent = t("Sign in");
    if (subEl) subEl.textContent = t("Authenticate with your Keystone account for {atlas}.", { atlas: state.account.atlasEndpoint || "this robot" });
  } else if (accountModalMode === "register") {
    if (titleEl) titleEl.textContent = t("Create account");
    if (subEl) {
      subEl.textContent = state.account.signupEnabled === null
        ? t("Registration status is unknown. The robot will check when you submit.")
        : t("Public registration is enabled on this robot.");
    }
  } else if (accountModalMode === "change-password") {
    if (titleEl) titleEl.textContent = t("Change password");
    if (subEl) {
      subEl.textContent = pendingPasswordChangeToken
        ? t("A new password is required before first use (minimum 8 characters).")
        : t("Update your password (minimum 8 characters). Other active sessions will be signed out.");
    }
    const curRow = maybe("accountCurrentPasswordRow");
    if (curRow) curRow.hidden = Boolean(pendingPasswordChangeToken && pendingPasswordChangeCurrent);
  } else if (accountModalMode === "profile") {
    const user = state.account.user;
    if (titleEl) titleEl.textContent = user?.displayName || user?.username || t("Account");
    if (subEl) subEl.textContent = state.account.atlasEndpoint || "";
    setText("accountProfileUsername", user?.username || "-");
    setText("accountProfileRoles", (user?.roles || []).join(", ") || "user");
    setText("accountProfileUserId", user?.userId || "-");
    setText("accountProfileEmail", user?.email || "-");
  }
}

export function openAccountModal(mode = null) {
  const modal = maybe("accountModal");
  if (!modal) return;
  accountModalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (mode) {
    accountModalMode = mode;
  } else if (state.account.authenticated) {
    accountModalMode = "profile";
  } else {
    accountModalMode = "login";
  }
  renderAccountModalMode();
  modal.hidden = false;
  window.requestAnimationFrame(() => {
    if (accountModalMode === "login") maybe("accountLoginUsername")?.focus();
    else if (accountModalMode === "register") maybe("accountRegisterUsername")?.focus();
    else if (accountModalMode === "change-password") {
      if (pendingPasswordChangeToken && pendingPasswordChangeCurrent) maybe("accountNewPassword")?.focus();
      else maybe("accountCurrentPassword")?.focus();
    }
  });
}

export function closeAccountModal() {
  const modal = maybe("accountModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  pendingPasswordChangeToken = "";
  pendingPasswordChangeExpiry = 0;
  pendingPasswordChangeCurrent = "";
  setAccountError("");
  for (const id of [
    "accountLoginPassword",
    "accountRegisterPassword",
    "accountCurrentPassword",
    "accountNewPassword",
    "accountConfirmPassword",
  ]) {
    const input = maybe(id);
    if (input) input.value = "";
  }
  accountModalReturnFocus?.focus?.();
  accountModalReturnFocus = null;
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  const username = maybe("accountLoginUsername")?.value.trim() || "";
  const password = maybe("accountLoginPassword")?.value || "";
  if (!username || !password) {
    setAccountError(t("Enter both username and password."));
    return;
  }
  const submitBtn = maybe("accountLoginSubmit");
  if (submitBtn) submitBtn.disabled = true;
  setAccountError("");
  try {
    const settings = collectSettings();
    const resp = await fetch("/api/account/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings, username, password }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      setAccountError(data.error || t("Sign in failed."));
      return;
    }
    const atlas = data.atlasEndpoint || state.account.atlasEndpoint || settings.atlasEndpoint;
    if (data.user?.passwordChangeRequired) {
      pendingPasswordChangeToken = data.sessionToken;
      pendingPasswordChangeCurrent = password;
      state.account.atlasEndpoint = atlas;
      // Keep first-login credentials local to this dialog until the change succeeds.
      pendingPasswordChangeExpiry = data.expiresAtMs || 0;
      accountModalMode = "change-password";
      renderAccountModalMode();
      maybe("accountNewPassword")?.focus();
      return;
    }
    state.account.atlasEndpoint = atlas;
    state.account.sessionToken = data.sessionToken;
    state.account.expiresAtMs = data.expiresAtMs || 0;
    state.account.user = data.user;
    state.account.authenticated = true;
    state.account.passwordChangeRequired = false;
    saveStoredAuthToken(atlas, data.sessionToken, data.expiresAtMs);
    renderAccountUi();
    applyScopeChangeIfNeeded();
    closeAccountModal();
  } catch (error) {
    setAccountError(String(error));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleRegisterSubmit(event) {
  event.preventDefault();
  const username = maybe("accountRegisterUsername")?.value.trim() || "";
  const displayName = maybe("accountRegisterDisplayName")?.value.trim() || "";
  const email = maybe("accountRegisterEmail")?.value.trim() || "";
  const password = maybe("accountRegisterPassword")?.value || "";
  if (!username || password.length < 8) {
    setAccountError(t("Username is required and password must be at least 8 characters."));
    return;
  }
  const submitBtn = maybe("accountRegisterSubmit");
  if (submitBtn) submitBtn.disabled = true;
  setAccountError("");
  try {
    const settings = collectSettings();
    const resp = await fetch("/api/account/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings, username, displayName, email, password }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      const closed = data.code === "FAILED_PRECONDITION" && data.error === "public signup is disabled";
      setAccountError(closed
        ? t("Public registration is closed. Ask an administrator to create your account.")
        : data.error || t("Registration failed."));
      return;
    }
    const atlas = data.atlasEndpoint || state.account.atlasEndpoint || settings.atlasEndpoint;
    state.account.atlasEndpoint = atlas;
    state.account.sessionToken = data.sessionToken;
    state.account.expiresAtMs = data.expiresAtMs || 0;
    state.account.user = data.user;
    state.account.authenticated = true;
    state.account.passwordChangeRequired = false;
    saveStoredAuthToken(atlas, data.sessionToken, data.expiresAtMs);
    renderAccountUi();
    applyScopeChangeIfNeeded();
    closeAccountModal();
  } catch (error) {
    setAccountError(String(error));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handlePasswordChangeSubmit(event) {
  event.preventDefault();
  const currentPassword = pendingPasswordChangeToken
    ? pendingPasswordChangeCurrent
    : (maybe("accountCurrentPassword")?.value || "");
  const newPassword = maybe("accountNewPassword")?.value || "";
  const confirmPassword = maybe("accountConfirmPassword")?.value || "";
  if (!currentPassword) {
    setAccountError(t("Enter your current password."));
    return;
  }
  if (newPassword.length < 8) {
    setAccountError(t("New password must be at least 8 characters."));
    return;
  }
  if (newPassword !== confirmPassword) {
    setAccountError(t("Password confirmation does not match."));
    return;
  }
  const submitBtn = maybe("accountPasswordSubmit");
  if (submitBtn) submitBtn.disabled = true;
  setAccountError("");
  try {
    const token = pendingPasswordChangeToken || state.account.sessionToken;
    const settings = { ...collectSettings(), authSessionToken: token };
    const resp = await fetch("/api/account/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings, currentPassword, newPassword }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      setAccountError(data.error || t("Password update failed."));
      return;
    }
    const atlas = state.account.atlasEndpoint || settings.atlasEndpoint;
    if (pendingPasswordChangeToken) state.account.expiresAtMs = pendingPasswordChangeExpiry;
    state.account.sessionToken = token;
    state.account.user = data.user || state.account.user;
    state.account.authenticated = true;
    state.account.passwordChangeRequired = false;
    saveStoredAuthToken(atlas, token, state.account.expiresAtMs);
    pendingPasswordChangeToken = "";
    pendingPasswordChangeCurrent = "";
    renderAccountUi();
    applyScopeChangeIfNeeded();
    closeAccountModal();
  } catch (error) {
    setAccountError(String(error));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

export async function signOutAccount() {
  const settings = collectSettings();
  const atlas = state.account.atlasEndpoint || settings.atlasEndpoint;
  try {
    await fetch("/api/account/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings }),
    });
  } catch (_) {
    // Clear local session state even if the network request fails.
  }
  clearStoredAuthToken(atlas);
  state.account.sessionToken = "";
  state.account.expiresAtMs = 0;
  state.account.user = null;
  state.account.authenticated = false;
  state.account.passwordChangeRequired = false;
  renderAccountUi();
  applyScopeChangeIfNeeded();
  openAccountModal("login");
}

export function bindAccountModal() {
  maybe("userBadge")?.addEventListener("click", (event) => {
    if (!state.account.keystoneEnabled) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openAccountModal(state.account.authenticated ? "profile" : "login");
  }, true);

  maybe("accountGateSignInBtn")?.addEventListener("click", () => {
    openAccountModal(state.account.passwordChangeRequired ? "change-password" : "login");
  });
  maybe("accountModalClose")?.addEventListener("click", closeAccountModal);
  maybe("accountModal")?.addEventListener("click", (event) => {
    if (event.target === maybe("accountModal")) closeAccountModal();
  });
  maybe("accountTabLogin")?.addEventListener("click", () => {
    accountModalMode = "login";
    renderAccountModalMode();
    maybe("accountLoginUsername")?.focus();
  });
  maybe("accountTabRegister")?.addEventListener("click", () => {
    accountModalMode = "register";
    renderAccountModalMode();
    maybe("accountRegisterUsername")?.focus();
  });
  maybe("accountLoginForm")?.addEventListener("submit", handleLoginSubmit);
  maybe("accountRegisterForm")?.addEventListener("submit", handleRegisterSubmit);
  maybe("accountPasswordForm")?.addEventListener("submit", handlePasswordChangeSubmit);
  maybe("accountOpenPasswordBtn")?.addEventListener("click", () => {
    pendingPasswordChangeToken = "";
    pendingPasswordChangeCurrent = "";
    accountModalMode = "change-password";
    renderAccountModalMode();
    maybe("accountCurrentPassword")?.focus();
  });
  maybe("accountPasswordCancelBtn")?.addEventListener("click", () => {
    if (state.account.authenticated) {
      accountModalMode = "profile";
      renderAccountModalMode();
    } else {
      closeAccountModal();
    }
  });
  maybe("accountSignOutBtn")?.addEventListener("click", signOutAccount);
}
