// ===========================================================================
// Create / update a shopper and save a card (cloud-sdk)
//
// Flow: Sign in → Profile → Address → Payment. Sign-in loads the shopper for
// that email (an empty one the first time); Address and Payment are optional
// and leave existing data untouched when skipped. Card capture uses the
// standalone LiquidCommercePaymentElement factory and createConfirmationToken();
// elements-services opens the session and confirms the card.
//
// Reads and writes of the shopper go through elements-services, behind the
// same sign-in as the secured store: since DELIV-3315 (Dec 2026) Cloud refuses
// stored profiles, addresses and cards to browser callers. The cloud SDK is
// still used for address autocomplete and the card form.
// ===========================================================================

// ── Config ─────────────────────────────────────────────────────────────────
// Same elements-services as the secured page (src/secured/main.js), so a shopper
// saved here is the one that page prefills after sign-in.
const ELEMENTS_SERVICES_BASE = {
  staging: "https://elements-services-staging-948630220003.us-central1.run.app",
  production: "https://elements-services-production-948630220003.us-central1.run.app",
};
const ELEMENTS_SERVICES_BASE_URL = ELEMENTS_SERVICES_BASE.production;

// The cloud SDK covers address autocomplete and the card form only.
const CLOUD_API_ENV = "prod";
const CLOUD_API_KEY = "712ef221200c9fe21e13ddd9f6a60dfe5823cf7d9f22570a15289aa6";
const GOOGLE_PLACES_API_KEY = "AIzaSyBSrLjV0Sj5ZV3ZSz8MLhCCULFQt8hzFwU"; // address autocomplete/details

// Field key → input-id maps, shared by the collect / prefill / reset helpers.
const PROFILE_FIELDS = {
  firstName: "f-first",
  lastName: "f-last",
  phone: "f-phone",
  birthDate: "f-dob",
  company: "f-company",
};
const ADDRESS_FIELDS = {
  one: "a-one",
  two: "a-two",
  city: "a-city",
  state: "a-state",
  zip: "a-zip",
  country: "a-country",
};

// Button labels, keyed by whether the shopper already exists.
const LABELS = {
  profileSubmit: { new: "Create shopper", existing: "Update shopper" },
  addressSubmit: { new: "Save address & continue", existing: "Update address & continue" },
  addressSkip: { new: "Skip", existing: "Keep current" },
  paymentSubmit: { new: "Save card", existing: "Replace card" },
  paymentSkip: { new: "Skip & finish", existing: "Keep current card" },
};

// ── DOM + logging helpers ────────────────────────────────────────────────────
const byId = (id) => document.getElementById(id);
const getField = (id) => byId(id).value.trim();
const setField = (id, value) => { byId(id).value = value ?? ""; };
const escapeHtml = (value) =>
  String(value).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

