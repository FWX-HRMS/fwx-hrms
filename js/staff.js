let ME = null;
let LAST_LOCATION_PUSH = 0;
const LOCATION_PUSH_INTERVAL_MS = 35000;

function setLocationBadge(text, statusClass) {
  const badge = document.getElementById("locationStatusBadge");
  badge.textContent = text;
  badge.className = `badge ${statusClass}`;
}

function startLocationSharing() {
  if (!navigator.geolocation) {
    setLocationBadge(t("locationUnsupported"), "badge-cancelled");
    return;
  }
  setLocationBadge(t("locationRequesting"), "badge-pending");

  navigator.geolocation.watchPosition(
    async (pos) => {
      setLocationBadge(t("locationActive"), "badge-approved");
      const now = Date.now();
      if (now - LAST_LOCATION_PUSH < LOCATION_PUSH_INTERVAL_MS) return;
      LAST_LOCATION_PUSH = now;
      await db.from("employee_locations").upsert({
        employee_id: ME.id,
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        updated_at: new Date().toISOString()
      });
    },
    () => {
      setLocationBadge(t("locationDenied"), "badge-rejected");
    },
    { enableHighAccuracy: true, maximumAge: 20000, timeout: 20000 }
  );
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2600);
}

async function loadBalance() {
  const { data, error } = await db
    .from("leave_balances_calendar_year")
    .select("*")
    .eq("employee_id", ME.id)
    .single();

  if (error || !data) return;
  document.getElementById("statEntitlement").textContent = data.annual_entitlement;
  document.getElementById("statTaken").textContent = data.taken;
  document.getElementById("statRemaining").textContent = data.remaining;
  document.getElementById("statPending").textContent = data.pending;
  document.getElementById("statSickTaken").textContent = data.sick_taken;
  document.getElementById("statSickRemaining").textContent = data.sick_remaining;
}

// Hourly leave rule (from 1 Sep 2026): no fixed limit, but every full 8
// approved hours in the calendar year deduct 1 day from the annual balance
// (done by the leave_balances_calendar_year view), leftover hours carry
// through the year and reset on 1 January. Hourly hours can only be taken
// while the annual balance covers them. Pending + approved hours both
// count toward what has been used, matching the server-side check.
const HOURLY_RULE_START = "2026-09-01";
const hl = (en, ar) => (document.documentElement.dir === "rtl" ? ar : en);

function updateHourlyTexts() {
  const set = (id, en, ar) => { const el = document.getElementById(id); if (el) el.textContent = hl(en, ar); };
  set("statHourlyYearLabel", "Hourly Leave Taken This Year", "ساعات المغادرة المأخوذة هذه السنة");
  set("statHourlyDaysLabel", "Annual Days Deducted for Hourly Leave", "أيام الإجازة السنوية المخصومة بسبب المغادرات");
  set("statHourlyAvailLabel", "Hourly Leave Hours Available This Month", "ساعات المغادرة المتاحة هذا الشهر");
  set("statHourlyAllowance",
    "Usual: 4h/month, 48h/year.",
    "المعتاد: 4 ساعات/شهر، 48 ساعة/سنة.");
  set("statHourlyDeductNote",
    "All hourly leave is deducted from annual leave (8h = 1 day).",
    "تُخصم كل المغادرة بالساعات من الإجازة السنوية (8 ساعات = يوم).");
  set("hourlyLeaveLimitsNote",
    "Every hour of hourly leave is deducted from your annual leave (8 hours = 1 day). You can take hourly leave only up to your available annual leave.",
    "تُخصم كل ساعة مغادرة من إجازتك السنوية (8 ساعات = يوم واحد). يمكنك أخذ المغادرة بحدود رصيد إجازتك السنوية المتاح فقط.");
}
document.getElementById("langToggleBtn")?.addEventListener("click", () => setTimeout(updateHourlyTexts, 80));

async function loadHourlyStats() {
  updateHourlyTexts();
  const year = new Date().getFullYear();
  const yearStart = `${year}-01-01`;
  const from = HOURLY_RULE_START > yearStart ? HOURLY_RULE_START : yearStart;
  const round2 = (n) => Math.round(n * 100) / 100;

  const [reqRes, balRes, pendDayRes] = await Promise.all([
    db.from("leave_requests").select("hours_requested, status, start_date")
      .eq("employee_id", ME.id).eq("leave_type", "hourly")
      .in("status", ["pending", "pending_admin", "approved"])
      .gte("start_date", from).lte("start_date", `${year}-12-31`),
    db.from("leave_balances_calendar_year").select("remaining").eq("employee_id", ME.id).maybeSingle(),
    db.from("leave_requests").select("days_requested")
      .eq("employee_id", ME.id).eq("leave_type", "annual")
      .in("status", ["pending", "pending_admin"])
      .gte("start_date", yearStart).lte("start_date", `${year}-12-31`),
  ]);
  if (reqRes.error || !reqRes.data) return;

  const monthStart = `${year}-${String(new Date().getMonth() + 1).padStart(2, "0")}-01`;
  let approved = 0, pending = 0, monthTaken = 0;
  reqRes.data.forEach(r => {
    const h = Number(r.hours_requested) || 0;
    if (r.status === "approved") approved += h; else pending += h;
    if (r.start_date >= monthStart) monthTaken += h;      // pending + approved this month
  });
  approved = round2(approved); pending = round2(pending);
  const used = round2(approved + pending);
  const daysDeducted = round2(approved / 8);   // every approved hour = 1/8 day

  const remaining = balRes.data ? Number(balRes.data.remaining) || 0 : 0;
  const pendingDays = (pendDayRes.data || []).reduce((s, r) => s + (Number(r.days_requested) || 0), 0);
  // "remaining" already has the approved hours taken off it; hold back pending hours and pending day requests
  const poolHours = round2((remaining - pendingDays) * 8);
  const balanceHours = Math.max(0, round2(poolHours - pending));   // what the annual leave balance still covers

  // The box shows the monthly allowance: 4 hours, going down as hours are
  // taken this month (0 once 4 or more are taken) and starting again every
  // month. It is only a guide - staff may take more hours than this as long
  // as their annual leave covers them - but it shows 0 when the annual leave
  // balance is used up, because then no hours can be taken at all.
  const MONTHLY_ALLOWANCE = 4;
  const monthLeft = Math.max(0, round2(MONTHLY_ALLOWANCE - monthTaken));
  const available = Math.min(monthLeft, balanceHours);

  document.getElementById("statHourlyYear").textContent = `${used}h`;
  document.getElementById("statHourlyDays").textContent = String(daysDeducted);
  document.getElementById("statHourlyAvail").textContent = `${available}h`;
}