const logEl = byId("activity-log");
function log(message) {
  console.log("[create-payment]", message);
  logEl.textContent += `${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

// Read the inputs named by `fieldMap` (output key → input id), keeping only the
// non-empty values.
function collectFields(fieldMap) {
  const result = {};
  for (const [key, id] of Object.entries(fieldMap)) {
    const value = getField(id);
    if (value) result[key] = value;
  }
  return result;
}

// ── Validation ────────────────────────────────────────────────────────────────
// Mirror the backend DTO rules so a bad value is caught here with a clear
// message instead of surfacing as an opaque server-side validation error.

// birthDate must be strict ISO 8601 with a 4-digit year, e.g. "2000-02-12".
function isValidBirthDate(value) {
  if (!value) return true; // optional
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return !Number.isNaN(new Date(value).getTime());
}

// phone needs ≥10 digits: US is 10 or 11 (11 must start with 1); an
// international number must start with "+".
function isValidPhone(value) {
  if (!value) return true; // optional
  const cleaned = value.replace(/[^\d+]/g, "");
  if (cleaned.length < 10) return false;
  if (cleaned.startsWith("+1")) return cleaned.length === 11;
  if (cleaned.startsWith("+")) return cleaned.length >= 8 && cleaned.length <= 16;
  if (cleaned.length === 10 || cleaned.length === 11) {
    return !(cleaned.length === 11 && !cleaned.startsWith("1"));
  }
  return false;
}

// Build a readable, multi-line message from a thrown error. Field-level detail
// lives in `errors` (cloud SDK: `.property` / `.constraints`; elements-services:
// `.field` / `.message`). Entries without a field only repeat the message, so
// they are left out. Cloud's user routes report field errors under a generic
// "not found" message, so that is relabelled.
function describeError(err) {
  const payload = err?.response?.data ?? err?.data ?? err ?? {};
  const allErrors = Array.isArray(payload?.errors)
    ? payload.errors
    : Array.isArray(err?.errors)
    ? err.errors
    : [];
  const errors = allErrors.filter((e) => e?.property || e?.field);
  let baseMsg = payload?.message ?? err?.message ?? String(err);
  if (errors.length && /not.?found/i.test(baseMsg)) baseMsg = "Validation failed";
  const lines = [baseMsg];
  for (const e of errors) {
    const field = e?.property ?? e?.field ?? "field";
    const detail = e?.constraints
      ? Object.values(e.constraints).join("; ")
      : e?.message ?? JSON.stringify(e);
    lines.push(`• ${field}: ${detail}`);
  }
  return lines.join("\n");
}

// ── elements-services ───────────────────────────────────────────────────────
// Call a /api/ralph-lauren route. Answers the envelope's `data`; an error throws
// with the error envelope ({ message, errors: [{ field, message }] }) as `.data`,
// which describeError() reads. A 401 means the session token expired.
let sessionToken = null;

// Bumped by signOut(). A request that answers after the shopper changed throws
// SessionChanged instead of applying a previous shopper's result to the page.
let sessionGeneration = 0;
class SessionChanged extends Error {}

async function rlApi(method, path, body) {
  const generation = sessionGeneration;
  const res = await fetch(`${ELEMENTS_SERVICES_BASE_URL}/api/ralph-lauren/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await res.json().catch(() => ({}));
  if (generation !== sessionGeneration) throw new SessionChanged();
  if (!res.ok) {
    if (res.status === 401 && sessionToken) signOut("Session expired — sign in again.");
    const err = new Error(payload?.message || `Request failed (${res.status})`);
    err.data = payload;
    throw err;
  }
  return payload?.data;
}

// Run an async action with a button in a "busy" state, restoring it afterwards.
async function runWithButton(button, busyLabel, action) {
  const idleLabel = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    await action();
  } catch (err) {
    if (err instanceof SessionChanged) return; // signed out meanwhile: nothing to report
    console.error(err);
    log(describeError(err));
  } finally {
    // Save card only works with a mounted card form (signOut() tears it down).
    button.disabled = button.id === "save-card" && !paymentElement;
    button.textContent = idleLabel;
  }
}

// ── Step navigation ─────────────────────────────────────────────────────────
const STEP_ORDER = ["profile", "address", "payment"];
const stepStates = { profile: "active", address: "locked", payment: "locked" };

function renderSteps() {
  for (const step of STEP_ORDER) {
    byId(`card-${step}`).dataset.state = stepStates[step];
    document.querySelector(`.steps li[data-step="${step}"]`).dataset.state = stepStates[step];
  }
}

// Mark a step done and activate (and, for payment, mount) the next one.
function completeStep(step) {
  stepStates[step] = "done";
  const nextStep = STEP_ORDER[STEP_ORDER.indexOf(step) + 1];
  if (nextStep && stepStates[nextStep] === "locked") stepStates[nextStep] = "active";
  renderSteps();
  if (nextStep === "payment" && stepStates.payment === "active") mountPaymentElement();
}