// Only shown once the employee actually has at least one fully-approved
// unpaid leave request — "fully-approved" here means status = 'approved',
// which unpaid leave only reaches after BOTH the supervisor and admin
// approval steps complete (a two-step approval, unlike other leave types).
async function loadUnpaidStats() {
  const { data, error } = await db
    .from("leave_requests")
    .select("days_requested")
    .eq("employee_id", ME.id)
    .eq("leave_type", "unpaid")
    .eq("status", "approved");

  if (error || !data) return;

  const total = data.reduce((sum, r) => sum + (Number(r.days_requested) || 0), 0);
  const card = document.getElementById("statUnpaidCard");
  if (total > 0) {
    document.getElementById("statUnpaidTaken").textContent = total;
    card.style.display = "";
  } else {
    card.style.display = "none";
  }
}

function badgeFor(status) {
  const key = "status" + status[0].toUpperCase() + status.slice(1);
  return `<span class="badge badge-${status}">${t(key)}</span>`;
}

let MY_REQUESTS_LIST = [];

async function loadRequests() {
  const { data, error } = await db
    .from("leave_requests")
    .select("*")
    .eq("employee_id", ME.id)
    .order("requested_at", { ascending: false });

  if (error || !data) {
    document.getElementById("noRequests").style.display = "block";
    return;
  }
  MY_REQUESTS_LIST = data;
  renderRequests();
}

function ensureRequestsSearch() {
  let input = document.getElementById("requestsSearchInput");
  if (input) return input;
  const tbody = document.getElementById("requestsBody");
  const table = tbody && tbody.closest("table");
  if (!table) return null;
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:relative; max-width:480px; margin-bottom:14px";
  wrap.innerHTML = `
    <span style="position:absolute; inset-inline-start:12px; top:50%; transform:translateY(-50%); pointer-events:none; opacity:.55">🔍</span>
    <input type="text" id="requestsSearchInput" placeholder="Type or status" style="width:100%; padding-inline-start:36px; padding-inline-end:32px">
    <button type="button" id="requestsSearchClearBtn" aria-label="Clear search" style="display:none; position:absolute; inset-inline-end:10px; top:50%; transform:translateY(-50%); width:22px; height:22px; border:none; background:transparent; font-size:17px; line-height:1; color:var(--ink-soft, #6b7684); cursor:pointer; padding:0">&times;</button>
  `;
  table.parentNode.insertBefore(wrap, table);
  input = document.getElementById("requestsSearchInput");
  input.addEventListener("input", () => { MY_REQUESTS_PAGE = 0; renderRequests(); });
  // "×" clear button — shows whenever there's text, clears and re-fires
  // "input" (which the listener above already reacts to) on click.
  const clearBtn = document.getElementById("requestsSearchClearBtn");
  const toggleClear = () => { clearBtn.style.display = input.value ? "flex" : "none"; };
  input.addEventListener("input", toggleClear);
  clearBtn.addEventListener("click", () => {
    input.value = "";
    input.dispatchEvent(new Event("input"));
    input.focus();
  });
  toggleClear();
  return input;
}

const MY_REQUESTS_PAGE_SIZE = 10;
let MY_REQUESTS_PAGE = 0;

function ensureRequestsPagination() {
  let wrap = document.getElementById("requestsPagination");
  if (wrap) return wrap;
  const tbody = document.getElementById("requestsBody");
  const table = tbody && tbody.closest("table");
  if (!table) return null;
  wrap = document.createElement("div");
  wrap.id = "requestsPagination";
  wrap.style.cssText = "display:flex; align-items:center; justify-content:space-between; margin-top:14px";
  wrap.innerHTML = `
    <span id="requestsPageInfo" class="help-text"></span>
    <div style="display:flex; gap:8px">
      <button type="button" class="btn btn-paginate" id="requestsPrevBtn" style="width:100px">‹ Prev</button>
      <button type="button" class="btn btn-paginate" id="requestsNextBtn" style="width:100px">Next ›</button>
    </div>
  `;
  table.parentNode.insertBefore(wrap, table.nextSibling);
  document.getElementById("requestsPrevBtn").addEventListener("click", () => {
    if (MY_REQUESTS_PAGE > 0) { MY_REQUESTS_PAGE--; renderRequests(); }
  });
  document.getElementById("requestsNextBtn").addEventListener("click", () => {
    MY_REQUESTS_PAGE++;
    renderRequests();
  });
  return wrap;
}

function updateRequestsPaginationControls(totalCount) {
  const wrap = ensureRequestsPagination();
  if (!wrap) return;
  if (totalCount <= MY_REQUESTS_PAGE_SIZE) {
    wrap.style.display = "none";
    return;
  }
  wrap.style.display = "flex";
  const start = MY_REQUESTS_PAGE * MY_REQUESTS_PAGE_SIZE + 1;
  const end = Math.min((MY_REQUESTS_PAGE + 1) * MY_REQUESTS_PAGE_SIZE, totalCount);
  document.getElementById("requestsPageInfo").textContent = `Showing ${start}–${end} of ${totalCount}`;
  document.getElementById("requestsPrevBtn").disabled = MY_REQUESTS_PAGE === 0;
  document.getElementById("requestsNextBtn").disabled = end >= totalCount;
}

function renderRequests() {
  const body = document.getElementById("requestsBody");
  const empty = document.getElementById("noRequests");
  body.innerHTML = "";

  if (MY_REQUESTS_LIST.length === 0) {
    empty.style.display = "block";
    return;
  }

  ensureRequestsSearch();
  const query = (document.getElementById("requestsSearchInput") || {}).value.trim().toLowerCase() || "";
  const filtered = query
    ? MY_REQUESTS_LIST.filter(r => (r.leave_type || "").toLowerCase().includes(query) || (r.status || "").toLowerCase().includes(query))
    : MY_REQUESTS_LIST;

  notifyIfNoSearchResults(document.getElementById("requestsSearchInput"), query, filtered.length);
  empty.style.display = filtered.length ? "none" : "block";

  const start = MY_REQUESTS_PAGE * MY_REQUESTS_PAGE_SIZE;
  const pageItems = filtered.slice(start, start + MY_REQUESTS_PAGE_SIZE);

  for (const r of pageItems) {
    const tr = document.createElement("tr");
    const canCancel = r.status === "pending";
    const isHourly = r.leave_type === "hourly";
    const dateCell = isHourly
      ? `${fmtDate(r.start_date)} (${r.time_from ? r.time_from.slice(0,5) : "—"}–${r.time_to ? r.time_to.slice(0,5) : "—"})`
      : `${fmtDate(r.start_date)} → ${fmtDate(r.end_date)}`;
    const amountCell = isHourly ? `${r.hours_requested}h` : r.days_requested;
    tr.innerHTML = `
      <td>${dateCell}</td>
      <td>${amountCell}</td>
      <td style="text-transform:capitalize">${r.leave_type}</td>
      <td>${badgeFor(r.status)}</td>
      <td>${canCancel ? `<button class="btn btn-danger btn-sm" data-id="${r.id}" data-confirm-close="1">${t("cancelBtn")}</button>` : ""}</td>
    `;
    body.appendChild(tr);
  }
  updateRequestsPaginationControls(filtered.length);

  body.querySelectorAll("button[data-id]").forEach(btn => {
    btn.addEventListener("click", async () => {
      setBtnLoading(btn, true);
      const { error } = await db
        .from("leave_requests")
        .update({ status: "cancelled" })
        .eq("id", btn.dataset.id);
      if (error) { showToast(t("couldNotCancelToast")); setBtnLoading(btn, false); return; }
      showToast(t("requestCancelledToast"));
      await Promise.all([loadRequests(), loadBalance(), loadHourlyStats(), loadUnpaidStats()]);
    });
  });
}

document.getElementById("leaveType").addEventListener("change", (e) => {
  const isSick = e.target.value === "sick";
  const docLabel = document.getElementById("documentLabel");
  if (docLabel) docLabel.textContent = isSick ? t("attachDocRequiredLabel") : t("attachDocOptionalLabel");
});

// --- Apply for Hourly Leave (مغادرة) -------------------------------------
// Listener attached further down, after setupLeaveWizard() runs — that
// function dynamically rebuilds this whole panel (including this button),
// so attaching here first would bind to an element that gets discarded.
document.getElementById("closeHourlyLeaveBtn").addEventListener("click", () => {
  document.getElementById("hourlyLeaveOverlay").style.display = "none";
});

function updateHourlyPreview() {
  const from = document.getElementById("hourlyTimeFrom").value;
  const to = document.getElementById("hourlyTimeTo").value;
  const preview = document.getElementById("hourlyHoursPreview");
  if (!from || !to) { preview.textContent = ""; return; }
  const [fh, fm] = from.split(":").map(Number);
  const [th, tm] = to.split(":").map(Number);
  const hours = Math.round(((th * 60 + tm) - (fh * 60 + fm)) / 60 * 100) / 100;
  if (hours <= 0) { preview.textContent = t("endTimeBeforeStart") || "End time must be after start time."; return; }
  if (hours < 0.25) { preview.textContent = "The minimum hourly leave is 15 minutes."; return; }
  preview.textContent = `${hours} hour${hours === 1 ? "" : "s"} requested.`;
}
// Whatever picker UI the browser previously showed for <input type="time">
// couldn't be reliably restricted to :00/:30 (it kept offering every
// minute value in its own popup, regardless of the step attribute or any
// after-the-fact JS snapping). Switched to plain <select> dropdowns
// instead — they can only ever contain the options actually listed in the
// HTML, so there's no picker UI left to fight with.
["hourlyTimeFrom", "hourlyTimeTo"].forEach(id => {
  document.getElementById(id).addEventListener("change", updateHourlyPreview);
});