function showStepSummary(step, summaryHtml) {
  byId(`card-${step}`).querySelector(".card-summary").innerHTML =
    `<div class="sum-text">${summaryHtml}</div><button type="button" class="link" data-edit="${step}">Edit</button>`;
}

// Re-open a completed step from its "Edit" link.
document.addEventListener("click", (e) => {
  const step = e.target?.dataset?.edit;
  if (!step) return;
  stepStates[step] = "active";
  renderSteps();
});

// ── Shared state ──────────────────────────────────────────────────────────────
let cloud = null;
let customerEmail = null;
let paymentElement = null;
let isPaymentMounted = false;
const selectedPlace = { lat: null, long: null, placesId: null };
// The signed-in shopper as elements-services answers it: { email, profile,
// address, card }, reduced to the default address and card. Replacing the
// address or card server-side also removes the older ones.
let shopper = null;
// Whether the signed-in email already had profile, address or card data (drives labels).
let isExistingShopper = false;

// ── SDK init ──────────────────────────────────────────────────────────────────
(async () => {
  cloud = await window.LiquidCommerce(CLOUD_API_KEY, {
    env: CLOUD_API_ENV,
    googlePlacesApiKey: GOOGLE_PLACES_API_KEY,
  });
  log("SDK ready");
  if (!GOOGLE_PLACES_API_KEY) {
    const hint = byId("addr-hint");
    hint.classList.add("warn");
    hint.textContent = "No Google Places API key set — autocomplete is disabled. Enter the address fields manually.";
  }
})().catch((err) => {
  console.error(err);
  log(`Init error: ${err?.message ?? err}`);
});

// ── Step 1 — Shopper (sign-in → profile) ───────────────────────────────────────

// Populate every step's fields and labels from the signed-in shopper.
function applyShopperToSteps({ profile, address: addr, card }) {
  const key = isExistingShopper ? "existing" : "new";

  // Profile.
  setField("f-first", profile.firstName || "");
  setField("f-last", profile.lastName || "");
  setField("f-phone", profile.phone || "");
  setField("f-dob", (profile.birthDate || "").split("T")[0]);
  setField("f-company", profile.company || "Ralph Lauren"); // demo default when unset

  const status = byId("profile-status");
  status.className = `status ${key}`;
  status.textContent = isExistingShopper
    ? "Existing shopper — edit the details below, then Update."
    : "New shopper — fill in the details, then Create.";
  byId("profile-submit").textContent = LABELS.profileSubmit[key];

  // Address — prefill the saved default, keeping its placesId / coords so an
  // unedited save updates it in place.
  if (addr) {
    setField("a-one", addr.one);
    setField("a-two", addr.two);
    setField("a-city", addr.city);
    setField("a-state", addr.state);
    setField("a-zip", addr.zip);
    setField("a-country", addr.country || "US");
    selectedPlace.placesId = addr.placesId ?? null;
    selectedPlace.lat = addr.lat ?? null;
    selectedPlace.long = addr.long ?? null;

    const addrStatus = byId("address-status");
    addrStatus.hidden = false;
    addrStatus.className = "status existing";
    addrStatus.textContent = "This shopper has a saved address below — edit it, or keep it as is.";
    byId("address-submit").textContent = LABELS.addressSubmit.existing;
    byId("skip-address").textContent = LABELS.addressSkip.existing;
  }

  // Payment — card details live in Stripe (read-only here); show what's on file.
  showCurrentCard(card);
}

// Render the card currently on file (if any) and relabel the payment buttons.
function showCurrentCard(card) {
  const el = byId("current-card");
  if (!card) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.innerHTML =
    `Current card: <span class="chip">${escapeHtml(card.brand || "card")}</span> ` +
    `•••• ${escapeHtml(card.last4 || "")} · exp ` +
    `${escapeHtml(String(card.expMonth || ""))}/${escapeHtml(String(card.expYear || ""))}`;
  byId("save-card").textContent = LABELS.paymentSubmit.existing;
  byId("skip-payment").textContent = LABELS.paymentSkip.existing;
}

// Reset the address / payment steps to their "new shopper" defaults, so
// switching shoppers never leaves a prior shopper's data behind.
function resetStepsUi() {
  Object.values(ADDRESS_FIELDS).forEach((id) => setField(id, id === "a-country" ? "US" : ""));
  selectedPlace.lat = null;
  selectedPlace.long = null;
  selectedPlace.placesId = null;

  const addrStatus = byId("address-status");
  addrStatus.hidden = true;
  addrStatus.textContent = "";
  byId("address-submit").textContent = LABELS.addressSubmit.new;
  byId("skip-address").textContent = LABELS.addressSkip.new;

  byId("current-card").hidden = true;
  byId("save-card").textContent = LABELS.paymentSubmit.new;
  byId("skip-payment").textContent = LABELS.paymentSkip.new;
}

// Sign in with an RL login (the same ones the secured store accepts). Sign-in
// answers the shopper for that email, creating an empty one the first time.
byId("email-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const email = getField("f-email");
  const password = byId("f-password").value;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !password) {
    log("Enter your email and password to continue.");
    return;
  }
  runWithButton(e.submitter, "Signing in…", async () => {
    resetStepsUi();
    const session = await rlApi("POST", "sign-in", { email, password });
    if (!session?.shopper) {
      // The login is valid but the saved details could not be read. Editing now
      // would start from blank fields, so stay on sign-in.
      log("Signed in, but your saved details couldn't be loaded. Try again in a moment.");
      return;
    }
    sessionToken = session.token;
    byId("f-password").value = "";
    shopper = session.shopper;
    customerEmail = shopper.email;
    const { profile } = shopper;
    isExistingShopper = Boolean(
      profile.firstName || profile.lastName || profile.phone || shopper.address || shopper.card
    );
    log(`signed in — shopper ${isExistingShopper ? "found" : "is new"}: ${customerEmail}`);

    applyShopperToSteps(shopper);

    byId("email-form").hidden = true;
    byId("profile-form").hidden = false;
    byId("f-first").focus();
  });
});

// Drop the session and return to the sign-in form, e.g. to switch shoppers.
function signOut(message) {
  sessionGeneration += 1;
  sessionToken = null;
  shopper = null;
  customerEmail = null;
  if (message) log(message);
  if (paymentElement) {
    try { paymentElement.unmount(); paymentElement.destroy(); } catch (_) {}
    paymentElement = null;
  }
  isPaymentMounted = false;
  byId("save-card").disabled = true;
  for (const step of STEP_ORDER) stepStates[step] = step === "profile" ? "active" : "locked";
  renderSteps();
  byId("done").hidden = true;
  byId("profile-form").hidden = true;
  byId("email-form").hidden = false;
  byId("f-email").focus();
}

byId("change-email").addEventListener("click", () => signOut());

// Save the profile, for the signed-in email (it cannot be changed here).
byId("profile-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!getField("f-first")) {
    log("First name is required");
    return;
  }
  if (!isValidBirthDate(getField("f-dob"))) {
    log("Date of birth must be a valid date in YYYY-MM-DD form with a 4-digit year (e.g. 2000-02-12).");
    return;
  }
  if (!isValidPhone(getField("f-phone"))) {
    log("Phone must have at least 10 digits — a US number (10 digits) or an international number starting with +.");
    return;
  }
  runWithButton(e.submitter, isExistingShopper ? "Updating…" : "Creating…", async () => {
    const profile = collectFields(PROFILE_FIELDS);
    shopper = await rlApi("PUT", "shopper/profile", profile);
    log(`1) ${isExistingShopper ? "updated" : "created"} shopper: ${customerEmail}`);

    const fullName = `${profile.firstName} ${profile.lastName ?? ""}`.trim();
    showStepSummary("profile", `${escapeHtml(fullName)} · ${escapeHtml(customerEmail)}`);
    completeStep("profile");
  });
});