document.getElementById("hourlyLeaveForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = document.getElementById("hourlyLeaveError");
  errBox.classList.remove("show");

  const date = document.getElementById("hourlyDate").value;
  const time_from = document.getElementById("hourlyTimeFrom").value;
  const time_to = document.getElementById("hourlyTimeTo").value;
  const reason = document.getElementById("hourlyReason").value.trim();
  const fileInput = document.getElementById("hourlyDocument");
  const file = fileInput.files[0];

  const btn = document.getElementById("hourlyLeaveSubmitBtn");
  setBtnLoading(btn, true, t("submitting"));

  let document_path = null;
  if (file) {
    const safeName = file.name.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    document_path = `${ME.id}/${Date.now()}_${safeName}`;
    const { error: uploadError } = await db.storage.from("leave-documents").upload(document_path, file);
    if (uploadError) {
      setBtnLoading(btn, false);
      errBox.textContent = t("couldNotUploadDoc");
      errBox.classList.add("show");
      return;
    }
  }

  const { data, error } = await db.functions.invoke("clever-action", {
    body: { action: "submit_hourly_leave", date, time_from, time_to, reason: reason || null, document_path }
  });

  setBtnLoading(btn, false);

  if (error || (data && data.error)) {
    const msg = (data && data.error) ? data.error : t("somethingWrongSubmitting");
    errBox.textContent = msg;
    errBox.classList.add("show");
    showLimitExceededPopup(msg);
    return;
  }

  // Best-effort email to the supervisor — same as day-leave, doesn't block the UI.
  db.functions.invoke("clever-api", {
    body: { leave_request_id: data.request.id, type: "submitted" }
  }).catch(() => {});

  document.getElementById("hourlyLeaveOverlay").style.display = "none";
  showToast(t("leaveRequestSubmittedToast"));
  await Promise.all([loadRequests(), loadBalance(), loadHourlyStats(), loadUnpaidStats()]);
});

document.getElementById("leaveForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = document.getElementById("leaveError");
  errBox.classList.remove("show");

  const start_date = document.getElementById("startDate").value;
  const end_date = document.getElementById("endDate").value;
  const leave_type = document.getElementById("leaveType").value;
  const reason = document.getElementById("reason").value.trim();

  if (end_date < start_date) {
    errBox.textContent = t("endDateBeforeStart");
    errBox.classList.add("show");
    return;
  }

  const fileInput = document.getElementById("document");
  const file = fileInput.files[0];

  if (leave_type === "sick" && !file) {
    errBox.textContent = t("documentRequiredForSick");
    errBox.classList.add("show");
    return;
  }

  const btn = document.getElementById("applyBtn");
  setBtnLoading(btn, true, t("submitting"));

  let document_path = null;

  if (file) {
    const safeName = file.name.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    document_path = `${ME.id}/${Date.now()}_${safeName}`;
    const { error: uploadError } = await db.storage.from("leave-documents").upload(document_path, file);
    if (uploadError) {
      setBtnLoading(btn, false);
      errBox.textContent = t("couldNotUploadDoc");
      errBox.classList.add("show");
      showToast(t("couldNotUploadDoc"));
      return;
    }
  }

  const { data, error } = await db.functions.invoke("clever-action", {
    body: { action: "submit_leave_request", start_date, end_date, leave_type, reason: reason || null, document_path }
  });

  setBtnLoading(btn, false);

  if (error || (data && data.error)) {
    const msg = (data && data.error) ? data.error : t("somethingWrongSubmitting");
    errBox.textContent = msg;
    errBox.classList.add("show");
    showLimitExceededPopup(msg);
    return;
  }

  // Best-effort email to the supervisor — doesn't block the UI if it fails.
  db.functions.invoke("clever-api", {
    body: { leave_request_id: data.request.id, type: "submitted" }
  }).catch(() => {});

  document.getElementById("leaveForm").reset();
  fileInput.value = "";
  showToast(t("leaveRequestSubmittedToast"));
  await Promise.all([loadRequests(), loadBalance(), loadHourlyStats(), loadUnpaidStats()]);
});

function warningStatusBadge(status) {
  const cls = { draft: "cancelled", sent: "approved" }[status] || "cancelled";
  return `<span class="badge badge-${cls}">${t("warningStatus" + status[0].toUpperCase() + status.slice(1))}</span>`;
}

let DASHBOARD_WARNINGS = [];
let DOC_ALT_TEXT = "";
let DOC_LANG = "ar";