// ── Step 2 — Address (Google Places autocomplete) ──────────────────────────────
const addressSearchEl = byId("addr-search");
const suggestionsEl = byId("addr-suggestions");
let autocompleteTimer;

const hideSuggestions = () => {
  suggestionsEl.hidden = true;
  suggestionsEl.innerHTML = "";
};

addressSearchEl.addEventListener("input", () => {
  const query = addressSearchEl.value.trim();
  clearTimeout(autocompleteTimer);
  // The SDK's Places lookup only resolves queries that start with a street number.
  if (!GOOGLE_PLACES_API_KEY || query.length < 3 || !/^\d/.test(query)) {
    hideSuggestions();
    return;
  }
  autocompleteTimer = setTimeout(async () => {
    try {
      const { data: suggestions = [] } = await cloud.address.autocomplete({ input: query });
      if (!suggestions.length) return hideSuggestions();
      suggestionsEl.innerHTML = suggestions
        .map((s) => `<li data-id="${escapeHtml(s.id)}">${escapeHtml(s.description)}</li>`)
        .join("");
      suggestionsEl.hidden = false;
    } catch (err) {
      console.error(err);
      log(`autocomplete error: ${err?.message ?? err}`);
      hideSuggestions();
    }
  }, 300);
});

// Pick a suggestion → fetch its details → fill the address fields.
suggestionsEl.addEventListener("click", async (e) => {
  const item = e.target.closest("li[data-id]");
  if (!item) return;
  addressSearchEl.value = item.textContent;
  hideSuggestions();
  try {
    const { data: details = {} } = await cloud.address.details({ id: item.dataset.id });
    const address = details.address ?? {};
    setField("a-one", address.one);
    setField("a-two", address.two);
    setField("a-city", address.city);
    setField("a-state", address.state);
    setField("a-zip", address.zip);
    setField("a-country", address.country || "US");
    selectedPlace.lat = details.coords?.lat ?? null;
    selectedPlace.long = details.coords?.long ?? null;
    selectedPlace.placesId = item.dataset.id;
    log(`address selected: ${details.formattedAddress ?? "(filled)"}`);
  } catch (err) {
    console.error(err);
    log(`details error: ${err?.message ?? err}`);
  }
});

// Close the dropdown when clicking outside it.
document.addEventListener("click", (e) => {
  if (!e.target.closest(".autocomplete")) hideSuggestions();
});

// Save the address. elements-services makes it the default and removes the
// shopper's other addresses, so exactly one is left.
byId("address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!getField("a-one") || !getField("a-city") || !getField("a-state") || !getField("a-zip")) {
    log("Address line 1, city, state and ZIP are required");
    return;
  }
  if (!/^\d{5}(-\d{4})?$/.test(getField("a-zip"))) {
    log("ZIP must be 5 digits (or ZIP+4, e.g. 10001-1234).");
    return;
  }
  if (getField("a-country") && !/^[A-Za-z]{2}$/.test(getField("a-country"))) {
    log("Country must be a 2-letter code, e.g. US.");
    return;
  }
  runWithButton(e.submitter, "Saving…", async () => {
    const address = collectFields(ADDRESS_FIELDS);
    if (selectedPlace.lat != null) address.lat = selectedPlace.lat;
    if (selectedPlace.long != null) address.long = selectedPlace.long;
    if (selectedPlace.placesId) address.placesId = selectedPlace.placesId;

    shopper = await rlApi("PUT", "shopper/address", address);
    log("2) saved address");
    showStepSummary(
      "address",
      escapeHtml(`${address.one}${address.two ? `, ${address.two}` : ""}, ${address.city}, ${address.state} ${address.zip}`)
    );
    completeStep("address");
  });
});

// The address is optional — skipping leaves any saved address untouched.
byId("skip-address").addEventListener("click", () => {
  showStepSummary(
    "address",
    isExistingShopper && shopper?.address ? "Kept existing address" : "Skipped — no address added"
  );
  completeStep("address");
});

// ── Step 3 — Payment ────────────────────────────────────────────────────────────
async function mountPaymentElement() {
  if (isPaymentMounted) return;
  isPaymentMounted = true;
  const generation = sessionGeneration;
  try {
    log("creating payment session…");
    // Opened server-side for the signed-in shopper, so the browser never needs
    // the customer id.
    const session = await rlApi("POST", "shopper/payment-session");
    if (!session?.publishableKey || !session?.clientSecret) {
      throw new Error("payment session is missing key/secret");
    }

    const paymentOptions = {
      session: { key: session.publishableKey, secret: session.clientSecret, createdAt: new Date() },
      elementId: "payment-element",
      appearance: { theme: "stripe" },
      elementOptions: { layout: "tabs" },
    };
    // The cloud-sdk UMD exposes the element factory at window.LiquidCommercePaymentElement.
    const element = window.LiquidCommercePaymentElement(paymentOptions);
    await element.mount(paymentOptions);
    if (generation !== sessionGeneration) {
      // Signed out while mounting: this form belongs to the previous shopper.
      try { element.unmount(); element.destroy(); } catch (_) {}
      return;
    }
    paymentElement = element;

    paymentElement.subscribe("ready", () => {
      byId("save-card").disabled = false;
      log("3) card form ready — enter a card");
    });
    paymentElement.subscribe("loaderror", (event) => {
      log(`card load error: ${event?.error?.message ?? "unknown"}`);
    });
  } catch (err) {
    if (err instanceof SessionChanged) return; // signOut() already reset the mount state
    isPaymentMounted = false;
    console.error(err);
    log(`payment mount error: ${err?.message ?? err}`);
  }
}

// Save the card: confirmation token → elements-services confirms it and attaches
// it to the shopper.
byId("save-card").addEventListener("click", (e) => {
  runWithButton(e.currentTarget, "Saving…", async () => {
    // Confirmation token (runs client-side 3DS / confirmSetup when needed).
    // Success → { token }; failure → ILiquidPaymentError ({ type, message, code }).
    const tokenResult = await paymentElement.createConfirmationToken();
    if (!tokenResult?.token) {
      const errType = tokenResult?.type ?? "error";
      const errCode = tokenResult?.code ? ` #${tokenResult.code}` : "";
      console.error("[create-payment] createConfirmationToken returned:", tokenResult);
      log(`token error (${errType}${errCode}): ${tokenResult?.message ?? "no token returned"}`);
      return;
    }

    // elements-services confirms the card as the same partner that opened the
    // session (Vault refuses another), makes it the default and removes the
    // older cards so exactly one remains.
    shopper = await rlApi("PUT", "shopper/card", { token: tokenResult.token });
    log(`saved payment method to shopper: ${shopper.card?.id ?? "(ok)"}`);

    completeStep("payment");
    paymentElement.unmount();
    paymentElement.destroy();
    finish();
  });
});

// The card is optional — skipping tears down the form and leaves any saved card
// untouched.
byId("skip-payment").addEventListener("click", () => {
  if (paymentElement) {
    try { paymentElement.unmount(); paymentElement.destroy(); } catch (_) {}
  }
  completeStep("payment");
  finish();
});

// Show the success banner (after saving a card, skipping payment, or a
// profile-only update).
function finish() {
  const done = byId("done");
  done.hidden = false;
  done.innerHTML =
    `<strong>All set 🎉</strong><br/>Shopper <b>${escapeHtml(customerEmail)}</b> is saved and up to date. ` +
    `Go to <a href="/">the secured store</a> and sign in with the same login — whatever profile, address ` +
    `and payment details are on file will be prefilled at checkout.`;
}