async function loadDashboardWarnings() {
  const { data, error } = await db
    .from("warnings")
    .select("*")
    .eq("employee_id", ME.id)
    .eq("status", "sent")
    .order("sent_at", { ascending: false });

  const body = document.getElementById("dashboardWarningsBody");
  const empty = document.getElementById("noDashboardWarnings");
  body.innerHTML = "";

  if (error || !data || data.length === 0) {
    empty.style.display = "block";
    return;
  }
  empty.style.display = "none";
  DASHBOARD_WARNINGS = data;

  for (const w of data) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${ME.full_name}</td>
      <td>${ME.file_number}</td>
      <td>${ME.client_company || "—"}</td>
      <td>${(w.reason || "").slice(0, 60)}${(w.reason || "").length > 60 ? "…" : ""}</td>
      <td>${warningStatusBadge(w.status)}${w.acknowledged_at ? ` <span class="badge badge-approved" style="margin-inline-start:6px" title="Acknowledged on ${fmtDate(w.acknowledged_at.slice(0,10))}">Acknowledged</span>` : ""}</td>
      <td>${fmtDate(w.sent_at ? w.sent_at.slice(0,10) : null)}</td>
      <td>
        <button type="button" class="btn btn-blue btn-sm" data-view-dash-warning="${w.id}">View Warning</button>
        ${w.status === "sent" && !w.acknowledged_at ? `<span style="display:block; margin-top:4px; font-size:11.5px; color:#A5402B; font-weight:600">Action needed</span>` : ""}
      </td>
    `;
    body.appendChild(tr);
  }
function ensureAckWarningBtn() {
  let btn = document.getElementById("ackWarningBtn");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.id = "ackWarningBtn";
    btn.className = "btn btn-primary btn-sm";
    btn.textContent = "Acknowledge";
    btn.style.marginInlineEnd = "8px";
    const closeBtn = document.getElementById("closeDocViewBtn");
    closeBtn.parentNode.insertBefore(btn, closeBtn);
  }
  return btn;
}

function ensureAckWarningNote() {
  let note = document.getElementById("ackWarningNote");
  if (!note) {
    note = document.createElement("div");
    note.id = "ackWarningNote";
    note.className = "success-msg";
    note.style.marginTop = "10px";
    note.style.fontWeight = "600";
    const display = document.getElementById("docTextDisplay");
    display.parentNode.insertBefore(note, display.nextSibling);
  }
  return note;
}

async function acknowledgeWarning(warning, btn) {
  setBtnLoading(btn, true);
  const { data, error } = await db.functions.invoke("clever-action", {
    body: { action: "acknowledge_warning", warning_id: warning.id }
  });
  setBtnLoading(btn, false);
  if (error || (data && data.error)) {
    showToast("Could not acknowledge this warning. Please try again.");
    return;
  }
  warning.acknowledged_at = new Date().toISOString();
  btn.style.display = "none";
  const note = ensureAckWarningNote();
  note.textContent = `Acknowledged on ${fmtDate(warning.acknowledged_at.slice(0,10))}`;
  note.classList.add("show");
  showToast("Warning acknowledged.");
  await loadDashboardWarnings();
}

  body.querySelectorAll("button[data-view-dash-warning]").forEach(btn => {
    btn.addEventListener("click", () => {
      const w = DASHBOARD_WARNINGS.find(x => x.id === btn.dataset.viewDashWarning);
      if (!w) return;
      const display = document.getElementById("docTextDisplay");
      display.textContent = w.warning_text || w.reason;
      DOC_ALT_TEXT = w.warning_text_alt || "";
      DOC_LANG = w.language === "en" ? "en" : "ar";
      display.dir = DOC_LANG === "ar" ? "rtl" : "ltr";
      display.style.textAlign = DOC_LANG === "ar" ? "right" : "left";
      const convertBtn = document.getElementById("docConvertBtn");
      convertBtn.style.display = DOC_ALT_TEXT ? "" : "none";
      convertBtn.textContent = DOC_LANG === "ar" ? t("convertToEnglishBtn") : t("convertToArabicBtn");

      // Pending acknowledgment: show Acknowledge alongside Close. Once
      // acknowledged, only Close remains, with a clear confirmation note.
      const ackBtn = ensureAckWarningBtn();
      const needsAck = w.status === "sent" && !w.acknowledged_at;
      ackBtn.style.display = needsAck ? "" : "none";
      ackBtn.onclick = () => acknowledgeWarning(w, ackBtn);

      const ackNote = ensureAckWarningNote();
      if (w.acknowledged_at) {
        ackNote.textContent = `Acknowledged on ${fmtDate(w.acknowledged_at.slice(0,10))}`;
        ackNote.classList.add("show");
      } else {
        ackNote.classList.remove("show");
      }

      document.getElementById("docViewOverlay").style.display = "flex";
    });
  });
}
document.getElementById("closeDocViewBtn").addEventListener("click", () => {
  document.getElementById("docViewOverlay").style.display = "none";
});
document.getElementById("docConvertBtn").addEventListener("click", () => {
  const display = document.getElementById("docTextDisplay");
  const current = display.textContent;
  display.textContent = DOC_ALT_TEXT;
  DOC_ALT_TEXT = current;
  DOC_LANG = DOC_LANG === "ar" ? "en" : "ar";
  display.dir = DOC_LANG === "ar" ? "rtl" : "ltr";
  display.style.textAlign = DOC_LANG === "ar" ? "right" : "left";
  document.getElementById("docConvertBtn").textContent = DOC_LANG === "ar" ? t("convertToEnglishBtn") : t("convertToArabicBtn");
});

function checkNewContractPopup(contract) {
  const seenKey = `fwx_seenNewContract_${ME.id}_${contract.id}_${contract.updated_at || ""}`;
  if (sessionStorage.getItem(seenKey)) return;
  document.getElementById("newContractOverlay").style.display = "flex";
  sessionStorage.setItem(seenKey, "1");
}
document.getElementById("closeNewContractBtn").dataset.skipConfirm = "1";
document.getElementById("closeNewContractBtn").addEventListener("click", () => {
  document.getElementById("newContractOverlay").style.display = "none";
});

async function checkNewDocsNotification() {
  const contractBox = document.getElementById("contractNotification");
  const warningBox = document.getElementById("warningNotification");
  const expiringBox = document.getElementById("contractExpiringNotification");

  // Employee-facing heads-up when their own signed contract is entering
  // its final week — separate from the admin's 30-day reminder, and
  // scoped to only this employee's own contract via RLS.
  const today = new Date();
  const in7Days = new Date();
  in7Days.setDate(today.getDate() + 7);
  const todayIso = today.toISOString().slice(0, 10);
  const in7Iso = in7Days.toISOString().slice(0, 10);
  const { data: expiringContracts } = await db
    .from("contracts")
    .select("id, end_date, updated_at")
    .eq("employee_id", ME.id)
    .eq("status", "signed")
    .gte("end_date", todayIso)
    .lte("end_date", in7Iso)
    .order("end_date", { ascending: true });

  if (expiringContracts && expiringContracts.length > 0) {
    const soonest = expiringContracts[0];
    expiringBox.textContent = `⚠ Your contract is set to expire on ${fmtDate(soonest.end_date)}. Please contact HR if you have questions about renewal.`;
    expiringBox.style.display = "block";
  } else {
    expiringBox.style.display = "none";
  }

  // Any contract visible to this employee via RLS is already shared/commented/signed.
  // We only need to flag it if it's awaiting the employee's attention.
  const { data: contracts } = await db.from("contracts").select("id, status, updated_at").eq("employee_id", ME.id).in("status", ["shared", "commented"]);
  if (contracts && contracts.length > 0) {
    contractBox.textContent = t("notifNewContract");
    contractBox.style.display = "block";
    // Only the centered popup is reserved for a genuinely new share from
    // admin — "commented" just means the employee is waiting on their own
    // follow-up, which doesn't need an intrusive popup.
    const freshlyShared = contracts.find(c => c.status === "shared");
    if (freshlyShared) checkNewContractPopup(freshlyShared);
  } else {
    contractBox.style.display = "none";
  }

  const lastSeenKey = `fwx_lastSeenWarnings_${ME.id}`;
  const lastSeen = localStorage.getItem(lastSeenKey);
  const { data: warnings } = await db.from("warnings").select("sent_at").eq("employee_id", ME.id).eq("status", "sent").order("sent_at", { ascending: false });
  const newWarnings = (warnings || []).filter(w => !lastSeen || (w.sent_at && new Date(w.sent_at) > new Date(lastSeen)));
  if (newWarnings.length > 0) {
    warningBox.textContent = tv("notifNewWarnings", { n: newWarnings.length });
    warningBox.style.display = "block";

    // Show the popup once per distinct "latest new warning" — won't nag on
    // every page load, but re-appears if a genuinely newer warning arrives.
    const latestNewTs = newWarnings[0].sent_at;
    const popupSeenKey = `fwx_warningPopupSeen_${ME.id}`;
    if (sessionStorage.getItem(popupSeenKey) !== latestNewTs) {
      document.getElementById("newWarningPopupText").textContent = tv("notifNewWarnings", { n: newWarnings.length });
      document.getElementById("newWarningOverlay").style.display = "flex";
      sessionStorage.setItem(popupSeenKey, latestNewTs);
    }
  } else {
    warningBox.style.display = "none";
  }
}
document.getElementById("closeNewWarningBtn").dataset.skipConfirm = "1";
document.getElementById("closeNewWarningBtn").addEventListener("click", () => {
  document.getElementById("newWarningOverlay").style.display = "none";
});

// Shown whenever a leave submission (annual/sick/hourly) is rejected for
// exceeding an available balance or a cap — more attention-grabbing than
// the inline error text alone, since missing a rejected submission means
// the employee might assume it went through when it didn't.
function showLimitExceededPopup(message) {
  document.getElementById("limitExceededPopupText").textContent = message;
  document.getElementById("limitExceededOverlay").style.display = "flex";
}
document.getElementById("closeLimitExceededBtn").addEventListener("click", () => {
  document.getElementById("limitExceededOverlay").style.display = "none";
});

// ================= Apply for Leave wizard =================
// Reuses the existing #leaveForm and its fields/submit logic exactly as
// they already work — this just adds a guided, step-by-step way to fill
// them in. No submission logic is duplicated here.
(function setupLeaveWizard() {
  const originalPanel = document.getElementById("leaveForm").closest(".panel");
  if (!originalPanel) return;
  originalPanel.style.display = "none";

  const trigger = document.createElement("div");
  trigger.className = "panel";
  trigger.innerHTML = `
    <h2 style="margin:0 0 10px">Apply for leave</h2>
    <p class="help-text" style="margin:0 0 16px">Request annual, sick, or other leave in a few quick steps.</p>
    <button type="button" class="btn btn-blue" id="openLeaveWizardBtn" style="max-width:220px">Apply for Vacation</button>
    <button type="button" class="btn btn-blue" id="openHourlyLeaveBtn" style="max-width:220px; margin-inline-start:10px">Apply for Hourly Leave</button>
  `;
  originalPanel.parentNode.insertBefore(trigger, originalPanel);
  document.getElementById("openHourlyLeaveBtn").addEventListener("click", () => {
    document.getElementById("hourlyLeaveForm").reset();
    document.getElementById("hourlyHoursPreview").textContent = "";
    document.getElementById("hourlyLeaveError").classList.remove("show");
    updateHourlyTexts();
    document.getElementById("hourlyLeaveOverlay").style.display = "flex";
  });

  const overlay = document.createElement("div");
  overlay.id = "leaveWizardOverlay";
  overlay.className = "modal-overlay";
  overlay.style.display = "none";
  overlay.innerHTML = `
    <div class="modal-box" style="max-width:480px">
      <h2 id="leaveWizardTitle" style="margin:0 0 4px"></h2>
      <p class="help-text" id="leaveWizardStepCounter" style="margin:0 0 18px"></p>
      <div id="leaveWizardBody"></div>
      <div class="error-msg" id="leaveWizardError"></div>
      <div style="display:flex; gap:10px; margin-top:20px">
        <button type="button" class="btn btn-danger" id="leaveWizardCancelBtn" data-skip-confirm="1" style="width:120px">Cancel</button>
        <button type="button" class="btn btn-blue" id="leaveWizardBackBtn" style="width:120px; display:none">‹ Back</button>
        <button type="button" class="btn btn-blue" id="leaveWizardSkipBtn" style="width:120px; display:none">Skip</button>
        <button type="button" class="btn btn-blue" id="leaveWizardNextBtn" style="width:160px">Next ›</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  // Independent state, kept separate from the original (now-hidden) form.
  // Values only get copied into the real form at the very last step, right
  // before submitting — the original form and its fields are never touched
  // or moved, so nothing about its existing validation/upload/reset logic
  // needs to change.
  const LW = {
    stepIndex: 0,
    values: { type: "annual", start_date: "", end_date: "", reason: "", file: null },
  };

  function lwField(id, labelText, inputHtml) {
    return `<label for="${id}">${labelText}</label>${inputHtml}`;
  }

  // Live preview as the employee picks dates — shows how many days that
  // range represents and compares it against their actual current
  // balance (fetched fresh, same numbers the server will check at
  // submission time), so they see a problem immediately instead of only
  // after submitting and getting rejected.
  async function lwUpdateDatesPreview() {
    const preview = document.getElementById("lw_days_preview");
    if (!preview) return;
    const startEl = document.getElementById("lw_start");
    const endEl = document.getElementById("lw_end");
    if (!startEl || !endEl || !startEl.value || !endEl.value) { preview.textContent = ""; return; }
    if (endEl.value < startEl.value) { preview.textContent = ""; return; }

    const days = Math.round((new Date(endEl.value) - new Date(startEl.value)) / (1000 * 60 * 60 * 24)) + 1;

    if (LW.values.type !== "annual" && LW.values.type !== "sick") {
      preview.textContent = `${days} day${days === 1 ? "" : "s"} requested.`;
      preview.style.color = "";
      return;
    }

    const { data: bal } = await db
      .from("leave_balances_calendar_year")
      .select("remaining, sick_remaining")
      .eq("employee_id", ME.id)
      .maybeSingle();
    const available = bal ? (LW.values.type === "annual" ? bal.remaining : bal.sick_remaining) : 0;

    if (days > available) {
      preview.innerHTML = `<strong>${days} day${days === 1 ? "" : "s"} requested — this exceeds your available balance of ${available} day${available === 1 ? "" : "s"}.</strong> You can still try to proceed, but it will be rejected unless you adjust the dates.`;
      preview.style.color = "#B3261E";
    } else {
      preview.textContent = `${days} day${days === 1 ? "" : "s"} requested (${available} available).`;
      preview.style.color = "";
    }
  }

  const LW_STEPS = [
    {
      key: "type", title: "Leave type",
      render(container) {
        container.innerHTML = lwField("lw_type", t("typeLabel"), `
          <select id="lw_type">
            <option value="annual" ${LW.values.type === "annual" ? "selected" : ""}>${t("typeAnnual")}</option>
            <option value="sick" ${LW.values.type === "sick" ? "selected" : ""}>${t("typeSick")}</option>
            <option value="unpaid" ${LW.values.type === "unpaid" ? "selected" : ""}>${t("typeUnpaid")}</option>
            <option value="other" ${LW.values.type === "other" ? "selected" : ""}>${t("typeOther")}</option>
          </select>
        `);
      },
      save() { LW.values.type = document.getElementById("lw_type").value; },
      valid() { return true; },
    },
    {
      key: "dates", title: "Dates",
      render(container) {
        container.innerHTML = `
          <div class="field-row">
            <div>${lwField("lw_start", t("startDateLabel"), `<input type="date" id="lw_start" value="${LW.values.start_date}">`)}</div>
            <div>${lwField("lw_end", t("endDateLabel"), `<input type="date" id="lw_end" value="${LW.values.end_date}">`)}</div>
          </div>
          <p class="help-text" id="lw_days_preview" style="margin-top:8px"></p>
        `;
        const updatePreview = () => lwUpdateDatesPreview();
        document.getElementById("lw_start").addEventListener("input", updatePreview);
        document.getElementById("lw_end").addEventListener("input", updatePreview);
        updatePreview();
      },
      save() {
        LW.values.start_date = document.getElementById("lw_start").value;
        LW.values.end_date = document.getElementById("lw_end").value;
      },
      valid() {
        const s = document.getElementById("lw_start").value;
        const e = document.getElementById("lw_end").value;
        return !!s && !!e && e >= s;
      },
      errorMsg: "Please select a valid date range (end date on or after the start date).",
    },
    {
      key: "reason", title: "Reason (optional)", skippable: true,
      render(container) {
        container.innerHTML = lwField("lw_reason", t("reasonOptionalLabel"), `<textarea id="lw_reason" rows="3">${LW.values.reason}</textarea>`);
      },
      save() { LW.values.reason = document.getElementById("lw_reason").value.trim(); },
      valid() { return true; },
    },
    {
      key: "document", title: "Attach supporting document",
      render(container) {
        const isSick = LW.values.type === "sick";
        container.innerHTML = `
          <p class="help-text" style="margin:0 0 10px">${isSick
            ? "A supporting document is required for sick leave."
            : "Attach a supporting document if you have one. This is optional — click Skip if you don't want to attach anything."}</p>
          <label for="lw_document">${isSick ? t("attachDocRequiredLabel") : t("attachDocOptionalLabel")}</label>
          <input type="file" id="lw_document" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx">
        `;
        document.getElementById("lw_document").addEventListener("change", (e) => {
          LW.values.file = e.target.files[0] || null;
        });
      },
      save() {},
      valid() { return LW.values.type !== "sick" || !!LW.values.file; },
      skippable() { return LW.values.type !== "sick"; },
      errorMsg: "A supporting document is required for sick leave.",
    },
    {
      key: "review", title: "Review",
      render(container) {
        const typeLabels = { annual: "Annual", sick: "Sick", unpaid: "Unpaid", other: "Other" };
        container.innerHTML = `
          <div style="font-size:13.5px; line-height:1.9">
            <p><strong>Type:</strong> ${typeLabels[LW.values.type] || LW.values.type}</p>
            <p><strong>Start date:</strong> ${LW.values.start_date || "—"}</p>
            <p><strong>End date:</strong> ${LW.values.end_date || "—"}</p>
            <p><strong>Reason:</strong> ${LW.values.reason ? LW.values.reason : "—"}</p>
            <p><strong>Document:</strong> ${LW.values.file ? LW.values.file.name : "None"}</p>
          </div>
        `;
      },
      save() {},
      valid() { return true; },
    },
  ];

  function lwShowError(msg) {
    const box = document.getElementById("leaveWizardError");
    box.textContent = msg;
    box.classList.add("show");
  }

  function lwRenderCurrentStep() {
    const stepDef = LW_STEPS[LW.stepIndex];
    document.getElementById("leaveWizardStepCounter").textContent = `Step ${LW.stepIndex + 1} of ${LW_STEPS.length}`;
    document.getElementById("leaveWizardTitle").textContent = "Apply for Vacation";
    document.getElementById("leaveWizardError").classList.remove("show");

    const body = document.getElementById("leaveWizardBody");
    body.innerHTML = "";
    stepDef.render(body);

    document.getElementById("leaveWizardBackBtn").style.display = LW.stepIndex === 0 ? "none" : "";

    const isSkippable = typeof stepDef.skippable === "function" ? stepDef.skippable() : !!stepDef.skippable;
    document.getElementById("leaveWizardSkipBtn").style.display = isSkippable ? "" : "none";

    const isLast = LW.stepIndex === LW_STEPS.length - 1;
    document.getElementById("leaveWizardNextBtn").textContent = isLast ? "Submit request" : "Next ›";
  }

  function lwSubmit() {
    // Bridge collected values into the real (hidden) form fields, then
    // submit it through its existing, unmodified logic.
    document.getElementById("startDate").value = LW.values.start_date;
    document.getElementById("endDate").value = LW.values.end_date;
    document.getElementById("leaveType").value = LW.values.type;
    document.getElementById("reason").value = LW.values.reason;

    const fileInput = document.getElementById("document");
    if (LW.values.file) {
      const dt = new DataTransfer();
      dt.items.add(LW.values.file);
      fileInput.files = dt.files;
    } else {
      fileInput.value = "";
    }

    document.getElementById("leaveWizardOverlay").style.display = "none";
    document.getElementById("leaveForm").requestSubmit();
  }

  document.getElementById("openLeaveWizardBtn").addEventListener("click", () => {
    LW.stepIndex = 0;
    LW.values = { type: "annual", start_date: "", end_date: "", reason: "", file: null };
    document.getElementById("leaveWizardOverlay").style.display = "flex";
    lwRenderCurrentStep();
  });

  document.getElementById("leaveWizardBackBtn").addEventListener("click", () => {
    const stepDef = LW_STEPS[LW.stepIndex];
    if (stepDef.save) stepDef.save();
    LW.stepIndex = Math.max(0, LW.stepIndex - 1);
    lwRenderCurrentStep();
  });

  document.getElementById("leaveWizardCancelBtn").addEventListener("click", async () => {
    document.getElementById("leaveWizardOverlay").style.display = "none";
    const confirmed = await showCloseConfirm();
    if (!confirmed) {
      document.getElementById("leaveWizardOverlay").style.display = "flex";
    }
  });

  document.getElementById("leaveWizardSkipBtn").addEventListener("click", () => {
    const isLast = LW.stepIndex === LW_STEPS.length - 1;
    if (isLast) { lwSubmit(); return; }
    const stepDef = LW_STEPS[LW.stepIndex];
    if (stepDef.save) stepDef.save();
    LW.stepIndex++;
    lwRenderCurrentStep();
  });

  document.getElementById("leaveWizardNextBtn").addEventListener("click", () => {
    const stepDef = LW_STEPS[LW.stepIndex];
    if (stepDef.save) stepDef.save();
    if (!stepDef.valid()) {
      lwShowError(stepDef.errorMsg || "Please complete this step before continuing.");
      return;
    }
    const isLast = LW.stepIndex === LW_STEPS.length - 1;
    if (isLast) { lwSubmit(); return; }
    LW.stepIndex++;
    lwRenderCurrentStep();
  });
})();

// Surfaces a "contract not renewing" / "contract renewed" notification
// as an actual pop-up, one at a time, rather than only living quietly in
// the Notifications tab — these are significant enough news that the
// employee shouldn't have to go looking for them.
async function checkContractStatusPopup() {
  try {
    const { data, error } = await db
      .from("notifications")
      .select("id, type, title, message")
      .eq("employee_id", ME.id)
      .in("type", ["contract_not_renewing", "contract_renewed"])
      .eq("read", false)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return;

    document.getElementById("contractStatusPopupIcon").textContent = data.type === "contract_not_renewing" ? "⚠️" : "📄";
    document.getElementById("contractStatusPopupTitle").textContent = data.title;
    document.getElementById("contractStatusPopupMsg").textContent = data.message;
    document.getElementById("contractStatusPopupOverlay").style.display = "flex";

    document.getElementById("contractStatusPopupCloseBtn").onclick = () => {
      document.getElementById("contractStatusPopupOverlay").style.display = "none";
      db.from("notifications").update({ read: true }).eq("id", data.id).then(() => {});
    };
  } catch (err) {
    console.error("checkContractStatusPopup: unexpected error", err);
  }
}

(async () => {
  ME = await requireSession("staff");
  if (!ME) return;

  let supervisorName = "—";
  if (ME.supervisor_id) {
    const { data: sup } = await db.from("employees").select("full_name").eq("id", ME.supervisor_id).maybeSingle();
    if (sup) supervisorName = sup.full_name;
  }

  document.getElementById("whoami").innerHTML = `
    ${ME.full_name} · #${ME.file_number}<br>
    <span style="opacity:.7">${ME.client_company || ""}</span><br>
    <span style="opacity:.7">${t("colHiringDate")}: ${fmtDate(ME.hiring_date)}</span><br>
    <span style="opacity:.7">${t("colSupervisor")}: ${supervisorName}</span>
  `;
  document.getElementById("deptLine").textContent = ME.department ? `${ME.department}` : "";
  document.getElementById("statHiringDate").textContent = fmtDate(ME.hiring_date);
  startLocationSharing();
  await Promise.all([loadBalance(), loadHourlyStats(), loadUnpaidStats(), loadRequests(), checkNewDocsNotification(), loadDashboardWarnings()]);
  checkContractStatusPopup();
})();
