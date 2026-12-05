"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { initials, colorFor, pktLocalInputToISO, fmtLocalAndPKT, submissionFilename, rubricForWeek, weekNeedsVideo, isFinalWeek } from "../_lib";
import Flag from "@/app/_components/Flag";
import { COUNTRIES, dialFor } from "@/lib/countries";
import { uploadToR2, downloadFromR2, deleteFromR2 } from "@/lib/r2client";
import { notifyUser, broadcastEmail, emailSelf } from "@/lib/notify";
import PasswordInput from "./PasswordInput";
import { SubmissionFeedbackCard, attemptLabelFor, groupAttemptsByWeek, mergeSubmissionAttempts } from "./SubmissionFeedback";
import AdminNavigation, { ADMIN_NAV_GROUPS } from "./AdminNavigation";
import { cohortOf } from "@/lib/cohort";
import dynamic from "next/dynamic";

// Phase 16: code-split the admin sub-panels — each tab's bundle loads only when the tab is opened, so the
// main AdminPanel chunk no longer carries all nine. Client-only (these were never server-rendered).
const _panelLoading = () => <p className="font-mono text-xs text-neutral-500 p-4">Loading…</p>;
const InterventionsPanel = dynamic(() => import("./InterventionsPanel"), { ssr: false, loading: _panelLoading });
const CompetencyMatrix = dynamic(() => import("./CompetencyMatrix"), { ssr: false, loading: _panelLoading });
const ResourceManager = dynamic(() => import("./ResourceManager"), { ssr: false, loading: _panelLoading });
const OfficeHoursAdmin = dynamic(() => import("./OfficeHoursAdmin"), { ssr: false, loading: _panelLoading });
const SimilarityReview = dynamic(() => import("./SimilarityReview"), { ssr: false, loading: _panelLoading });
const OpportunitiesAdmin = dynamic(() => import("./OpportunitiesAdmin"), { ssr: false, loading: _panelLoading });
const PostsAdmin = dynamic(() => import("./PostsAdmin"), { ssr: false, loading: _panelLoading });
const ClientRequestsAdmin = dynamic(() => import("./ClientRequestsAdmin"), { ssr: false, loading: _panelLoading });
const FeatureFlagsAdmin = dynamic(() => import("./FeatureFlagsAdmin"), { ssr: false, loading: _panelLoading });
const CohortApplicationsAdmin = dynamic(() => import("./CohortApplicationsAdmin"), { ssr: false, loading: _panelLoading });
const ReferralAdmin = dynamic(() => import("./ReferralAdmin"), { ssr: false, loading: _panelLoading });

// Canned mentor feedback — quick presets in the grade dialog (admin can still edit).
const CANNED_APPROVE = [
  "Solid work — clean methodology and clear reporting.",
  "Approved. Good use of tooling and well-documented steps.",
  "Great findings with a reproducible PoC. Keep it up.",
];
const CANNED_REJECT = [
  "Missing reproduction steps — add exact commands and screenshots.",
  "Scope incomplete — several required items are not addressed.",
  "Report lacks impact/remediation — please expand and resubmit.",
  "Formatting/readability needs work — structure your writeup.",
];

// Same strength policy as signup.
const PW_RULES = [
  { label: "12+ characters", test: (p) => p.length >= 12 },
  { label: "an uppercase letter", test: (p) => /[A-Z]/.test(p) },
  { label: "a lowercase letter", test: (p) => /[a-z]/.test(p) },
  { label: "a number", test: (p) => /[0-9]/.test(p) },
  { label: "a symbol", test: (p) => /[^A-Za-z0-9]/.test(p) },
];

// One submissions table row — shared by the grouped + unassigned tables.
function SubRow({ s, selected, onToggle, onGrade, onDownload, onHistory, onFeedbackView, isFounder }) {
  const canSelect = s.status !== "approved";
  const decided = s.status === "approved" || s.status === "rejected"; // disable Approve/Reject once acted on
  // Once graded, a regular admin can no longer change the verdict. A FOUNDER may override a decided
  // submission and flip it (approve↔reject) — only the opposite-verdict button stays live, so the
  // button that matches the current status is still disabled (nothing to change).
  const approveDisabled = decided && (s.status === "approved" || !isFounder);
  const rejectDisabled = decided && (s.status === "rejected" || !isFounder);
  return (
    <tr className="border-t border-blood/10 hover:bg-ink-900/40 transition">
      <td className="px-4 py-3">
        {canSelect && (
          <input type="checkbox" checked={selected} onChange={() => onToggle(s.id)} className="accent-blood cursor-pointer" title="Select for bulk approve" />
        )}
      </td>
      <td className="px-4 py-3 text-white">{s.profiles?.display_name || "—"}</td>
      <td className="px-4 py-3 text-neutral-300">W{s.tasks?.week} · {s.tasks?.title}</td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          {s.file_path
            ? <button onClick={() => onDownload(s.file_path, submissionFilename({ name: s.profiles?.display_name || s.profiles?.full_name, memberId: s.profiles?.member_id, week: s.tasks?.week }), { inline: true })} className="text-blood hover:underline inline-flex items-center gap-1"><span>📄</span><span>{s.file_name || "download"}</span></button>
            : <span className="text-neutral-600">—</span>}
          {isFinalWeek(s.tasks?.week) && (
            s.video_url
              ? <a href={s.video_url} target="_blank" rel="noopener noreferrer" className="text-[#38bdf8] hover:underline inline-flex items-center gap-1" title="Open the intern's video demonstration"><span>▶</span><span>video</span></a>
              : <span className="text-amber-400 text-[10px] uppercase tracking-widest" title="Final task is missing its video demonstration link">no video</span>
          )}
          <button onClick={() => onHistory(s)} className="text-[10px] uppercase tracking-widest text-neutral-500 hover:text-blood" title="Version history">history</button>
          {s.graded_at && (
            <button onClick={() => onFeedbackView(s)} className="text-[10px] uppercase tracking-widest text-[#38bdf8] hover:text-white" title="View marks and feedback in the portal">marks &amp; feedback</button>
          )}
        </div>
      </td>
      <td className="px-4 py-3">
        <span className={s.status === "approved" ? "text-[#34d399]" : s.status === "rejected" ? "text-blood" : "text-amber-400"}>{s.status}</span>
      </td>
      <td className="px-4 py-3 text-neutral-400 whitespace-nowrap text-xs">{fmtLocalAndPKT(s.submitted_at)}</td>
      <td className="px-4 py-3">
        <div className="flex gap-2">
          <button
            disabled={approveDisabled}
            onClick={() => onGrade(s, "approved")}
            title={isFounder && s.status === "rejected" ? "Founder override — change verdict to Approved" : undefined}
            className="text-xs uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition disabled:opacity-40 disabled:pointer-events-none"
          >
            {isFounder && s.status === "rejected" ? "→ Approve" : "Approve"}
          </button>
          <button
            disabled={rejectDisabled}
            onClick={() => onGrade(s, "rejected")}
            title={isFounder && s.status === "approved" ? "Founder override — change verdict to Rejected" : undefined}
            className="text-xs uppercase tracking-widest border border-blood text-blood px-3 py-1 rounded-sm hover:bg-blood hover:text-ink-950 transition disabled:opacity-40 disabled:pointer-events-none"
          >
            {isFounder && s.status === "approved" ? "→ Reject" : "Reject"}
          </button>
        </div>
      </td>
    </tr>
  );
}

// Table header cells shared by both submission tables (leading checkbox column).
function SubHead() {
  return (
    <thead className="bg-ink-900/60 text-neutral-500 uppercase text-xs tracking-widest border-b border-blood/10">
      <tr>
        <th className="text-left px-4 py-2.5 w-8"></th>
        <th className="text-left px-4 py-2.5">Student</th>
        <th className="text-left px-4 py-2.5">Task</th>
        <th className="text-left px-4 py-2.5">File</th>
        <th className="text-left px-4 py-2.5">Status</th>
        <th className="text-left px-4 py-2.5">Submitted</th>
        <th className="text-left px-4 py-2.5">Grade</th>
      </tr>
    </thead>
  );
}

// Compact week picker shared by the task list, submissions, and founder report. Keeping one week
// open at a time prevents those sections from growing into a single page-long list.
function WeekSelector({ weeks, value, onChange, countForWeek, itemLabel, ariaLabel }) {
  if (weeks.length === 0) return null;
  return (
    <div className="mb-4">
      <p className="mb-2 font-mono text-[10px] uppercase tracking-widest text-neutral-500">Choose a week</p>
      <div className="flex gap-2 overflow-x-auto pb-1" aria-label={ariaLabel}>
        {weeks.map((week) => {
          const active = String(value) === String(week);
          const count = countForWeek(week);
          return (
            <button
              key={week}
              type="button"
              onClick={() => onChange(String(week))}
              aria-pressed={active}
              className={`shrink-0 rounded-sm border px-3 py-2 text-left font-mono transition ${active ? "border-blood bg-blood/15 text-white" : "border-neutral-800 text-neutral-400 hover:border-neutral-600 hover:text-white"}`}
            >
              <span className="block text-xs font-bold">Week {week}</span>
              <span className={`mt-0.5 block text-[9px] uppercase tracking-widest ${active ? "text-blood" : "text-neutral-600"}`}>
                {count} {count === 1 ? itemLabel : `${itemLabel}s`}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Human labels for portal-issue categories (mirrors ProfileScreen).
const ISSUE_LABELS = { bug: "Bug", ui: "Display", access: "Access", account: "Account", other: "Other" };

// Weekly Task Report status vocabulary — one resolved standing per intern per task, driving the
// label + colour in the single flat roster table below. Order here is also the summary-chip order.
const REPORT_STATUS_META = {
  approved:  { label: "Approved",            emoji: "✅", tone: "text-[#34d399]" },
  pending:   { label: "Pending review",      emoji: "⏳", tone: "text-amber-400" },
  rejected:  { label: "Rejected",            emoji: "⛔", tone: "text-blood" },
  extension: { label: "Extension requested", emoji: "🕓", tone: "text-[#38bdf8]" },
  missing:   { label: "No submission",       emoji: "❌", tone: "text-neutral-400" },
};

function normalizedSubmissionName(name = "") {
  return name
    .toLowerCase()
    .replace(/\.(pdf|docx|doc)$/i, "")
    .replace(/\b(copy|final|updated|new|latest|submission|report|task)\b/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

function gradeValue(v) {
  return v == null ? "-" : String(Number(v));
}

function downloadCsv(filename, headers, rows) {
  const esc = (value) => {
    const text = String(value ?? "");
    // Prevent spreadsheet formula execution for user-controlled cells (names, email, and phone).
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const csv = [headers, ...rows].map((row) => row.map(esc).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

// last_active is a 'YYYY-MM-DD' PKT date string from get_login_streaks(); describe it relative to today (PKT).
function streakDaysAgo(lastActive) {
  if (!lastActive) return "never";
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
  if (lastActive === today) return "today";
  const diff = Math.round((new Date(today + "T00:00:00Z") - new Date(lastActive + "T00:00:00Z")) / 86400000);
  if (diff === 1) return "yesterday";
  return diff > 0 ? `${diff}d ago` : "today";
}

// Compact absolute date+time for last-login / last-active columns.
function fmtDT(ts) {
  if (!ts) return "—";
  try { return new Date(ts).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }); } catch { return "—"; }
}

// Compact streak indicator: green dot = active today, amber = streak alive (missed today, not a full day),
// grey = no active streak. Shared by the engagement roster, members table, and profile modal.
function StreakBadge({ s }) {
  const cur = s?.current_streak || 0;
  const active = !!s?.active_today;
  return (
    <span className="inline-flex items-center gap-1.5" title={s ? `Current ${cur} · longest ${s.longest_streak} · ${s.total_days} active days · last sign-in ${fmtDT(s.last_login)} · last active ${fmtDT(s.last_active_at)}` : "No logins recorded yet"}>
      <span className={`w-1.5 h-1.5 rounded-full ${active ? "bg-[#34d399]" : cur > 0 ? "bg-amber-400" : "bg-neutral-700"}`} />
      <span className={cur > 0 ? "text-white" : "text-neutral-600"}>{cur > 0 ? `🔥 ${cur}` : "—"}</span>
    </span>
  );
}

// Founder → Weekly Task Report: category-specific emails to interns whose standing on a task is
// rejected, an approved extension, or no submission. Every email opens with a compulsory-reply
// notice (below); the per-task detail — and, for extensions, each task's granted deadline — is
// injected per recipient. Sent via /api/notify (the server resolves each address; never the client).
const EMAIL_REPLY_NOTICE = "Replying to this email is compulsory. If you do not reply, you will be removed.";
const CATEGORY_EMAIL = {
  rejected: {
    label: "Rejected",
    subject: "Action needed: resubmit your ZeroDay Reapers task",
    message: "One or more of your submissions were reviewed and rejected. You'll have to resubmit your submission by applying for an extension in the portal, inside the Tasks section.",
    heading: "Submission(s) to resubmit:",
  },
  extension: {
    label: "Extension requested",
    subject: "Your extended ZeroDay Reapers deadline",
    message: "You have been granted extra time. You must submit your submission by your extended deadline shown below — this is compulsory. Keep in mind: once the next week begins, you'll have to submit the current and all previous submissions by the deadline of the most recent task week.",
    heading: "Your extended deadline(s):",
  },
  missing: {
    label: "No submission",
    subject: "Missing submission — action required",
    message: "We have not received any submission from you for the task(s) below. You'll have to submit all your submissions by applying for an extension in the portal, inside the Tasks section. If you do not comply by the Week 3 deadline, you will be removed effective immediately, without any prior warning.",
    heading: "Missing submission(s):",
  },
};

// Format a timestamptz/ISO string as a compact PKT label for the fee-grace UI.
const fmtPkt = (iso) =>
  iso ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)) + " PKT" : "";

const PAYMENT_REMINDER_SUBJECT = "Urgent: Final deadline to submit your internship fee proof";
// Editable default body for the payment-proof reminder. {{first_name}}, {{hours}} and {{deadline}}
// are filled in per recipient by /api/email/payment-proof-reminder when an admin edits & sends.
const PAYMENT_REMINDER_MESSAGE = `Hi {{first_name}},

Our records show that we still have not received your internship fee payment proof. The original deadline was the end of Week 3.

As a final courtesy, you have {{hours}} hours from this email, until {{deadline}}, to complete the payment and upload valid proof in Portal → Profile.

After this grace period, accounts that still have no payment proof will be automatically removed by the portal's enforcement agent, without another individual warning or a separate manual review for each account.

Because the requirement and original deadline were communicated at the start of the internship, the administration cannot guarantee reinstatement or accept responsibility for access removed because proof was not submitted on time.

If you have already paid, upload the proof immediately. If you believe this notice is incorrect, reply before the grace period ends.

Regards,
ZeroDay Reapers`;

export default function AdminPanel({ onBack, me, setMe, online: externalOnline }) {
  const [domains, setDomains] = useState([]);
  const [members, setMembers] = useState([]);
  const [announcements, setAnnouncements] = useState([]);
  const [ann, setAnn] = useState({ title: "", body: "", link: "" });
  const [annFile, setAnnFile] = useState(null);  // optional announcement attachment
  const [annBusy, setAnnBusy] = useState(false); // uploading + posting
  const [annEmail, setAnnEmail] = useState(true); // email all students on post (admin can opt out per-announcement)
  const [name, setName] = useState(me?.display_name || "");
  const [tasks, setTasks] = useState([]);
  const [subs, setSubs] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]); // global message counts
  const [extReqs, setExtReqs] = useState([]); // pending extra-time requests
  const [changeReqs, setChangeReqs] = useState([]); // founder-only: pending submission-change requests
  const [audit, setAudit] = useState([]);
  const [reports, setReports] = useState([]);
  const [issues, setIssues] = useState([]); // portal issues reported by users
  const [userRecords, setUserRecords] = useState([]); // founder-only: consolidated signup/profile records
  const [subDomainFilter, setSubDomainFilter] = useState("");
  // Filters — Members section
  const [memberSearch, setMemberSearch] = useState("");
  const [memberType, setMemberType] = useState("");     // "" | student | admin | founder | alumni
  const [memberDept, setMemberDept] = useState("");      // "" | domain id
  const [memberStatus, setMemberStatus] = useState("");  // "" | approved | pending | rejected | banned
  const [memberSort, setMemberSort] = useState("");      // "" (join order) | name | country | ram
  // Filters — Submissions section (department filter is subDomainFilter above)
  const [subSearch, setSubSearch] = useState("");
  const [subStatus, setSubStatus] = useState("");        // "" | pending | approved | rejected
  const [submissionWeek, setSubmissionWeek] = useState("");
  // Filters — founder User Records section
  const [urSearch, setUrSearch] = useState("");
  const [urStatus, setUrStatus] = useState("");          // "" | approved | pending | rejected
  const [urDept, setUrDept] = useState("");              // "" | domain id
  const [taskForm, setTaskForm] = useState({ domain_id: "", week: "", title: "", due_at: "", ram: "", skills: "", publish_at: "" });
  const [taskFile, setTaskFile] = useState(null);
  const [taskBusy, setTaskBusy] = useState(false);
  const [taskListWeek, setTaskListWeek] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [grading, setGrading] = useState(null); // { sub, status } — open grade dialog
  const [fbText, setFbText] = useState("");
  const [scores, setScores] = useState({ completeness: "", accuracy: "", evidence: "", report: "", video: "" }); // rubric marks (approve only; video only on the final task)
  const [selectedSubs, setSelectedSubs] = useState(() => new Set()); // bulk-approve selection
  const [history, setHistory] = useState(null); // { sub, files } — version-history dialog
  const [feedbackView, setFeedbackView] = useState(null); // one submission/attempt shown in-portal
  const [memberFeedback, setMemberFeedback] = useState(null); // { member, attempts, loading, error }
  const [pw, setPw] = useState("");
  const [pwConfirm, setPwConfirm] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [editMember, setEditMember] = useState(null); // { id, display_name, full_name, gender }
  const [editBusy, setEditBusy] = useState(false);
  const [sessions, setSessions] = useState([]);
  const [sessionAttendance, setSessionAttendance] = useState([]);
  const [sessionForm, setSessionForm] = useState({ title: "", description: "", starts_at: "", join_url: "", domain_id: "" });
  const [feedbacks, setFeedbacks] = useState([]);
  const [grantExt, setGrantExt] = useState(null); // grant extra-time modal: { taskId, userId, name, week, taskTitle } — grants until an explicit date/time
  const [grantUntil, setGrantUntil] = useState(""); // grant modal: the extension deadline as a datetime-local string
  const [gradModal, setGradModal] = useState(null); // { id, name, best } — graduate + best-intern prompt
  const [gradBusy, setGradBusy] = useState(false);
  const [certBusy, setCertBusy] = useState(""); // `${userId}${certType}` while uploading
  const [certModal, setCertModal] = useState(null); // Issue Certificate: { member, loading, data, id, type, issued, period, publishing, published }
  const [skillsModal, setSkillsModal] = useState(null); // Edit task skills: { id, title, week, text, busy }
  const [resetPw, setResetPw] = useState(null); // founder password-reset modal: { id, name }
  const [resetPwValue, setResetPwValue] = useState("");
  const [resetPwConfirm, setResetPwConfirm] = useState("");
  const [resetPwErr, setResetPwErr] = useState("");
  const [resetPwBusy, setResetPwBusy] = useState(false);
  const [requireApproval, setRequireApproval] = useState(false); // founder toggle: manual approval for new signups
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [signupsOpen, setSignupsOpen] = useState(true);   // founder toggle: whether new self-signups are allowed at all
  const [signupsBusy, setSignupsBusy] = useState(false);
  const [currentCohort, setCurrentCohort] = useState(1);  // founder setting: cohort number baked into new member IDs
  const [cohortFilter, setCohortFilter] = useState(null); // global people/work view filter: null→uninit, "all" | "<n>"
  const [cohortInput, setCohortInput] = useState("1");
  const [cohortBusy, setCohortBusy] = useState(false);
  const [cohortStarts, setCohortStarts] = useState({});   // founder setting: { "<cohort>": "YYYY-MM-DD" } start dates
  const [cohortStartInput, setCohortStartInput] = useState("");
  const [cohortStartBusy, setCohortStartBusy] = useState(false);
  // Hall of Fame (public Best-Intern wall) — founder-curated inductees + the "add" form.
  const [hof, setHof] = useState([]);
  const [hofBusy, setHofBusy] = useState(false);
  const [hofForm, setHofForm] = useState({ uid: "", name: "", linkedin: "", cohort: "", photoUrl: "", photoBusy: false });
  const [viewMember, setViewMember] = useState(null); // signup-detail modal: a member row to inspect
  const [reenroll, setReenroll] = useState(null);     // founder re-enroll modal: { member, domainId, busy }
  const [viewEnrollments, setViewEnrollments] = useState([]); // inspected member's cohort enrollment history
  const [refBoard, setRefBoard] = useState(null);      // referral_leaderboard() rows, lazy-loaded once the first member profile opens
  const [streaks, setStreaks] = useState({}); // user_id -> { current_streak, longest_streak, last_active, active_today, total_days }
  const [streakError, setStreakError] = useState("");
  const [emailModal, setEmailModal] = useState(false);
  const [emailCategory, setEmailCategory] = useState("rejected");
  const [emailSubject, setEmailSubject] = useState("");
  const [emailMessage, setEmailMessage] = useState("");
  const [emailSelected, setEmailSelected] = useState(() => new Set());
  const [emailSending, setEmailSending] = useState(false);
  const [emailRecipients, setEmailRecipients] = useState([]);
  const [paymentReminderOpen, setPaymentReminderOpen] = useState(false);
  const [paymentReminderHours, setPaymentReminderHours] = useState(48);
  const [paymentReminderSubject, setPaymentReminderSubject] = useState(PAYMENT_REMINDER_SUBJECT);
  const [paymentReminderMessage, setPaymentReminderMessage] = useState(PAYMENT_REMINDER_MESSAGE);
  const [graceModal, setGraceModal] = useState(null); // { id, name, date, time, current } | null — fee grace editor
  const [graceBusy, setGraceBusy] = useState(false);
  const [paymentReminderOpenedAt, setPaymentReminderOpenedAt] = useState(0);
  const [paymentReminderSending, setPaymentReminderSending] = useState(false);
  const [paymentReminderExcluded, setPaymentReminderExcluded] = useState(() => new Set());
  const [features, setFeatures] = useState({}); // feature_flags: { key: enabled } — gates roadmap features
  const [caseRefresh, setCaseRefresh] = useState(0); // bump to reload the Interventions board
  const [caseBusy, setCaseBusy] = useState(false);
  const [extAll, setExtAll] = useState([]);   // founder Weekly Task Report: ALL extension requests (any status)
  const [reportWeek, setReportWeek] = useState(""); // Weekly Task Report always opens one week at a time
  const [reportDept, setReportDept] = useState(""); // Weekly Task Report filter: "" = every department
  const [reportStatus, setReportStatus] = useState(""); // Weekly Task Report filter: "" = every status
  const [activeTab, setActiveTab] = useState("members");
  const [paletteOpen, setPaletteOpen] = useState(false);   // Console v2 (Phase 10): ⌘K command palette
  const [paletteQuery, setPaletteQuery] = useState("");
  const [panelOnline, setPanelOnline] = useState(new Set());
  const online = externalOnline || panelOnline;

  // `/portal` already supplies the global presence set. The dedicated `/portal/admin` entry does not,
  // so subscribe here only for that route and keep its "online now" roster equally accurate.
  useEffect(() => {
    if (externalOnline) return;
    const ch = supabase.channel("portal-presence", { config: { presence: { key: me.id } } })
      .on("presence", { event: "sync" }, () => setPanelOnline(new Set(Object.keys(ch.presenceState()))))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") ch.track({ user_id: me.id, display_name: me.display_name });
      });
    return () => { supabase.removeChannel(ch); };
  }, [externalOnline, me?.id, me?.display_name]);

  // Founder tier: a founder may moderate (ban) and delete/edit regular ADMIN accounts —
  // never another founder, never their own row. Regular admins keep managing students only.
  const iAmFounder = !!me?.is_founder;
  const canManageAdmin = (m) => iAmFounder && m.role === "admin" && !m.is_founder && m.id !== me?.id;
  const canModerate = (m) => m.role !== "admin" || canManageAdmin(m); // ban + edit/delete controls

  // ── Global cohort filter ──────────────────────────────────────────────────────────────────────
  // Scopes the people/work views (Members, Task Review, Competency, Interventions, Home signals) to
  // one cohort, or "all". A member's cohort is parsed from their member_id (cohortOf). Pending
  // approvals are intentionally exempt (see filteredMembers) so a new signup is never hidden.
  const cohortActive = cohortFilter && cohortFilter !== "all";
  const cohortMembers = useMemo(
    () => (cohortActive ? members.filter((m) => cohortOf(m) === cohortFilter) : members),
    [members, cohortActive, cohortFilter],
  );
  const cohortMemberIds = useMemo(() => new Set(cohortMembers.map((m) => m.id)), [cohortMembers]);
  // task_id → the cohort it was published to (migration 120). `subs` only join tasks(week,title,domain_id),
  // not the cohort, so map it from the full `tasks` list (which carries `cohort`, same source line 504 uses).
  const taskCohortById = useMemo(() => new Map(tasks.map((t) => [t.id, t.cohort])), [tasks]);
  const cohortSubs = useMemo(
    // A submission belongs to the selected cohort only when its author is in that cohort AND the task it
    // answers was published to that cohort. The task-cohort check keeps a RE-ENROLLED intern's preserved
    // previous-cohort submissions (same account, now in the new cohort) out of this cohort's Task Review —
    // without it they'd show here as already approved/marked. They remain in the Previous-Cohort history.
    () => (cohortActive
      ? subs.filter((s) => cohortMemberIds.has(s.user_id)
          && String(taskCohortById.get(s.task_id) ?? "") === String(cohortFilter))
      : subs),
    [subs, cohortMemberIds, cohortActive, taskCohortById, cohortFilter],
  );
  // Switcher choices: All + 1..currentCohort, plus any cohort actually present in the data.
  const cohortOptions = useMemo(() => {
    const set = new Set();
    for (let i = 1; i <= Math.max(1, currentCohort || 1); i++) set.add(String(i));
    members.forEach((m) => { const c = cohortOf(m); if (c) set.add(c); });
    return ["all", ...[...set].sort((a, b) => Number(a) - Number(b))];
  }, [members, currentCohort]);
  // Members in the current cohort scope — the denominator in the Members header. Mirrors the cohort
  // gate in filteredMembers (Pending accounts stay in scope so a new signup is never hidden).
  const membersInCohortScope = useMemo(
    () => (cohortActive ? members.filter((m) => m.status === "pending" || cohortOf(m) === cohortFilter) : members),
    [members, cohortActive, cohortFilter],
  );
  // Top-contributors leaderboard, scoped to the selected cohort's members (by user_id).
  const visibleLeaderboard = useMemo(
    () => (cohortActive ? leaderboard.filter((r) => cohortMemberIds.has(r.user_id)) : leaderboard),
    [leaderboard, cohortActive, cohortMemberIds],
  );
  // Extension + submission-change requests scoped to the cohort (by the requester's member_id), so the
  // review-queue / change-request counts, badges and lists reflect the selected cohort.
  const cohortExtReqs = useMemo(
    () => (cohortActive ? extReqs.filter((r) => cohortOf(r.profiles) === cohortFilter) : extReqs),
    [extReqs, cohortActive, cohortFilter],
  );
  const cohortChangeReqs = useMemo(
    () => (cohortActive ? changeReqs.filter((r) => cohortOf(r.profiles) === cohortFilter) : changeReqs),
    [changeReqs, cohortActive, cohortFilter],
  );

  // Filtered views for the Members, Submissions, and founder User Records tables.
  const filteredMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    return members.filter((m) => {
      // Cohort scope — but always keep Pending accounts visible so approvals are never missed.
      if (cohortActive && m.status !== "pending" && cohortOf(m) !== cohortFilter) return false;
      if (memberType === "student" && (m.role === "admin" || m.is_alumni)) return false;
      if (memberType === "admin" && m.role !== "admin") return false;
      if (memberType === "founder" && !m.is_founder) return false;
      if (memberType === "alumni" && !m.is_alumni) return false;
      if (memberDept && String(m.domain_id) !== String(memberDept)) return false;
      if (memberStatus === "banned" && !m.banned) return false;
      if (["approved", "pending", "rejected"].includes(memberStatus) && m.status !== memberStatus) return false;
      if (q && !(`${m.display_name || ""} ${m.full_name || ""} ${m.email || ""} ${m.member_id || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [members, memberSearch, memberType, memberDept, memberStatus, cohortActive, cohortFilter]);

  // Optional sort layered on top of the member filters — by name, country, or RAM tier.
  const sortedMembers = useMemo(() => {
    if (!memberSort) return filteredMembers;
    const ramRank = (r) => ({ "8GB": 8, "16GB": 16, "24GB": 24 }[r] || 0);
    const byName = (a, b) => (a.display_name || "").localeCompare(b.display_name || "");
    const arr = [...filteredMembers];
    if (memberSort === "name") {
      arr.sort(byName);
    } else if (memberSort === "country") {
      arr.sort((a, b) => {
        if (!a.country && !b.country) return byName(a, b);
        if (!a.country) return 1;   // members without a country go last
        if (!b.country) return -1;
        return a.country.localeCompare(b.country) || byName(a, b);
      });
    } else if (memberSort === "ram") {
      arr.sort((a, b) => (ramRank(b.ram) - ramRank(a.ram)) || byName(a, b)); // 24GB → 16GB → 8GB → none
    }
    return arr;
  }, [filteredMembers, memberSort]);

  // Base audience matches the unpaid-account audit: every non-admin profile without uploaded proof.
  // The modal can exclude individual members, and the API rechecks selected members at send time so
  // a last-minute upload is not emailed accidentally.
  const unpaidReminderRecipients = useMemo(() => cohortMembers
    .filter((m) => m.role !== "admin" && !m.payment_proof_url && m.email)
    .sort((a, b) => (a.display_name || a.full_name || a.email).localeCompare(b.display_name || b.full_name || b.email)),
  [cohortMembers]);

  const paymentProofSubmittedInterns = useMemo(() => cohortMembers
    .filter((m) => m.role !== "admin" && m.payment_proof_url)
    .sort((a, b) => (a.full_name || a.display_name || a.email || "").localeCompare(b.full_name || b.display_name || b.email || "")),
  [cohortMembers]);

  const paymentProofMissingInterns = useMemo(() => cohortMembers
    .filter((m) => m.role !== "admin" && !m.payment_proof_url)
    .sort((a, b) => (a.full_name || a.display_name || a.email || "").localeCompare(b.full_name || b.display_name || b.email || "")),
  [cohortMembers]);

  const selectedPaymentReminderRecipients = useMemo(() => unpaidReminderRecipients
    .filter((m) => !paymentReminderExcluded.has(m.id)),
  [unpaidReminderRecipients, paymentReminderExcluded]);

  // Tasks are per-cohort (migration 120). The TASKS tab shows the selected cohort's set; with "all"
  // (or no cohort selected) it shows every task. A new task publishes to the selected cohort, or to
  // the founder's configured current_cohort when the filter is "all"/uninitialised.
  const publishCohort = cohortActive ? Number(cohortFilter) : currentCohort;
  const cohortTasks = useMemo(
    () => (cohortActive ? tasks.filter((task) => String(task.cohort ?? "") === String(cohortFilter)) : tasks),
    [tasks, cohortActive, cohortFilter],
  );
  const taskWeeks = useMemo(
    () => [...new Set(cohortTasks.map((task) => Number(task.week)).filter(Number.isFinite))].sort((a, b) => a - b),
    [cohortTasks]
  );
  const submissionWeeks = useMemo(
    () => [...new Set([
      ...tasks.map((task) => Number(task.week)),
      ...cohortSubs.map((sub) => Number(sub.tasks?.week)),
    ].filter(Number.isFinite))].sort((a, b) => a - b),
    [tasks, cohortSubs]
  );

  // Open the newest available week initially. Keep the user's selection until that week no longer
  // exists (for example, after deleting its last task).
  useEffect(() => {
    const newestWeek = taskWeeks[taskWeeks.length - 1];
    setTaskListWeek((current) => taskWeeks.some((week) => String(week) === String(current)) ? current : (newestWeek == null ? "" : String(newestWeek)));
    setReportWeek((current) => taskWeeks.some((week) => String(week) === String(current)) ? current : (newestWeek == null ? "" : String(newestWeek)));
  }, [taskWeeks]);
  useEffect(() => {
    const newestWeek = submissionWeeks[submissionWeeks.length - 1];
    setSubmissionWeek((current) => submissionWeeks.some((week) => String(week) === String(current)) ? current : (newestWeek == null ? "" : String(newestWeek)));
  }, [submissionWeeks]);

  const selectedWeekTasks = useMemo(
    () => taskListWeek ? cohortTasks.filter((task) => String(task.week) === String(taskListWeek)) : [],
    [cohortTasks, taskListWeek]
  );
  const selectedWeekSubs = useMemo(
    () => submissionWeek ? cohortSubs.filter((sub) => String(sub.tasks?.week) === String(submissionWeek)) : [],
    [cohortSubs, submissionWeek]
  );

  const filteredSubs = useMemo(() => {
    const q = subSearch.trim().toLowerCase();
    return selectedWeekSubs.filter((s) => {
      if (subStatus && (s.status || "pending") !== subStatus) return false;
      if (q && !(`${s.profiles?.display_name || ""} ${s.tasks?.title || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [selectedWeekSubs, subSearch, subStatus]);

  const similarityFlags = useMemo(() => {
    const buckets = new Map();
    for (const s of cohortSubs) {
      if (!s.file_name || !s.task_id) continue;
      const normalized = normalizedSubmissionName(s.file_name);
      if (!normalized) continue;
      const key = `${s.task_id}:${normalized}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(s);
    }
    const flags = [];
    const flaggedIds = new Set();
    for (const rows of buckets.values()) {
      const students = new Set(rows.map((r) => r.user_id));
      if (students.size > 1) {
        flags.push({ type: "duplicate_name", severity: "high", rows, reason: "Same normalized filename on the same task across multiple interns." });
        rows.forEach((r) => flaggedIds.add(r.id));
      }
    }
    for (const s of cohortSubs) {
      if (flaggedIds.has(s.id)) continue; // already surfaced as a higher-severity duplicate
      const base = normalizedSubmissionName(s.file_name || "");
      if (base && base.length <= 6) {
        flags.push({ type: "generic_name", severity: "medium", rows: [s], reason: "Filename is too generic to audit confidently." });
      }
    }
    return flags.slice(0, 30);
  }, [cohortSubs]);

  const cohortHealth = useMemo(() => {
    const activeStudents = cohortMembers.filter((m) => m.role === "student" && !m.is_alumni && !m.banned && (m.status || "approved") === "approved");
    const now = Date.now();
    const subByUserTask = new Map(cohortSubs.map((s) => [`${s.user_id}:${s.task_id}`, s]));
    const graded = cohortSubs.filter((s) => s.submitted_at && s.graded_at);
    const avgReviewHours = graded.length
      ? Math.round((graded.reduce((sum, s) => sum + Math.max(0, new Date(s.graded_at) - new Date(s.submitted_at)), 0) / graded.length) / 36_000) / 100
      : null;
    const approved = cohortSubs.filter((s) => s.status === "approved").length;
    const rejected = cohortSubs.filter((s) => s.status === "rejected").length;
    const pending = cohortSubs.filter((s) => s.status === "submitted").length;
    // "At risk" is derived from OVERDUE / rejected work. Two guards keep a not-yet-started or
    // cross-cohort view from flagging everyone — mirroring the Late tag, which anchors to the
    // founder-set per-cohort start date (migration 115), NOT to task timestamps:
    //  1) score against the SELECTED cohort's OWN tasks (cohortTasks), never the global `tasks`
    //     list — otherwise every Cohort-2 intern counts as "missing" all of Cohort 1's past-due
    //     tasks and is wrongly flagged at-risk.
    //  2) when a specific cohort is selected, surface nobody until its start date has passed. An
    //     unset start date reads as "not started yet" (same convention as the Late tag), so a
    //     not-yet-started cohort shows an empty at-risk list.
    const selectedCohort = cohortActive ? Number(cohortFilter) : (currentCohort || 1);
    const selectedStart = cohortStarts[String(selectedCohort)];
    const cohortStarted = selectedStart ? new Date(selectedStart).getTime() <= now : false;
    const atRiskAll = (cohortActive && !cohortStarted) ? [] : activeStudents.map((m) => {
      const eligibleTasks = cohortTasks.filter((t) => (!t.domain_id || t.domain_id === m.domain_id) && (!t.ram || t.ram === m.ram));
      const userSubs = cohortSubs.filter((s) => s.user_id === m.id);
      const rejectedCount = userSubs.filter((s) => s.status === "rejected").length;
      const approvedCount = userSubs.filter((s) => s.status === "approved").length;
      const overdueMissing = eligibleTasks.filter((t) => t.due_at && new Date(t.due_at).getTime() < now && !subByUserTask.has(`${m.id}:${t.id}`)).length;
      const score = overdueMissing * 2 + rejectedCount + (approvedCount === 0 && eligibleTasks.length ? 1 : 0);
      return { ...m, score, overdueMissing, rejectedCount, approvedCount, totalTasks: eligibleTasks.length };
    }).filter((m) => m.score >= 2).sort((a, b) => b.score - a.score);
    return {
      activeStudents: activeStudents.length,
      pending,
      approved,
      rejected,
      approvalRate: approved + rejected ? Math.round((approved / (approved + rejected)) * 100) : 0,
      avgReviewHours,
      atRisk: atRiskAll.slice(0, 12), // top 12 for the panel display
      atRiskAll,                      // full list for the founder's "email at-risk" action
    };
  }, [cohortMembers, cohortTasks, cohortSubs, cohortActive, cohortFilter, currentCohort, cohortStarts]);

  const reviewQueue = useMemo(() =>
    cohortSubs
      .filter((s) => s.status === "submitted")
      .map((s) => {
        const ageHours = s.submitted_at ? Math.max(0, Math.round((Date.now() - new Date(s.submitted_at).getTime()) / 36_000) / 100) : 0;
        const priority = ageHours >= 48 ? "urgent" : ageHours >= 24 ? "high" : "normal";
        return { ...s, ageHours, priority };
      })
      .sort((a, b) => b.ageHours - a.ageHours)
      .slice(0, 20),
    [cohortSubs]);

  // Founder User Records scoped to the selected cohort (member_id parsed) before the search filters.
  const userRecordsInScope = useMemo(
    () => (cohortActive ? userRecords.filter((r) => cohortOf(r) === cohortFilter) : userRecords),
    [userRecords, cohortActive, cohortFilter],
  );
  const filteredRecords = useMemo(() => {
    const q = urSearch.trim().toLowerCase();
    return userRecordsInScope.filter((r) => {
      if (urStatus && r.status !== urStatus) return false;
      if (urDept && String(r.domain_id) !== String(urDept)) return false;
      if (q && !(`${r.member_id || ""} ${r.full_name || ""} ${r.display_name || ""} ${r.email || ""} ${r.discord_username || ""}`.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [userRecordsInScope, urSearch, urStatus, urDept]);

  // Late comers: interns who signed up more than a week after their cohort's start date, so they
  // likely missed Week 1. Anchored to the founder-set per-cohort start (cohortStarts, migration 115) —
  // NOT to task timestamps, which are shared across cohorts and would flag every Cohort-2 intern as
  // "late" against a Week-1 task created back in Cohort 1. No start date set for a cohort → nobody in it
  // is tagged (so a not-yet-started cohort shows no false "Late"). Computed live; admin-only tag.
  const LATE_AFTER_DAYS = 7; // a full Week 1
  const isLateComer = (m) => {
    if (m.role !== "student" || m.is_alumni || !m.created_at) return false;
    const start = cohortStarts[cohortOf(m)];
    if (!start) return false;
    return new Date(m.created_at).getTime() > new Date(start).getTime() + LATE_AFTER_DAYS * 86400000;
  };

  // Weekly Task Report (founder view). For every task, resolve each intern to ONE standing so the
  // report can render as a single flat roster (not grouped by department):
  //   approved  — submission a grader approved
  //   rejected  — submission a grader rejected
  //   pending   — submission still awaiting review
  //   extension — no submission, but asked for extra time (any decision status)
  //   missing   — eligible, but neither submitted nor asked for extra time
  // A real submission always wins over an extension ask, which wins over "missing".
  // "Eligible" = every approved, non-alumni, non-banned intern in the task's department + RAM tier
  // (join date is intentionally ignored, so the report reflects the full active roster).
  // Anyone who actually submitted or requested an extension is always listed, even if outside that set.
  const weeklyReport = useMemo(() => {
    const memberById = new Map(cohortMembers.map((m) => [m.id, m]));
    const activeStudentIds = new Set(
      cohortMembers
        .filter((m) => m.role === "student" && !m.is_alumni && !m.banned && m.status !== "pending" && m.status !== "rejected")
        .map((m) => m.id)
    );
    const subsByTask = new Map();   // task_id -> Map(user_id -> submission)
    for (const s of cohortSubs) {
      if (!subsByTask.has(s.task_id)) subsByTask.set(s.task_id, new Map());
      subsByTask.get(s.task_id).set(s.user_id, s);
    }
    const extByTask = new Map();    // task_id -> Map(user_id -> latest request)
    for (const e of extAll) {
      if (!extByTask.has(e.task_id)) extByTask.set(e.task_id, new Map());
      const mm = extByTask.get(e.task_id);
      if (!mm.has(e.user_id)) mm.set(e.user_id, e); // extAll is newest-first → first seen is the latest
    }
    const nameOf = (m) => m?.display_name || m?.full_name || m?.email || (m?.member_id ? `#${m.member_id}` : "Unknown");
    const byName = (a, b) => a.name.localeCompare(b.name);

    return [...cohortTasks]
      .sort((a, b) => (a.week - b.week) || (a.id - b.id))
      .map((t) => {
        const subMap = subsByTask.get(t.id) || new Map();
        const extMap = extByTask.get(t.id) || new Map();
        // A task belongs to exactly ONE cohort, so only that cohort's interns relate to it. Without this,
        // a re-enrolled intern (and, in the "All cohorts" view, every intern) matched the equivalent task
        // in BOTH cohorts by domain+RAM alone — doubling the roster (48 interns → 96 rows) and surfacing a
        // previous-cohort extension request. cohortOf() parses the cohort from the member_id.
        const inTaskCohort = (uid) => {
          const m = memberById.get(uid);
          return !!m && (t.cohort == null || String(cohortOf(m) ?? "") === String(t.cohort));
        };

        const eligibleIds = new Set();
        for (const id of activeStudentIds) {
          const m = memberById.get(id);
          if (!m) continue;
          if (!inTaskCohort(id)) continue; // this task belongs to one cohort — match only its own interns
          if (t.domain_id && String(m.domain_id) !== String(t.domain_id)) continue; // domain-specific task
          if (t.ram && String(m.ram) !== String(t.ram)) continue; // RAM-tier task: only that tier is assigned it (mirrors the tasks_read RLS policy)
          eligibleIds.add(id);
        }

        const ids = new Set(eligibleIds);
        for (const uid of subMap.keys()) if (inTaskCohort(uid)) ids.add(uid);
        for (const uid of extMap.keys()) if (inTaskCohort(uid)) ids.add(uid);

        const roster = [];
        for (const uid of ids) {
          const m = memberById.get(uid);
          if (!m) continue; // submitter/extension-requester outside the active cohort scope (or deleted)
          const name = nameOf(m);
          const sub = subMap.get(uid);
          const ext = extMap.get(uid);
          let status;
          if (sub) status = sub.status === "submitted" ? "pending" : sub.status; // approved / rejected / pending
          else if (ext) status = "extension"; // asked for time, hasn't submitted
          else status = "missing"; // eligible no-show
          roster.push({ id: uid, name, memberId: m?.member_id || null, deptId: m?.domain_id ?? null, status, extStatus: ext?.status || null, extendedUntil: ext?.extended_until || null });
        }
        roster.sort(byName);
        return { task: t, eligible: eligibleIds.size, roster };
      });
  }, [cohortTasks, cohortSubs, extAll, cohortMembers]);

  // Flatten the selected week's task reports into one roster (a row per intern per task).
  // Department is applied here; status is applied at render. No all-weeks view is produced.
  const reportRoster = useMemo(
    () => reportWeek ? weeklyReport
      .filter((r) =>
        String(r.task.week) === String(reportWeek) &&
        (!reportDept || String(r.task.domain_id) === String(reportDept)))
      .flatMap((r) => r.roster.map((p) => ({ ...p, week: r.task.week, task: r.task })))
      .sort((a, b) => a.name.localeCompare(b.name)) : [],
    [weeklyReport, reportWeek, reportDept]
  );

  // Weekly Task Report: clicking an intern's name opens the full-profile modal (reuses the
  // signup-detail modal — full name, email, phone w/ country code, country, department, etc.).
  const openProfile = (id) => {
    const m = members.find((x) => x.id === id);
    if (m) setViewMember(m);
  };

  // When a member profile opens, lazily pull referral standings ONCE so the modal can show how many
  // people that member has brought in. referral_leaderboard() is admin-only + SECURITY DEFINER, so the
  // count spans every cohort and the waitlist (not just the current roster). Reused for every profile.
  useEffect(() => {
    if (!viewMember || viewMember.role === "admin" || refBoard !== null) return;
    let stop = false;
    supabase.rpc("referral_leaderboard").then(({ data, error }) => {
      if (!stop) setRefBoard(!error && Array.isArray(data) ? data : []);
    });
    return () => { stop = true; };
  }, [viewMember, refBoard]);

  // Enrollment history for the inspector (migration 125): a re-enrolled intern has one row per past cohort.
  // Reset + refetch whenever the inspected member changes; stays empty for non-re-enrolled interns (a single
  // active row) and before migration 125 is run (the RPC errors → data null).
  useEffect(() => {
    if (!viewMember || viewMember.role === "admin") { setViewEnrollments([]); return; }
    let stop = false;
    supabase.rpc("get_cohort_enrollments", { p_user: viewMember.id }).then(({ data }) => {
      if (!stop) setViewEnrollments(Array.isArray(data) ? data : []);
    });
    return () => { stop = true; };
  }, [viewMember]);

  async function openMemberFeedback(member) {
    setMemberFeedback({ member, attempts: [], loading: true, error: "" });
    const [versionsResult, currentResult] = await Promise.all([
      supabase.from("submission_files")
        .select("*, tasks(week,title)")
        .eq("user_id", member.id)
        .order("uploaded_at", { ascending: false }),
      supabase.from("submissions")
        .select("*, tasks(week,title)")
        .eq("user_id", member.id)
        .order("submitted_at", { ascending: false }),
    ]);
    const error = versionsResult.error || currentResult.error;
    setMemberFeedback({
      member,
      attempts: mergeSubmissionAttempts(versionsResult.data || [], currentResult.data || []),
      loading: false,
      error: error?.message || "",
    });
  }

  // Founder → Weekly Task Report: open the campaign modal for one status category (rejected /
  // extension / missing). Recipients are the interns currently in that category under the report's
  // active week/department filters, aggregated to ONE per intern with the list of tasks that put
  // them there. For extensions, only interns whose request was APPROVED are eligible (they have a
  // concrete extended deadline to submit by). Nothing sends until the founder confirms in the modal.
  function openCategoryEmail(category) {
    if (!iAmFounder) return;
    const tpl = CATEGORY_EMAIL[category];
    if (!tpl) return;
    const byIntern = new Map();
    for (const p of reportRoster) {
      if (p.status !== category) continue;
      if (category === "extension" && !(p.extStatus === "approved" && p.extendedUntil)) continue;
      if (!byIntern.has(p.id)) {
        const m = members.find((x) => x.id === p.id);
        byIntern.set(p.id, {
          id: p.id,
          name: p.name,
          email: m?.email || "",
          first: (m?.full_name || m?.display_name || p.name || "there").trim().split(/\s+/)[0] || "there",
          tasks: [],
        });
      }
      byIntern.get(p.id).tasks.push({ week: p.week, title: p.task.title, extendedUntil: p.extendedUntil || null });
    }
    const recipients = [...byIntern.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (recipients.length === 0) { setErr(`No interns are in the "${tpl.label}" list for the current filters.`); return; }
    setErr(""); setOk("");
    setEmailCategory(category);
    setEmailRecipients(recipients);
    setEmailSelected(new Set(recipients.map((r) => r.id)));
    setEmailSubject(tpl.subject);
    setEmailMessage(tpl.message);
    setEmailModal(true);
  }
  // Intervention Case Management (feature-flagged): open a managed case for an at-risk intern and
  // jump to the Interventions tab. Reason/severity are suggested from the same Cohort Health signals.
  function suggestCaseReason(m) {
    if (m.overdueMissing > 0) return "overdue_tasks";
    if (m.rejectedCount >= 2) return "rejected_work";
    if (m.approvedCount === 0) return "no_approved_work";
    return "other";
  }
  async function openCaseFor(m) {
    setErr(""); setOk(""); setCaseBusy(true);
    const { error } = await supabase.rpc("open_risk_case", {
      p_intern: m.id,
      p_reason: suggestCaseReason(m),
      p_severity: (m.score || 0) >= 4 ? "high" : "medium",
      p_summary: `Auto-opened from Cohort Health — overdue ${m.overdueMissing}, rejected ${m.rejectedCount}, approved ${m.approvedCount}/${m.totalTasks}.`,
    });
    setCaseBusy(false);
    if (error) return setErr(error.message);
    setOk(`Case opened for ${m.display_name || m.full_name || "intern"}.`);
    setCaseRefresh((k) => k + 1);
    setActiveTab("interventions");
  }
  const toggleEmailRecipient = (id) => setEmailSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  async function sendCategoryEmails() {
    if (!iAmFounder) return;
    const tpl = CATEGORY_EMAIL[emailCategory];
    if (!tpl) return;
    const recipients = emailRecipients.filter((r) => emailSelected.has(r.id));
    if (recipients.length === 0) { setErr("Select at least one intern to email."); return; }
    setErr(""); setOk(""); setEmailSending(true);
    const esc = (v = "") => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const messageHtml = esc(emailMessage).replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>");
    const subject = emailSubject.trim() || tpl.subject;
    let sent = 0, failed = 0;
    for (const r of recipients) {
      const first = esc(r.first || "there");
      const items = r.tasks.map((t) => {
        const base = `Week ${esc(String(t.week))} — ${esc(t.title)}`;
        return emailCategory === "extension"
          ? `<li>${base} — <b>submit by ${esc(fmtLocalAndPKT(t.extendedUntil))}</b></li>`
          : `<li>${base}</li>`;
      }).join("");
      const detail = `<p style="margin:16px 0 6px;"><b>${esc(tpl.heading)}</b></p><ul style="margin:0 0 16px;padding-left:20px;">${items}</ul>`;
      const html = `<p>Hi ${first},</p>`
        + `<p style="background:#fff4f4;border-left:4px solid #e10600;padding:10px 14px;margin:0 0 16px;"><b>${esc(EMAIL_REPLY_NOTICE)}</b></p>`
        + `<p>${messageHtml}</p>`
        + detail
        + `<p>Reply to this email or message an admin in the portal if you have any questions. — ZeroDay Reapers</p>`;
      const ok = await notifyUser(r.id, subject, html);
      if (ok) sent++; else failed++;
    }
    setEmailSending(false);
    setEmailModal(false);
    if (sent) setOk(`Emailed ${sent} intern${sent === 1 ? "" : "s"} in the "${tpl.label}" list${failed ? ` (${failed} failed — check Resend config)` : ""}.`);
    else setErr(`Could not send emails${failed ? ` (${failed} failed)` : ""}. Check that Resend is configured.`);
  }

  // Format a timestamp as a <input type="datetime-local"> value (YYYY-MM-DDTHH:mm) in the viewer's zone.
  const toLocalInput = (ts) => {
    const d = ts ? new Date(ts) : new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  // Sensible starting deadline for the grant modal: an existing extension, else the task's due date
  // if it's still ahead, else a week from now — always a future value the founder can adjust.
  const defaultGrantUntil = (taskId, existing) => {
    if (existing) return toLocalInput(existing);
    const t = tasks.find((x) => x.id === taskId);
    const due = t?.due_at ? new Date(t.due_at) : null;
    const base = due && due > new Date() ? due : new Date(Date.now() + 7 * 86400000);
    return toLocalInput(base);
  };

  // Download the interns currently in the "No submission" list of the Weekly Task Report (respecting
  // its week/department filters) as a CSV of Full name, Email, and phone-with-country-code. Deduped by
  // intern, so someone missing across several weeks appears once.
  function downloadNoSubmissionCsv() {
    setErr(""); setOk("");
    const seen = new Set();
    const rows = [];
    for (const p of reportRoster) {
      if (p.status !== "missing" || seen.has(p.id)) continue;
      seen.add(p.id);
      const m = members.find((x) => x.id === p.id);
      const dial = m?.dial_code || (m?.country ? dialFor(m.country) : "");
      const phone = m?.phone ? `${dial ? dial + " " : ""}${m.phone}` : "";
      rows.push([m?.full_name || m?.display_name || p.name || "", m?.email || "", phone]);
    }
    if (rows.length === 0) return setErr("No interns are in the No-submission list for the current filters.");
    downloadCsv(`no-submission-interns-${new Date().toISOString().slice(0, 10)}.csv`, ["Full name", "Email", "Phone"], rows);
    setOk(`Downloaded ${rows.length} intern${rows.length === 1 ? "" : "s"} with no submission.`);
  }

  function downloadPaymentProofCsv(submitted) {
    setErr(""); setOk("");
    const interns = submitted ? paymentProofSubmittedInterns : paymentProofMissingInterns;
    if (interns.length === 0) {
      setErr(submitted
        ? "No interns have submitted payment proof yet."
        : "Every intern has submitted payment proof; the missing-proof file would be empty.");
      return;
    }

    const rows = interns.map((intern) => {
      const dial = intern.dial_code || (intern.country ? dialFor(intern.country) : "");
      const phone = intern.phone ? `${dial ? dial + " " : ""}${intern.phone}` : "";
      const contact = [intern.full_name || intern.display_name || "", intern.email || "", phone];
      return submitted ? contact : [intern.member_id || "", ...contact];
    });
    const status = submitted ? "submitted" : "missing";
    const headers = submitted ? ["Full name", "Email", "Phone"] : ["Member ID", "Full name", "Email", "Phone"];
    downloadCsv(`payment-proof-${status}-interns-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
    setOk(`Downloaded ${interns.length} intern${interns.length === 1 ? "" : "s"} ${submitted ? "with submitted payment proof" : "missing payment proof"}.`);
  }

  async function loadMembers() {
    const { data } = await supabase.from("profiles")
      .select("id,display_name,full_name,gender,email,role,banned,domain_id,timeout_until,status,payment_proof_url,payment_proof_submitted_at,payment_confirmed,fee_grace_until,is_alumni,ram,is_founder,country,dial_code,phone,discord_username,linkedin_url,cv_key,cv_name,member_id,is_best_intern,certificate_key,lor_key,created_at")
      .order("created_at", { ascending: true });
    setMembers(data || []);
  }
  // Signup-approval mode (global): when ON, every new signup starts 'pending' and must be
  // accepted before they can enter; when OFF (default) new signups are auto-accepted and only
  // previously kicked emails are held. Backed by public.app_settings (migration 055).
  async function loadSettings() {
    // select("*") so cohort_starts (migration 115) is picked up once present and simply absent before it.
    const { data } = await supabase.from("app_settings").select("*").eq("id", true).maybeSingle();
    if (data) {
      setRequireApproval(!!data.require_signup_approval);
      setSignupsOpen(data.signups_open !== false);
      const c = data.current_cohort || 1;
      setCurrentCohort(c); setCohortInput(String(c));
      const starts = data.cohort_starts || {};
      setCohortStarts(starts);
      setCohortStartInput(starts[String(c)] || "");
    }
  }
  async function toggleSignupApproval(next) {
    setErr(""); setOk(""); setApprovalBusy(true);
    const { error } = await supabase.rpc("set_signup_approval_mode", { p_require: next });
    setApprovalBusy(false);
    if (error) return setErr(error.message);
    setRequireApproval(next);
    setOk(next
      ? "Manual approval is ON — new interns now start as Pending until you Accept them."
      : "Auto-accept is ON — new interns are approved automatically (previously kicked emails still need approval).");
  }
  async function toggleSignupsOpen(next) {
    setErr(""); setOk(""); setSignupsBusy(true);
    const { error } = await supabase.rpc("set_signups_open", { p_open: next });
    setSignupsBusy(false);
    if (error) return setErr(error.message);
    setSignupsOpen(next);
    setOk(next
      ? "Signups are OPEN — new interns can register."
      : "Signups are CLOSED — new account registrations are blocked (existing interns are unaffected).");
  }
  async function saveCurrentCohort() {
    const n = parseInt(cohortInput, 10);
    setErr(""); setOk("");
    if (!Number.isFinite(n) || n < 1 || n > 99) return setErr("Cohort must be a number between 1 and 99.");
    setCohortBusy(true);
    const { error } = await supabase.rpc("set_current_cohort", { p_cohort: n });
    setCohortBusy(false);
    if (error) return setErr(error.message);
    setCurrentCohort(n);
    setCohortStartInput(cohortStarts[String(n)] || ""); // reflect the newly-selected cohort's saved start date
    setOk(`New member IDs will now use Cohort ${n} (e.g. ZDR-${new Date().getFullYear()}-Cohort${n}-OS-001).`);
  }
  async function saveCohortStart() {
    setErr(""); setOk(""); setCohortStartBusy(true);
    const p_date = cohortStartInput || null; // empty clears the date (turns off late-tagging for the cohort)
    const { error } = await supabase.rpc("set_cohort_start", { p_cohort: currentCohort, p_date });
    setCohortStartBusy(false);
    if (error) return setErr(error.message);
    setCohortStarts((prev) => {
      const next = { ...prev };
      if (p_date) next[String(currentCohort)] = p_date; else delete next[String(currentCohort)];
      return next;
    });
    setOk(p_date
      ? `Cohort ${currentCohort} starts ${p_date} — interns who sign up more than a week later are tagged Late.`
      : `Cleared Cohort ${currentCohort} start date — late-tagging is off for it.`);
  }
  async function loadAnn() {
    const { data } = await supabase.from("announcements").select("*").order("created_at", { ascending: false });
    setAnnouncements(data || []);
  }

  async function loadTasks() {
    const { data } = await supabase.from("tasks").select("*, domains(name)").order("week", { ascending: true });
    setTasks(data || []);
  }
  async function loadSubs() {
    // submissions has TWO FKs to profiles (user_id, graded_by) — must disambiguate,
    // otherwise PostgREST returns PGRST201 and the whole query fails (no submissions shown).
    const { data, error } = await supabase.from("submissions")
      .select("*, tasks(week,title,domain_id), profiles!submissions_user_id_fkey(display_name,full_name,member_id,domain_id)")
      .order("submitted_at", { ascending: false });
    if (error) { setErr("Could not load submissions: " + error.message); return; }
    setSubs(data || []);
  }

  async function loadAudit() {
    const { data } = await supabase.from("admin_actions").select("*").order("created_at", { ascending: false }).limit(100);
    setAudit(data || []);
  }
  async function loadLeaderboard() {
    const { data } = await supabase.rpc("global_message_counts", { p_limit: 25 });
    setLeaderboard(data || []);
  }
  async function loadExtensions() {
    // task_extension_requests has two FKs to profiles (user_id, decided_by) — disambiguate.
    const { data } = await supabase.from("task_extension_requests")
      .select("*, tasks(week,title), profiles!task_extension_requests_user_id_fkey(display_name,member_id,ram,domain_id)")
      .eq("status", "pending").order("created_at", { ascending: true });
    setExtReqs(data || []);
  }
  // Weekly Task Report needs EVERY extension request (approved/denied too), not just the pending
  // queue above. ter_select lets admins/founders read all rows; newest-first so the report keeps
  // the latest decision per (task, student).
  async function loadExtAll() {
    const { data } = await supabase.from("task_extension_requests")
      .select("task_id,user_id,status,extended_until,created_at")
      .order("created_at", { ascending: false });
    setExtAll(data || []);
  }
  // Founder-only: pending submission-change requests (a student wanting to replace a submission).
  // Two FKs to profiles (user_id, decided_by) — disambiguate the embed like the extension queue.
  async function loadChangeRequests() {
    if (!iAmFounder) return;
    const { data } = await supabase.from("submission_change_requests")
      .select("*, tasks(week,title), profiles!submission_change_requests_user_id_fkey(display_name,member_id,ram,domain_id)")
      .eq("status", "pending").order("created_at", { ascending: true });
    setChangeReqs(data || []);
  }
  async function decideChangeRequest(id, approve) {
    setErr(""); setOk("");
    const row = changeReqs.find((r) => r.id === id);
    const { error } = await supabase.rpc("founder_decide_change_request", { p_request_id: id, p_approve: approve });
    if (error) return setErr(error.message);
    if (row?.user_id) {
      notifyUser(
        row.user_id,
        approve ? "Change request approved — ZeroDay Reapers" : "Change request declined — ZeroDay Reapers",
        approve
          ? `<p>Your request to change your submission for <b>Week ${row.tasks?.week} · ${row.tasks?.title || "your task"}</b> was <b>approved</b>. You can now upload a new version once from your Tasks tab.</p>`
          : `<p>Your request to change your submission for <b>Week ${row.tasks?.week} · ${row.tasks?.title || "your task"}</b> was <b>declined</b>. Reach out to your mentor if you have questions.</p>`
      );
    }
    setOk(approve ? "Change request approved — the student can now re-upload once." : "Change request denied.");
    loadChangeRequests();
  }
  async function decideExtension(id, approve, days = 0) {
    setErr(""); setOk("");
    if (approve) {
      const n = parseInt(days, 10);
      if (!Number.isFinite(n) || n < 1) return setErr("Enter a valid number of days.");
      days = n;
    }
    const { error } = await supabase.rpc("admin_decide_extension", { p_request_id: id, p_approve: approve, p_extra_days: approve ? days : 0 });
    if (error) return setErr(error.message);
    setGrantExt(null);
    setOk(approve ? `Granted ${days} extra day(s).` : "Extension denied.");
    loadExtensions();
    loadExtAll();
  }
  // Founder-initiated: grant a specific intern an extension on a specific task until an explicit
  // date/time (admin_grant_extension approves an existing pending request or creates an approved row).
  async function grantExtensionUntil(taskId, userId, untilLocal) {
    setErr(""); setOk("");
    if (!untilLocal) return setErr("Pick a date and time for the extension.");
    const until = new Date(untilLocal); // datetime-local is parsed in the viewer's local zone
    if (isNaN(until.getTime())) return setErr("Enter a valid date and time.");
    if (until <= new Date()) return setErr("The extension deadline must be in the future.");
    const { error } = await supabase.rpc("admin_grant_extension", { p_task_id: taskId, p_user_id: userId, p_until: until.toISOString() });
    if (error) return setErr(error.message);
    setGrantExt(null);
    setOk(`Extension granted until ${fmtLocalAndPKT(until.toISOString())}.`);
    loadExtAll();
    loadExtensions();
  }
  async function loadReports() {
    const { data } = await supabase.from("message_reports")
      .select("*, messages(content,user_id,domain_id,deleted)")
      .order("created_at", { ascending: false }).limit(100);
    setReports(data || []);
  }
  async function resolveReport(id) {
    await supabase.from("message_reports").update({ resolved: true }).eq("id", id);
    loadReports();
  }
  async function deleteReportedMessage(messageId, reportId) {
    await supabase.from("messages").update({ deleted: true }).eq("id", messageId);
    await supabase.from("message_reports").update({ resolved: true }).eq("id", reportId);
    loadReports();
  }

  async function loadSessions() {
    const { data } = await supabase.from("live_sessions").select("*").order("starts_at", { ascending: true });
    setSessions(data || []);
  }
  async function loadSessionAttendance() {
    const { data } = await supabase.from("live_session_attendance").select("session_id,status,user_id");
    setSessionAttendance(data || []);
  }
  async function loadIssues() {
    const { data } = await supabase.from("portal_issues")
      .select("*")
      .order("created_at", { ascending: false }).limit(200);
    setIssues(data || []);
  }
  async function loadFeatures() {
    const { data } = await supabase.from("feature_flags").select("key,enabled");
    setFeatures(Object.fromEntries((data || []).map((f) => [f.key, f.enabled])));
  }
  // Founder-only: consolidated record of every user's saved signup/profile data.
  // Loaded through an RPC instead of an exposed auth.users-backed view.
  async function loadUserRecords() {
    if (!iAmFounder) return;
    const { data, error } = await supabase.rpc("get_founder_user_records");
    if (error) {
      setUserRecords([]);
      return;
    }
    setUserRecords(data || []);
  }
  async function setIssueStatus(id, status) {
    setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_issue_status", { p_id: id, p_status: status });
    if (error) return setErr(error.message);
    setOk(`Issue ${status}.`);
    loadIssues();
  }
  async function createSession(e) {
    e.preventDefault();
    setErr(""); setOk("");
    if (!sessionForm.title.trim() || !sessionForm.starts_at) return setErr("Session needs a title and start time.");
    const { error } = await supabase.from("live_sessions").insert({
      title: sessionForm.title.trim(),
      description: sessionForm.description.trim() || null,
      starts_at: pktLocalInputToISO(sessionForm.starts_at),
      join_url: sessionForm.join_url.trim() || null,
      domain_id: sessionForm.domain_id ? Number(sessionForm.domain_id) : null,
      created_by: me.id,
    });
    if (error) return setErr(error.message);
    setSessionForm({ title: "", description: "", starts_at: "", join_url: "", domain_id: "" });
    setOk("Live session scheduled.");
    loadSessions();
    loadSessionAttendance();
  }
  async function deleteSession(id) {
    await supabase.from("live_sessions").delete().eq("id", id);
    loadSessions();
  }
  async function loadFeedback() {
    const { data } = await supabase.from("feedback")
      .select("*, profiles!feedback_user_id_fkey(display_name,domain_id)")
      .order("created_at", { ascending: false });
    setFeedbacks(data || []);
  }
  async function setFeedbackStatus(id, status) {
    setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_feedback_status", { p_id: id, p_status: status });
    if (error) return setErr(error.message);
    setOk(`Testimonial ${status}.`);
    loadFeedback();
  }

  async function loadStreaks() {
    const { data, error } = await supabase.rpc("get_login_streaks");
    if (error) {
      setStreakError(error.message);
      return;
    }
    setStreakError("");
    setStreaks(Object.fromEntries((data || []).map((r) => [r.user_id, r])));
  }

  useEffect(() => {
    supabase.from("domains").select("id,name,key").order("sort").then(({ data }) => setDomains(data || []));
    loadMembers();
    loadStreaks();
    loadAnn();
    loadTasks();
    loadSubs();
    loadAudit();
    loadReports();
    loadLeaderboard();
    loadExtensions();
    loadExtAll();
    loadChangeRequests();
    loadSessions();
    loadFeedback();
    loadIssues();
    loadUserRecords();
    loadSettings();
    loadFeatures();
    loadHof();
  }, []);

  // Keep the engagement roster current while the admin leaves this panel open. Presence updates are
  // immediate through the `online` prop; persisted daily activity follows within this short poll.
  useEffect(() => {
    const timer = setInterval(loadStreaks, 30 * 1000);
    return () => clearInterval(timer);
  }, []);

  // Live-refresh members + founder User Records whenever a profile is created/changed (e.g. a new
  // signup). Requires public.profiles in the Realtime publication (migration 040); without it this
  // simply never fires and the lists still refresh on each Admin Panel open.
  useEffect(() => {
    const ch = supabase.channel("admin-profiles")
      .on("postgres_changes", { event: "*", schema: "public", table: "profiles" }, () => {
        loadMembers();
        loadUserRecords();
      })
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [iAmFounder]);

  async function setDomain(userId, domainId) {
    setErr("");
    const { error } = await supabase.rpc("admin_set_domain", { target: userId, new_domain: Number(domainId) });
    if (error) return setErr(error.message);
    loadMembers();
  }
  // Founder-only: re-enroll a returning intern into the current cohort under a (possibly new) department.
  // Keeps their single login, mints a fresh Cohort-<N> member ID, switches their domain, reactivates them
  // from alumni, and archives their previous enrollment (old ID + department) to history (migration 125) —
  // so the new cohort starts clean while the old record is preserved.
  async function doReenroll() {
    if (!reenroll) return;
    const { member, domainId } = reenroll;
    const newDept = domains.find((d) => d.id === Number(domainId))?.name || "the selected department";
    const who = member.display_name || member.full_name || "this intern";
    if (!window.confirm(`Re-enroll ${who} into Cohort ${currentCohort} under ${newDept}?\n\nThey keep their login. A new Cohort-${currentCohort} member ID is issued and their current enrollment (ID + department) is archived to history. Their new cohort starts fresh.`)) return;
    setReenroll((r) => r && { ...r, busy: true });
    setErr("");
    const { data, error } = await supabase.rpc("re_enroll_intern", { p_user: member.id, p_domain_id: Number(domainId), p_cohort: currentCohort });
    if (error) {
      setReenroll((r) => r && { ...r, busy: false });
      return setErr(/function .* does not exist/i.test(error.message) ? "Re-enroll isn't ready — run migration 125_cohort_reenrollment.sql in Supabase." : error.message);
    }
    setReenroll(null);
    setViewMember(null);
    setOk(`Re-enrolled ${who} into Cohort ${currentCohort} — new ID ${data}`);
    loadMembers();
  }
  async function setBan(userId, isBanned) {
    setErr("");
    const { error } = await supabase.rpc("admin_set_ban", { target: userId, is_banned: isBanned });
    if (error) return setErr(error.message);
    loadMembers();
  }
  async function setTimeout_(userId, minutes) {
    setErr("");
    const { error } = await supabase.rpc("admin_set_timeout", { target: userId, minutes: Number(minutes) });
    if (error) return setErr(error.message);
    loadMembers();
  }
  async function setStatus(userId, newStatus) {
    setErr("");
    const { error } = await supabase.rpc("admin_set_status", { target: userId, new_status: newStatus });
    if (error) return setErr(error.message);
    if (newStatus === "approved" || newStatus === "rejected") {
      notifyUser(
        userId,
        newStatus === "approved" ? "You're approved — ZeroDay Reapers" : "Application update — ZeroDay Reapers",
        newStatus === "approved"
          ? "<p>Good news — your ZeroDay Reapers account has been <b>approved</b>. Log in to access your department chat, tasks, and more.</p>"
          : "<p>Thanks for applying to ZeroDay Reapers. Unfortunately your application was <b>not approved</b> at this time.</p>"
      );
    }
    loadMembers();
  }
  async function setRam(userId, newRam) {
    setErr("");
    const { error } = await supabase.rpc("admin_set_ram", { target: userId, new_ram: newRam });
    if (error) return setErr(error.message);
    loadMembers();
  }
  async function deleteMember(userId, displayName) {
    if (!window.confirm(`Are you sure you want to permanently delete account "${displayName}"? They will have to register again.`)) return;
    setErr("");
    const { error } = await supabase.rpc("admin_delete_user", { target_user_id: userId });
    if (error) return setErr(error.message);
    setOk(`Deleted account ${displayName}`);
    loadMembers();
  }
  // Founder-only: set a new password for an intern without their current one (founder_reset_password RPC).
  function openResetPw(m) {
    setResetPwErr(""); setResetPwValue(""); setResetPwConfirm("");
    setResetPw({ id: m.id, name: m.display_name });
  }
  async function submitResetPw() {
    if (!resetPw) return;
    setResetPwErr("");
    const failed = PW_RULES.filter((r) => !r.test(resetPwValue));
    if (failed.length) return setResetPwErr("Password must include: " + failed.map((f) => f.label).join(", ") + ".");
    if (resetPwValue !== resetPwConfirm) return setResetPwErr("Passwords do not match.");
    setResetPwBusy(true);
    const { error } = await supabase.rpc("founder_reset_password", { target: resetPw.id, new_password: resetPwValue });
    setResetPwBusy(false);
    if (error) return setResetPwErr(error.message);
    const name = resetPw.name;
    setResetPw(null); setResetPwValue(""); setResetPwConfirm("");
    setOk(`Password reset for ${name}. Share the new password with them securely — they can change it after signing in.`);
  }
  const [numberingBusy, setNumberingBusy] = useState(false);
  async function resetCohortNumbering() {
    if (!window.confirm("Restart member-ID numbering for the CURRENT cohort at 001?\n\nThis only resets the per-department counter — existing accounts keep their IDs. Use it after deleting test accounts so the next real intern becomes …-001. Deleted numbers are never reused otherwise.")) return;
    setErr(""); setOk(""); setNumberingBusy(true);
    const { data, error } = await supabase.rpc("reset_cohort_member_numbering");
    setNumberingBusy(false);
    if (error) return setErr(error.message.includes("function") ? "Numbering reset isn't ready — run migration 119_reset_cohort_member_numbering.sql in Supabase." : error.message);
    setOk(`Member-ID numbering reset for Cohort ${data}. The next signup in each department will start at …-001.`);
  }
  const [tasksResetBusy, setTasksResetBusy] = useState(false);
  // Founder: delete every published task for the SELECTED cohort (+ its submissions and R2 files).
  // Scoped to the header cohort switcher, so it works for Cohort 2, 3, … with no code change. Requires
  // a specific cohort to be selected (not "all"), plus a typed confirmation, because it is destructive.
  async function resetCohortTasks() {
    if (!cohortActive) return setErr('Select a specific cohort in the header first (not "All cohorts").');
    const n = Number(cohortFilter);
    const typed = window.prompt(`This permanently deletes ALL published tasks for Cohort ${n}, plus every submission against them and their uploaded files. Other cohorts are untouched and cannot be undone.\n\nType ${n} to confirm.`);
    if (typed === null) return;
    if (String(typed).trim() !== String(n)) return setErr(`Reset cancelled — you must type ${n} to confirm.`);
    setErr(""); setOk(""); setTasksResetBusy(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch("/api/portal/reset-tasks", {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token || ""}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cohort: n }),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(out.error || "Task reset failed."); return; }
      setOk(`Reset Cohort ${n}: ${out.tasksDeleted || 0} task(s) deleted (${out.r2Deleted || 0} file(s) purged). Publish fresh tasks for this cohort when ready.`);
      loadTasks(); loadSubs();
    } catch (e) {
      setErr(e.message || "Task reset failed.");
    } finally {
      setTasksResetBusy(false);
    }
  }
  function openPaymentProofReminder() {
    setErr(""); setOk("");
    if (unpaidReminderRecipients.length === 0) {
      setOk("Every non-admin member has uploaded payment proof; there is nobody to email.");
      return;
    }
    setPaymentReminderExcluded(new Set());
    setPaymentReminderOpenedAt(Date.now());
    setPaymentReminderSubject(PAYMENT_REMINDER_SUBJECT);
    setPaymentReminderMessage(PAYMENT_REMINDER_MESSAGE);
    setPaymentReminderOpen(true);
  }
  function togglePaymentReminderRecipient(userId) {
    setPaymentReminderExcluded((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }
  async function sendPaymentProofReminder() {
    if (paymentReminderSending || selectedPaymentReminderRecipients.length === 0) return;
    setErr(""); setOk(""); setPaymentReminderSending(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch("/api/email/payment-proof-reminder", {
        method: "POST",
        headers: { Authorization: `Bearer ${session?.access_token || ""}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          graceHours: paymentReminderHours,
          recipientIds: selectedPaymentReminderRecipients.map((recipient) => recipient.id),
          subject: paymentReminderSubject.trim(),
          message: paymentReminderMessage,
        }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || "The reminder email could not be sent.");

      setPaymentReminderOpen(false);
      if (result.total === 0) {
        setOk("No reminder was sent because the selected members had uploaded proof by send time.");
      } else if (result.failed) {
        setOk(`Sent the payment-proof reminder to ${result.sent} of ${result.total} members.`);
        setErr(`${result.failed} email${result.failed === 1 ? "" : "s"} failed. Review the Resend logs before retrying.`);
      } else {
        setOk(`Sent the ${paymentReminderHours}-hour payment-proof reminder to ${result.sent} member${result.sent === 1 ? "" : "s"}.`);
      }
    } catch (error) {
      setErr(error.message || "The reminder email could not be sent.");
    } finally {
      setPaymentReminderSending(false);
    }
  }
  async function toggleAlumni(userId, graduated, name) {
    if (!window.confirm(graduated ? `🎓 Move ${name} to Alumni Group? They will lose access to previous domain groups and lobby.` : `Revoke Alumni status from ${name}?`)) return;
    setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_alumni", { target: userId, graduated });
    if (error) return setErr(error.message);
    if (graduated) {
      notifyUser(
        userId,
        "🎓 Certificate ready — ZeroDay Reapers",
        `<p>Congratulations ${name}! You've completed the internship and graduated to Alumni. Your completion certificate is ready — check the portal and your email for details.</p>`
      );
    }
    setOk(`Updated alumni status for ${name}.`);
    loadMembers();
  }
  // Graduate flow with an optional "Best Intern" mark (prompted when tasks are complete).
  function openGraduate(m) { setGradModal({ id: m.id, name: m.display_name, best: !!m.is_best_intern }); }
  async function confirmGraduate() {
    if (!gradModal) return;
    setErr(""); setOk(""); setGradBusy(true);
    if (gradModal.best) {
      const { error: bErr } = await supabase.rpc("admin_set_best_intern", { target: gradModal.id, val: true });
      if (bErr) { setGradBusy(false); return setErr(bErr.message); }
    }
    const { error } = await supabase.rpc("admin_set_alumni", { target: gradModal.id, graduated: true });
    setGradBusy(false);
    if (error) return setErr(error.message);
    notifyUser(gradModal.id, "🎓 You've graduated — ZeroDay Reapers",
      `<p>Congratulations ${gradModal.name}! You've completed the internship and graduated to Alumni.${gradModal.best ? " You were recognized as a <b>Best Intern</b> 🏆." : ""} Your certificate will be available on your dashboard.</p>`);
    setGradModal(null);
    setOk(`${gradModal.name} graduated to Alumni.`);
    loadMembers();
  }
  async function toggleBestIntern(userId, val, name) {
    setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_best_intern", { target: userId, val });
    if (error) return setErr(error.message);
    setOk(val ? `${name} marked as Best Intern 🏆` : `Removed Best Intern from ${name}.`);
    loadMembers();
  }

  // ---- Hall of Fame (public Best-Intern wall) ----
  async function loadHof() {
    const { data, error } = await supabase.from("hall_of_fame").select("*")
      .order("domain_id", { nullsFirst: false }).order("sort").order("created_at");
    if (!error) setHof(data || []);
  }
  // Prefill the add-form from the picked Best Intern's profile.
  function pickHofIntern(uid) {
    const m = members.find((x) => String(x.id) === String(uid));
    setHofForm((f) => ({
      ...f, uid,
      name: m?.full_name || m?.display_name || "",
      linkedin: m?.linkedin_url || "",
      cohort: f.cohort || String(currentCohort || 1),
      photoUrl: "",
    }));
  }
  async function hofUploadPhoto(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !me) return;
    setErr("");
    setHofForm((f) => ({ ...f, photoBusy: true }));
    try {
      const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
      // Stored in the public `avatars` bucket under the admin's own folder (RLS-safe); only the public URL is kept.
      const path = `${me.id}/hof-${Date.now()}.${ext}`;
      const { error: upErr } = await supabase.storage.from("avatars").upload(path, file, { upsert: true });
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from("avatars").getPublicUrl(path);
      setHofForm((f) => ({ ...f, photoUrl: pub.publicUrl }));
      setOk("Headshot uploaded.");
    } catch (e2) {
      setErr(e2.message || "Photo upload failed.");
    } finally {
      setHofForm((f) => ({ ...f, photoBusy: false }));
    }
  }
  async function inductIntern() {
    if (!hofForm.uid) return setErr("Pick a Best Intern to add to the wall.");
    setErr(""); setOk(""); setHofBusy(true);
    const { error } = await supabase.rpc("induct_best_intern", {
      p_uid: hofForm.uid,
      p_cohort: hofForm.cohort ? Number(hofForm.cohort) : null,
      p_display_name: hofForm.name || null,
      p_linkedin_url: hofForm.linkedin || null,
      p_photo_url: hofForm.photoUrl || null,
    });
    setHofBusy(false);
    if (error) return setErr(error.message);
    setOk("Added to the Hall of Fame 🏆");
    setHofForm({ uid: "", name: "", linkedin: "", cohort: "", photoUrl: "", photoBusy: false });
    loadHof();
  }
  async function toggleHofVisible(id, is_visible) {
    const { error } = await supabase.from("hall_of_fame").update({ is_visible, updated_at: new Date().toISOString() }).eq("id", id);
    if (error) return setErr(error.message);
    loadHof();
  }
  async function refreshHofPassport(id) {
    setErr(""); setOk("");
    const { error } = await supabase.rpc("refresh_hall_of_fame_passport", { p_id: id });
    if (error) return setErr(error.message);
    setOk("Passport snapshot refreshed from current graded work.");
  }
  async function removeHof(id, name) {
    if (!window.confirm(`Remove ${name} from the public Hall of Fame?`)) return;
    setErr(""); setOk("");
    const { error } = await supabase.from("hall_of_fame").delete().eq("id", id);
    if (error) return setErr(error.message);
    setOk(`Removed ${name} from the Hall of Fame.`);
    loadHof();
  }
  // Admin uploads an alumni's certificate / LOR into their own R2 folder, then records the key.
  async function uploadCertificate(m, file, certType) {
    if (!file) return;
    setErr(""); setOk(""); setCertBusy(m.id + certType);
    try {
      const { key } = await uploadToR2(file, { kind: "certificate", targetUid: m.id, certType });
      const args = certType === "lor"
        ? { target: m.id, p_certificate_key: null, p_lor_key: key }
        : { target: m.id, p_certificate_key: key, p_lor_key: null };
      const { error } = await supabase.rpc("admin_set_certificate", args);
      if (error) throw new Error(error.message);
      setOk(`Uploaded ${certType === "lor" ? "LOR" : "certificate"} for ${m.display_name}.`);
      loadMembers();
    } catch (e) { setErr(e.message); }
    finally { setCertBusy(""); }
  }

  // ── Issue Certificate: load the verified, auto-computed data for a graduate, then publish it to
  //    the public verify registry (public.certificates) in one click. In-portal PDF generation is next.
  async function openCertModal(m) {
    setErr(""); setOk("");
    setCertModal({ member: m, loading: true, data: null, id: m.member_id || "", type: "", issued: new Date().toISOString().slice(0, 10), period: "01 August 2026 – 30 September 2026", publishing: false, published: false });
    const { data, error } = await supabase.rpc("admin_certificate_data", { p_user_id: m.id });
    if (error) { setErr(error.message); setCertModal((s) => (s ? { ...s, loading: false } : s)); return; }
    setCertModal((s) => (s ? { ...s, loading: false, data, id: (data?.member_id || s.id || "").trim(), type: data?.suggested_type || "Completion Certificate" } : s));
  }
  async function publishCertificate() {
    const c = certModal; if (!c) return;
    setErr(""); setOk("");
    setCertModal((s) => (s ? { ...s, publishing: true } : s));
    const { data, error } = await supabase.rpc("admin_publish_certificate", {
      p_id: (c.id || "").trim(), p_name: c.data?.name, p_type: c.type,
      p_department: c.data?.department, p_cohort: c.data?.cohort ?? 1,
      p_issued: c.issued || null, p_period: (c.period || "").trim() || null,
    });
    if (error) { setErr(error.message); setCertModal((s) => (s ? { ...s, publishing: false } : s)); return; }
    setOk(`Published ${data?.id} to the verify registry.`);
    setCertModal((s) => (s ? { ...s, publishing: false, published: true, id: data?.id || s.id } : s));
  }

  // ── In-app certificate studio: open the ported generator/LOR, pre-filled from the verified
  //    admin_certificate_data, print-ready (browser Print → Save as PDF). The pages live under
  //    /public/certs so their embedded fonts/logos/QR stay out of the app's JS bundle.
  function certStudioUrl(kind) {
    const c = certModal;
    if (!c || !c.data) return null;
    const d = c.data;
    const id = (c.id || d.member_id || "").trim();
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    // member_id = ZDR-<year>-Cohort<N>-<DEPT>-<NNN> → rebuild the same ID in the generator.
    const m = /ZDR-(\d+)-Cohort(\d+)-([A-Za-z]+)-0*(\d+)/i.exec(id);
    const year = m ? m[1] : "2026";
    const cohort = m ? m[2] : String(d.cohort ?? 1);
    const num = m ? m[4] : "";
    // "01 August 2026 – 30 September 2026" → [start, end]
    const periodParts = (c.period || "").split(/[–—-]/).map((x) => x.trim()).filter(Boolean);
    const start = periodParts[0] || "";
    const end = periodParts[1] || periodParts[0] || "";
    let issuedLong = "";
    try { issuedLong = new Date((c.issued || "") + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" }); } catch { issuedLong = ""; }
    const p = new URLSearchParams();
    p.set("name", d.name || "");
    p.set("dept", d.department || "");
    p.set("year", year); p.set("cohort", cohort); if (num) p.set("num", num);
    p.set("cid", id);                        // show the canonical member_id exactly
    p.set("url", origin + "/verify/" + id);  // QR + verify line
    p.set("print", "1");
    if (kind === "lor") {
      p.set("first", (d.name || "").trim().split(/\s+/)[0] || "");
      p.set("start", start); p.set("end", end);
      p.set("rank", d.rank ? `#${d.rank} — Best Intern` : "Top Performer");
      p.set("skills", Array.isArray(d.skills) ? d.skills.slice(0, 6).map((s) => s.skill).join(", ") : "");
      if (d.standout?.title) p.set("stand", d.standout.title + (d.standout.pct != null ? ` — ${d.standout.pct}%` : ""));
      return "/certs/lor.html?" + p.toString();
    }
    const award = kind === "award" || (kind === "auto" && c.type === "Best Intern");
    p.set("type", award ? "award" : "completion");
    p.set("date", end || issuedLong);
    if (award) p.set("rank", d.rank === 2 ? "2nd Place" : d.rank === 3 ? "3rd Place" : "Best Intern");
    return "/certs/certificate.html?" + p.toString();
  }
  function openCertStudio(kind) {
    const url = certStudioUrl(kind);
    if (!url) { setErr("Certificate data hasn't loaded yet — reopen the panel."); return; }
    const w = window.open(url, "_blank", "noopener");
    if (!w) setErr("Popup blocked — allow popups for this site, then click again.");
  }

  // ── Edit an existing task's skills (the create form tags new tasks; this edits them afterwards).
  function openSkillsModal(t) {
    setSkillsModal({ id: t.id, title: t.title, week: t.week, text: Array.isArray(t.skills) ? t.skills.join(", ") : "", busy: false });
  }
  async function saveTaskSkills() {
    const sm = skillsModal; if (!sm) return;
    setErr(""); setOk("");
    setSkillsModal((s) => (s ? { ...s, busy: true } : s));
    const arr = (sm.text || "").split(",").map((x) => x.trim()).filter(Boolean);
    const { error } = await supabase.rpc("admin_set_task_skills", { p_task_id: sm.id, p_skills: arr });
    if (error) { setErr(error.message); setSkillsModal((s) => (s ? { ...s, busy: false } : s)); return; }
    setOk(`Updated skills for Week ${sm.week} · ${sm.title}.`);
    setSkillsModal(null); loadTasks();
  }
  // Approved submissions a member has for THEIR OWN cohort's tasks only. A re-enrolled intern keeps their
  // previous-cohort approvals on the same account, so counting raw subs would read "Ready — Graduate" in the
  // new cohort off 6+ old approvals despite 0 new work. Scope by task cohort (migration 120), like cohortSubs (#171).
  const approvedCount = (m) =>
    subs.filter((s) => s.user_id === m.id && s.status === "approved"
      && String(taskCohortById.get(s.task_id) ?? "") === String(cohortOf(m))).length;
  async function toggleFeeConfirm(userId, confirmed, name) {
    setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_payment_confirmed", { target: userId, confirmed });
    if (error) return setErr(error.message);
    setOk(confirmed ? `Fee confirmed for ${name}.` : `Fee confirmation revoked for ${name}.`);
    loadMembers();
  }
  // Fee grace (migration 133): give an intern extra time to pay. Opens a modal prefilled from any current
  // grace; date + time are read as PKT (UTC+5) and stored as a timestamptz. `until: null` clears it.
  function openGrace(m) {
    setErr(""); setOk("");
    let date = "", time = "23:59";
    if (m.fee_grace_until) {
      const d = new Date(m.fee_grace_until);
      date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
      time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
    }
    setGraceModal({ id: m.id, name: m.display_name || m.full_name || "this intern", date, time, current: m.fee_grace_until || null });
  }
  async function saveGrace() {
    if (!graceModal) return;
    const { id, name, date, time } = graceModal;
    if (!date) return setErr("Pick a date for the grace period.");
    const until = `${date}T${time || "23:59"}:00+05:00`; // chosen date + time, interpreted as PKT (UTC+5, no DST)
    if (Number.isNaN(new Date(until).getTime())) return setErr("That date/time isn't valid.");
    setGraceBusy(true); setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_fee_grace", { target: id, until });
    setGraceBusy(false);
    if (error) return setErr(error.message);
    setOk(`Fee grace for ${name} set to ${fmtPkt(until)}.`);
    setGraceModal(null);
    loadMembers();
  }
  async function clearGrace() {
    if (!graceModal) return;
    const { id, name } = graceModal;
    setGraceBusy(true); setErr(""); setOk("");
    const { error } = await supabase.rpc("admin_set_fee_grace", { target: id, until: null });
    setGraceBusy(false);
    if (error) return setErr(error.message);
    setOk(`Fee grace cleared for ${name}.`);
    setGraceModal(null);
    loadMembers();
  }
  async function cleanup75Days() {
    if (!window.confirm("🧹 75-DAY RETENTION CLEANUP: This will permanently delete all resumes, documents, task submissions, and chat messages older than 75 days for non-admin interns, while preserving their user accounts. Continue?")) return;
    setErr(""); setOk("Running 75-day cleanup...");
    const { data: expiredKeys, error } = await supabase.rpc("cleanup_75day_intern_data");
    if (error) return setErr(error.message);
    let deletedCount = 0;
    if (expiredKeys && expiredKeys.length > 0) {
      for (const key of expiredKeys) {
        if (key) {
          await deleteFromR2(key).catch(() => {});
          deletedCount++;
        }
      }
    }
    setOk(`🧹 Cleanup complete! Purged database records >75 days old and deleted ${deletedCount} archived R2 file(s).`);
    loadMembers(); loadSubs();
  }
  async function saveName() {
    setErr(""); setOk("");
    if (!name.trim() || !me) return;
    const { error } = await supabase.from("profiles").update({ display_name: name.trim() }).eq("id", me.id);
    if (error) return setErr(error.message);
    setMe?.((m) => ({ ...m, display_name: name.trim() }));
    setOk("Display name saved.");
  }

  async function changePassword(e) {
    e.preventDefault();
    setErr(""); setOk("");
    const failed = PW_RULES.filter((r) => !r.test(pw));
    if (failed.length) return setErr("Password must include: " + failed.map((f) => f.label).join(", ") + ".");
    if (pw !== pwConfirm) return setErr("Passwords do not match.");
    setPwBusy(true);
    const { error } = await supabase.auth.updateUser({ password: pw });
    setPwBusy(false);
    if (error) return setErr(error.message);
    setPw(""); setPwConfirm("");
    setOk("🔒 Password updated. Signing you out of all devices…");
    supabase.from("profiles").update({ password_changed_at: new Date().toISOString() }).eq("id", me.id);
    supabase.rpc("log_my_activity", { p_type: "password_changed" });
    emailSelf("Your ZeroDay Reapers password was changed",
      "<p>Your account password was just changed. If this wasn't you, reset it immediately and contact us.</p>");
    setTimeout(() => supabase.auth.signOut({ scope: "global" }), 1200);
  }

  function openEditMember(m) {
    setEditMember({ id: m.id, display_name: m.display_name || "", full_name: m.full_name || "", gender: m.gender || "", country: m.country || "", member_id: m.member_id || "" });
  }
  async function saveMemberProfile() {
    if (!editMember) return;
    setErr(""); setOk("");
    if (!editMember.full_name.trim()) return setErr("Full name is required.");
    setEditBusy(true);
    const { error } = await supabase.rpc("admin_update_profile", {
      target: editMember.id,
      p_display_name: editMember.display_name.trim() || editMember.full_name.trim(),
      p_full_name: editMember.full_name.trim(),
      p_gender: editMember.gender,
      p_country: editMember.country || "",
      p_dial_code: editMember.country ? dialFor(editMember.country) : "",
      p_member_id: editMember.member_id.trim(),
    });
    setEditBusy(false);
    if (error) return setErr(error.message);
    setEditMember(null);
    setOk("Member profile updated.");
    loadMembers();
  }
  async function uploadAvatar(e) {
    setErr(""); setOk("");
    const file = e.target.files?.[0];
    if (!file || !me) return;
    const ext = file.name.split(".").pop();
    const path = `${me.id}/avatar.${ext}`;
    const { error: upErr } = await supabase.storage.from("avatars").upload(path, file, { upsert: true });
    if (upErr) return setErr(upErr.message);
    const { data: pub } = supabase.storage.from("avatars").getPublicUrl(path);
    const url = pub.publicUrl + "?t=" + Date.now();
    await supabase.from("profiles").update({ avatar_url: url }).eq("id", me.id);
    setMe?.((m) => ({ ...m, avatar_url: url }));
    setOk("Avatar updated.");
  }

  async function createTask(e) {
    e.preventDefault(); setErr(""); setOk("");
    if (!taskForm.week || !taskForm.title.trim()) return setErr("Week and title are required.");
    setTaskBusy(true);
    try {
      let file_path = null;
      let file_name = null;
      if (taskFile) {
        const uploaded = await uploadToR2(taskFile, { kind: "task-pdf", week: taskForm.week });
        file_path = uploaded.key;
        file_name = uploaded.name;
      }
      const domainId = taskForm.domain_id ? Number(taskForm.domain_id) : null;
      // Skill Passport (Phase 9): comma-separated tools/skills this task builds → text[] (null when blank).
      const skills = taskForm.skills.split(",").map((s) => s.trim()).filter(Boolean);
      // Scheduled release (optional): a FUTURE publish_at hides the task (RLS, migration 130) and defers
      // its announcement + email to the /api/cron/publish-tasks job. Blank or past = publish now (legacy).
      const publishIso = taskForm.publish_at ? pktLocalInputToISO(taskForm.publish_at) : null;
      const scheduled = !!publishIso && new Date(publishIso).getTime() > Date.now();
      const taskRow = {
        domain_id: domainId,
        week: Number(taskForm.week),
        title: taskForm.title.trim(),
        file_path,
        file_name,
        ram: taskForm.ram || null,
        due_at: pktLocalInputToISO(taskForm.due_at),
        skills: skills.length ? skills : null,
        cohort: publishCohort, // tasks are per-cohort (migration 120) — tag with the selected cohort
      };
      // Only touch the migration-130 columns when actually scheduling, so immediate task creation keeps
      // working even before 130 has been run on the database.
      if (scheduled) {
        taskRow.publish_at = publishIso;
        taskRow.created_by = me.id; // who the deferred announcement posts as
      }
      const { error } = await supabase.from("tasks").insert(taskRow);
      if (error) {
        setTaskBusy(false);
        return setErr(error.message);
      }

      // Scheduled tasks stay silent until the cron releases them; announce + email immediate ones now.
      if (!scheduled) {
        if (domainId) {
          await supabase.from("messages").insert({
            domain_id: domainId,
            user_id: me.id,
            content: `📢 ANNOUNCEMENT: Week ${Number(taskForm.week)} Task is now live — "${taskForm.title.trim()}". Head over to your Tasks tab to download the attached PDF instructions and submit your deliverable!`,
          });
        } else {
          await supabase.from("announcements").insert({
            title: `Week ${Number(taskForm.week)} Task: ${taskForm.title.trim()}`,
            body: `A new task for Week ${Number(taskForm.week)} has been published for all departments. Check your Tasks tab to download the PDF instructions and submit your deliverable!`,
          });
        }

        broadcastEmail(
          { domainId, ram: taskForm.ram || null },
          `New task assigned — Week ${Number(taskForm.week)} — ZeroDay Reapers`,
          `<p>A new task has been assigned: <b>Week ${Number(taskForm.week)} · ${taskForm.title.trim()}</b>.</p><p>Log in to the portal Tasks tab to view the instructions and submit your deliverable.</p>`
        );
      }
      setTaskListWeek(String(taskForm.week));
      setTaskForm({ domain_id: "", week: "", title: "", due_at: "", ram: "", skills: "", publish_at: "" });
      setTaskFile(null);
      setOk(scheduled
        ? `Task scheduled — it goes live and notifies interns on ${fmtLocalAndPKT(publishIso)}.`
        : "Task created & announcement sent.");
      loadTasks();
    } catch (err) {
      setErr(err.message || "Failed to create task");
    } finally {
      setTaskBusy(false);
    }
  }
  async function deleteTask(task) {
    const id = typeof task === "object" ? task.id : task;
    const file_path = typeof task === "object" ? task.file_path : null;
    if (file_path) {
      await deleteFromR2(file_path).catch(() => {});
    }
    await supabase.from("tasks").delete().eq("id", id);
    loadTasks(); loadSubs();
  }
  // Open the grade dialog (canned-feedback picker + editable note).
  function gradeSub(sub, status) {
    setErr("");
    setFbText("");
    setScores({ completeness: "", accuracy: "", evidence: "", report: "", video: "" });
    setGrading({ sub, status });
  }
  async function submitGrade() {
    if (!grading) return;
    const { sub, status } = grading;
    const fb = fbText.trim();
    // The final task (Week 6) can't be approved until both deliverables are in.
    if (status === "approved" && weekNeedsVideo(sub.tasks?.week) && (!sub.file_path || !sub.video_url || !String(sub.video_url).trim())) {
      return setErr("The final task needs both the PDF report and the video link before it can be approved.");
    }
    const rub = rubricForWeek(sub.tasks?.week);
    // Rubric marks apply only on approve; blanks → null, everything else clamped to the axis max.
    const parseScore = (v, max) => {
      if (v === "" || v == null) return null;
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n * 100) / 100)) : null;
    };
    const marks = {};
    for (const a of rub.axes) {
      const name = a.key.replace("score_", "");
      marks[a.key] = status === "approved" ? parseScore(scores[name], a.max) : null;
    }
    const base = { status, feedback: fb || null, graded_by: me.id, graded_at: new Date().toISOString() };
    // Try with the rubric marks; if those columns aren't on the DB yet (migrations 047/051 not run),
    // don't block grading — retry with just status/feedback and flag that the marks weren't stored.
    let marksSkipped = false;
    const { error } = await supabase.from("submissions").update({ ...base, ...marks }).eq("id", sub.id);
    if (error) {
      const retry = await supabase.from("submissions").update(base).eq("id", sub.id);
      if (retry.error) return setErr(retry.error.message || error.message);
      marksSkipped = true;
    }
    // First Blood is now posted server-side to the read-only Milestones feed by the emit_first_blood
    // trigger (migration 053) — this keeps it out of Announcements and off the client.
    setGrading(null);
    loadSubs();
    // Approving a submission auto-cancels the intern's pending change/extension requests server-side
    // (066) — refresh the founder queues so those now-void rows leave the review lists.
    if (status === "approved") { loadExtensions(); loadChangeRequests(); }
    if (marksSkipped) setErr("Grade saved, but rubric marks weren't stored — run migrations 047, 051 & 108 on the database, then re-grade to record the marks.");
    // best-effort email to the student (no-op if Resend key isn't configured)
    const wk = sub.tasks?.week, title = sub.tasks?.title || "your task";
    const subject = `Task ${status === "approved" ? "approved ✅" : "needs changes"} — ZeroDay Reapers`;
    const html = `<p>Hi,</p><p>Your submission for <b>Week ${wk} · ${title}</b> was <b>${status}</b>.</p>`
      + (fb ? `<p><b>Mentor feedback:</b> ${fb}</p>` : "")
      + `<p>— ZeroDay Reapers</p>`;
    notifyUser(sub.user_id, subject, html);
  }
  // name (optional): name the object exactly this. Submission downloads pass the canonical
  // "<Name> <MemberID> Week N.pdf"; opts.inline previews it (named on save). Other callers (attachments)
  // omit name → plain inline open.
  async function downloadSub(key, name, opts) {
    if (!key) return;
    try { await downloadFromR2(key, name, opts); } catch (e) { setErr(e.message); }
  }

  // Payment proofs are private R2 keys (presigned download); legacy values are old public URLs.
  async function openProof(val) {
    if (!val) return;
    if (/^https?:\/\//.test(val)) { window.open(val, "_blank", "noopener"); return; }
    try { await downloadFromR2(val); } catch (e) { setErr(e.message); }
  }

  function toggleSelect(id) {
    setSelectedSubs((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }
  async function bulkApprove() {
    const ids = [...selectedSubs];
    if (!ids.length) return;
    setErr(""); setOk("");
    const { data, error } = await supabase.rpc("admin_bulk_approve_submissions", { ids });
    if (error) return setErr(error.message);
    setSelectedSubs(new Set());
    setOk(`Approved ${data ?? ids.length} submission(s).`);
    loadSubs();
  }
  async function openHistory(s) {
    const { data } = await supabase.from("submission_files")
      .select("*").eq("task_id", s.task_id).eq("user_id", s.user_id)
      .order("uploaded_at", { ascending: false });
    setHistory({ sub: s, files: data || [] });
  }
  function exportFeedbackReport(s) {
    const esc = (v = "") => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const rub = rubricForWeek(s.tasks?.week);
    const overall = s.score_overall != null ? `${gradeValue(s.score_overall)} / ${rub.total}` : "Not scored";
    const axisBoxes = rub.axes.map((a) => `<div class="box">${esc(a.label)}<br><b>${esc(gradeValue(s[a.key]))}/${a.max}</b></div>`).join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Feedback - ${esc(s.profiles?.display_name || "student")}</title><style>
      body{font-family:Arial,sans-serif;max-width:760px;margin:40px auto;color:#111;line-height:1.5}
      h1{font-size:22px;margin:0 0 8px}.muted{color:#666;font-size:13px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:18px 0}
      .box{border:1px solid #ddd;padding:12px}.score{font-size:20px;font-weight:700}.feedback{white-space:pre-wrap;border-left:4px solid #e10600;padding-left:14px}
    </style></head><body>
      <h1>ZeroDay Reapers - Task Feedback</h1>
      <p class="muted">Student: ${esc(s.profiles?.display_name || "Student")} | Task: Week ${esc(s.tasks?.week)} - ${esc(s.tasks?.title || "Task")} | Status: ${esc(s.status)}</p>
      <div class="box"><div class="muted">Overall</div><div class="score">${esc(overall)}</div></div>
      <div class="grid">
        ${axisBoxes}
      </div>
      ${s.video_url ? `<p class="muted">Video demonstration: <a href="${esc(s.video_url)}">${esc(s.video_url)}</a></p>` : ""}
      <h2>Mentor Feedback</h2>
      <p class="feedback">${esc(s.feedback || "No written feedback provided.")}</p>
    </body></html>`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `zdr-feedback-week-${s.tasks?.week || "task"}-${s.profiles?.display_name || "student"}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function postAnn(e) {
    e.preventDefault();
    setErr("");
    if (!ann.title.trim() || !ann.body.trim()) return;
    setAnnBusy(true);
    try {
      let attachment_key = null, attachment_name = null;
      if (annFile) {
        const up = await uploadToR2(annFile, { kind: "announcement" });
        attachment_key = up.key; attachment_name = up.name;
      }
      const link = ann.link.trim();
      const { error } = await supabase.from("announcements").insert({
        title: ann.title.trim(), body: ann.body.trim(),
        link_url: link || null, attachment_key, attachment_name,
      });
      if (error) { setErr(error.message); return; }
      if (annEmail) {
        broadcastEmail(
          {},
          "New announcement — ZeroDay Reapers",
          `<p><b>${ann.title.trim()}</b></p><p>${ann.body.trim()}</p>${link ? `<p><a href="${link}">${link}</a></p>` : ""}<p>Log in to the portal to read more.</p>`
        );
      }
      setAnn({ title: "", body: "", link: "" });
      setAnnFile(null);
      loadAnn();
    } catch (e2) {
      setErr(e2.message || "Could not post announcement.");
    } finally {
      setAnnBusy(false);
    }
  }
  async function delAnn(id) {
    await supabase.from("announcements").delete().eq("id", id);
    loadAnn();
  }

  const input = "panel border border-blood/30 focus:border-blood outline-none px-3 py-2 text-neutral-100 rounded-sm font-mono text-sm";
  const pendingApprovals = members.filter((m) => m.status === "pending" && m.role !== "admin").length;
  const pendingSubs = cohortSubs.filter((s) => s.status === "submitted").length;
  const openModeration = issues.filter((i) => i.status === "open").length + reports.filter((r) => !r.resolved).length;
  // Grading accelerators (Phase 12): ⌘/Ctrl-Enter confirms the open grade dialog when the flag is on.
  useEffect(() => {
    if (!features.grading_accelerators || !grading) return;
    const onKey = (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submitGrade(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [features.grading_accelerators, grading]);
  // Console v2 (Phase 10): ⌘K / Ctrl-K toggles the command palette (only while the flag is on).
  useEffect(() => {
    if (!features.console_v2) return;
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) { e.preventDefault(); setPaletteOpen((v) => !v); }
      else if (e.key === "Escape") setPaletteOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [features.console_v2]);
  // Console v2 (Phase 10): remember the last section across visits (restore once the flag is known, persist on change).
  useEffect(() => {
    if (!features.console_v2) return;
    try { const saved = localStorage.getItem("zdr.adminTab"); if (saved) setActiveTab(saved); } catch {}
  }, [features.console_v2]);
  useEffect(() => {
    if (!features.console_v2) return;
    try { localStorage.setItem("zdr.adminTab", activeTab); } catch {}
  }, [activeTab, features.console_v2]);
  // Global cohort filter: default to the current cohort on first load, then remember later changes.
  useEffect(() => {
    if (cohortFilter !== null) return;
    let saved = null;
    try { saved = localStorage.getItem("zdr.adminCohort"); } catch {}
    setCohortFilter(saved || String(currentCohort || 1));
  }, [currentCohort, cohortFilter]);
  useEffect(() => {
    if (cohortFilter == null) return;
    try { localStorage.setItem("zdr.adminCohort", cohortFilter); } catch {}
  }, [cohortFilter]);
  const founderQueue = iAmFounder ? cohortChangeReqs.length + reportRoster.filter((p) => p.status === "missing").length : 0;
  const tabs = [
    { id: "members", label: "Members", count: pendingApprovals },
    { id: "review", label: "Task Review", count: pendingSubs + cohortExtReqs.length },
    features.interventions ? { id: "interventions", label: "Interventions", count: 0 } : null,
    features.competency_matrix ? { id: "competency", label: "Competency Matrix", count: 0 } : null,
    features.resource_library ? { id: "resources", label: "Resource Library", count: 0 } : null,
    features.office_hours ? { id: "office_hours", label: "Office Hours", count: 0 } : null,
    features.submission_similarity ? { id: "similarity", label: "Submission Similarity", count: 0 } : null,
    features.alumni_board ? { id: "opportunities", label: "Alumni Opportunities", count: 0 } : null,
    features.case_studies ? { id: "posts", label: "Website Posts", count: 0 } : null,
    features.client_portal ? { id: "clients", label: "Client Requests", count: 0 } : null,
    features.waitlist ? { id: "cohort", label: "Cohort Applications", count: 0 } : null,
    features.referrals ? { id: "referrals", label: "Referral Standings", count: 0 } : null,
    iAmFounder ? { id: "founder", label: "Founder Reports", count: founderQueue } : null,
    iAmFounder ? { id: "feature_flags", label: "Feature Flags", count: 0 } : null,
    { id: "comms", label: "Announcements & Sessions", count: announcements.length + sessions.length },
    { id: "moderation", label: "Reports & Moderation", count: openModeration },
    { id: "profile", label: "Admin Settings", count: 0 },
  ].filter(Boolean);

  // Map the available pages into descriptive categories for navigation and the command palette.
  const tabById = Object.fromEntries(tabs.map((t) => [t.id, t]));
  const currentTab = activeTab === "home" ? { label: "Home" } : tabById[activeTab];
  const currentGroup = ADMIN_NAV_GROUPS.find((group) => group.ids.includes(activeTab));
  const hasActivePage = activeTab === "home" ? features.console_v2 : Boolean(currentTab);

  // A remembered page can disappear when a role or feature flag changes. Fall back to a real page
  // instead of leaving the admin area blank with no matching navigation item.
  useEffect(() => {
    if (!hasActivePage) setActiveTab("members");
  }, [hasActivePage]);

  // Cohort switcher (All / C1 / C2 …). Inline beside the title on sm+; on phones it drops to its own row
  // below the title bar (the top bar only has room for the title + Back button). Same buttons in both spots.
  const showCohortSwitcher = cohortFilter != null && cohortOptions.length > 1;
  const renderCohortButtons = () =>
    cohortOptions.map((c) => {
      const on = cohortFilter === c;
      return (
        <button key={c} type="button" onClick={() => setCohortFilter(c)} aria-pressed={on}
          title={c === "all" ? "Show every cohort" : `Show Cohort ${c} only`}
          className={`font-mono text-[10px] uppercase tracking-widest px-2.5 py-1 rounded-sm border transition ${on ? "border-blood bg-blood/20 text-blood" : "border-neutral-700 text-neutral-400 hover:border-blood hover:text-blood"}`}>
          {c === "all" ? "All" : `C${c}`}
        </button>
      );
    });

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 bg-black/60 backdrop-blur-xl border-b border-blood/25">
        <div className="w-full flex items-center justify-between gap-3 px-4 sm:px-6 py-3">
          <span className="font-mono text-sm tracking-widest text-white text-glow truncate min-w-0">ADMIN · ZERO<span className="text-blood">DAY</span> REAPERS</span>
          {showCohortSwitcher && (
            <div className="hidden sm:flex items-center gap-1 shrink-0" role="group" aria-label="Cohort filter">
              <span className="font-mono text-[9px] uppercase tracking-widest text-neutral-500 mr-1">Cohort</span>
              {renderCohortButtons()}
            </div>
          )}
          <button onClick={onBack} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition shrink-0">
            ← Back to chat
          </button>
        </div>
        {showCohortSwitcher && (
          <div className="sm:hidden flex items-center flex-wrap gap-1 px-4 pb-3" role="group" aria-label="Cohort filter">
            <span className="font-mono text-[9px] uppercase tracking-widest text-neutral-500 mr-1">Cohort</span>
            {renderCohortButtons()}
          </div>
        )}
      </header>

      <div className="lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:items-start">
        <AdminNavigation
          tabs={tabs}
          activeTab={activeTab}
          onSelect={setActiveTab}
          showHome={features.console_v2}
          onOpenSearch={features.console_v2 ? () => setPaletteOpen(true) : undefined}
        />

        <main className="min-w-0 w-full px-4 sm:px-6 lg:px-8 py-6 space-y-8">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-neutral-600" aria-label="Current admin location">
          <span>Admin</span>
          <span aria-hidden="true">/</span>
          {activeTab !== "home" && <><span>{currentGroup?.label || "Pages"}</span><span aria-hidden="true">/</span></>}
          <span className="text-neutral-300">{currentTab?.label || "Page"}</span>
        </div>
        {err && <p className="font-mono text-sm text-blood">{err}</p>}
        {ok && <p className="font-mono text-sm text-[#34d399]">{ok}</p>}

        {/* Founder home — signal dashboard (Console v2, Phase 10). Only reachable when console_v2 is on. */}
        {activeTab === "home" && features.console_v2 && (() => {
          const missingCount = reportRoster.filter((p) => p.status === "missing").length;
          const toneCls = { blood: "border-blood/40 text-blood", amber: "border-amber-500/40 text-amber-400", cyan: "border-[#38bdf8]/40 text-[#38bdf8]", neutral: "border-neutral-700 text-neutral-300" };
          const cards = [
            { label: "Pending approvals", n: pendingApprovals, tab: "members", tone: "amber" },
            { label: "Review queue", n: pendingSubs + cohortExtReqs.length, tab: "review", tone: "blood" },
            { label: "At-risk interns", n: cohortHealth.atRisk.length, tab: "review", tone: "blood" },
            iAmFounder ? { label: "Change requests", n: cohortChangeReqs.length, tab: "review", tone: "cyan" } : null,
            iAmFounder ? { label: "No submission (weekly)", n: missingCount, tab: "founder", tone: "neutral" } : null,
            { label: "Open moderation", n: openModeration, tab: "moderation", tone: "cyan" },
          ].filter(Boolean);
          return (
            <section>
              <h2 className="font-mono text-xl text-white mb-1">Founder home</h2>
              <p className="font-mono text-[11px] text-neutral-500 mb-4">What needs you right now — click a card to jump. Press <kbd className="border border-neutral-700 rounded px-1 text-neutral-400">⌘K</kbd> to search anything.</p>
              <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
                {cards.map((c) => (
                  <button key={c.label} type="button" onClick={() => setActiveTab(c.tab)}
                    className={`text-left border rounded-sm bg-ink-900/30 p-4 hover:bg-ink-900/60 transition ${toneCls[c.tone]}`}>
                    <div className="text-3xl font-bold">{c.n > 99 ? "99+" : c.n}</div>
                    <div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500 mt-1">{c.label}</div>
                  </button>
                ))}
              </div>
            </section>
          );
        })()}

        {/* Command palette (Console v2, Phase 10) — ⌘K to jump to any section. */}
        {features.console_v2 && paletteOpen && (
          <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 backdrop-blur-sm p-4 pt-[12vh]" onClick={() => setPaletteOpen(false)}>
            <div className="w-full max-w-lg border border-blood/30 bg-ink-950 rounded-sm overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <input autoFocus value={paletteQuery} onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="Jump to a section…"
                className="w-full bg-transparent border-b border-blood/20 px-4 py-3 font-mono text-sm text-white outline-none placeholder:text-neutral-600" />
              <div className="max-h-80 overflow-y-auto py-1">
                {(() => {
                  const q = paletteQuery.trim().toLowerCase();
                  const entries = [{ id: "home", label: "Home", group: "" }, ...tabs.map((t) => ({ id: t.id, label: t.label, group: ADMIN_NAV_GROUPS.find((g) => g.ids.includes(t.id))?.label || "" }))];
                  const hits = entries.filter((e) => !q || e.label.toLowerCase().includes(q) || e.group.toLowerCase().includes(q));
                  if (hits.length === 0) return <p className="px-4 py-4 font-mono text-xs text-neutral-500">No match.</p>;
                  return hits.map((e) => (
                    <button key={e.id} type="button" onClick={() => { setActiveTab(e.id); setPaletteOpen(false); setPaletteQuery(""); }}
                      className="w-full text-left px-4 py-2 font-mono text-sm text-neutral-200 hover:bg-blood/15 hover:text-white transition flex items-center justify-between gap-3">
                      <span>{e.label}</span>
                      {e.group && <span className="text-[10px] uppercase tracking-widest text-neutral-600">{e.group}</span>}
                    </button>
                  ));
                })()}
              </div>
              <div className="px-4 py-2 border-t border-blood/10 font-mono text-[10px] uppercase tracking-widest text-neutral-600">Esc to close</div>
            </div>
          </div>
        )}

        {/* Intervention Case Management (Phase 1) */}
        {activeTab === "interventions" && features.interventions && (
          <InterventionsPanel me={me} members={cohortMembers} refreshKey={caseRefresh} onOpenProfile={openProfile} />
        )}

        {/* Competency Matrix (Phase 2) */}
        {activeTab === "competency" && features.competency_matrix && (
          <CompetencyMatrix subs={cohortSubs} members={cohortMembers} domains={domains} />
        )}

        {/* Resource Library — admin publishing (Phase 3) */}
        {activeTab === "resources" && features.resource_library && (
          <ResourceManager me={me} domains={domains} />
        )}

        {/* Mentor Office Hours — admin (Phase 4) */}
        {activeTab === "office_hours" && features.office_hours && (
          <OfficeHoursAdmin me={me} members={cohortMembers} domains={domains} />
        )}

        {/* Submission Similarity — admin (Phase 6) */}
        {activeTab === "similarity" && features.submission_similarity && (
          <SimilarityReview me={me} />
        )}

        {/* Alumni Opportunities — admin (Phase 7) */}
        {activeTab === "opportunities" && features.alumni_board && (
          <OpportunitiesAdmin me={me} />
        )}

        {/* Public Posts / Case Studies — admin (Phase 7) */}
        {activeTab === "posts" && features.case_studies && (
          <PostsAdmin me={me} />
        )}

        {/* Website Lead & Client Portal — admin (Phase 8) */}
        {activeTab === "clients" && features.client_portal && (
          <ClientRequestsAdmin me={me} />
        )}

        {/* Cohort 2 applications — accept/reject + confirmation email (Phase 12) */}
        {activeTab === "cohort" && features.waitlist && (
          <CohortApplicationsAdmin />
        )}

        {/* Referral standings — recognition / credit / community-admin fulfilment (Phase 11) */}
        {activeTab === "referrals" && features.referrals && (
          <ReferralAdmin />
        )}

        {/* Feature flags — founder-only in-app on/off toggles (migration 081). onChanged refreshes
            `features` so the flag-gated tabs above appear/disappear without a page reload. */}
        {activeTab === "feature_flags" && iAmFounder && (
          <FeatureFlagsAdmin me={me} onChanged={loadFeatures} />
        )}

        {/* My profile */}
        {activeTab === "profile" && me && (
          <section>
            <h2 className="font-mono text-xl text-white mb-4">My Profile</h2>
            <div className="flex items-center gap-4 flex-wrap">
              <label className="cursor-pointer shrink-0" title="Change avatar">
                <input type="file" accept="image/*" className="hidden" onChange={uploadAvatar} />
                {me.avatar_url ? (
                  <img src={me.avatar_url} alt="" className="h-12 w-12 rounded-full object-cover" />
                ) : (
                  <div className="h-12 w-12 rounded-full flex items-center justify-center font-mono text-sm text-white"
                    style={{ background: colorFor(me.id || me.display_name || "") }}>
                    {initials(me.display_name)}
                  </div>
                )}
              </label>
              <input className={`${input} w-64`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Display name" />
              <button onClick={saveName} className="btn-neon font-mono text-xs uppercase tracking-widest px-5 py-2.5 rounded-sm hover:bg-blood-glow transition">
                Save
              </button>
              {me.email && <span className="font-mono text-xs text-neutral-600">{me.email} · admin</span>}
            </div>

            <form onSubmit={changePassword} className="mt-5 flex items-end gap-3 flex-wrap">
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">New password</label>
                <PasswordInput className={`${input} w-56`} value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Min 12 characters" autoComplete="new-password" />
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Confirm password</label>
                <PasswordInput className={`${input} w-56`} value={pwConfirm} onChange={(e) => setPwConfirm(e.target.value)} placeholder="Re-enter" autoComplete="new-password" />
              </div>
              <button type="submit" disabled={pwBusy || !pw} className="btn-neon font-mono text-xs uppercase tracking-widest px-5 py-2.5 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">
                {pwBusy ? "…" : "Change Password"}
              </button>
            </form>
          </section>
        )}

        {/* Members */}
        {activeTab === "members" && <section>
          {/* Founder-only: choose how new signups are handled — auto-accept (default) or manual approval. */}
          {iAmFounder && (
            <div className="mb-6 p-4 border border-blood/25 rounded-sm bg-ink-900/40">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <h3 className="font-mono text-sm uppercase tracking-widest text-white flex items-center gap-2 flex-wrap">
                    <span>🛂 New Signup Approval</span>
                    <span className={`text-[10px] px-2 py-0.5 rounded-sm border ${requireApproval ? "border-amber-500/40 bg-amber-500/15 text-amber-400" : "border-[#34d399]/40 bg-[#34d399]/10 text-[#34d399]"}`}>
                      {requireApproval ? "Manual approval" : "Auto-accept"}
                    </span>
                  </h3>
                  <p className="font-mono text-[11px] text-neutral-500 mt-1 leading-relaxed max-w-xl">
                    {requireApproval
                      ? "Every new intern who signs up starts as Pending and can't enter the portal until you Accept them below."
                      : "New interns are approved automatically the moment they sign up. Only previously kicked/removed emails are held for approval."}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={requireApproval}
                  disabled={approvalBusy}
                  onClick={() => toggleSignupApproval(!requireApproval)}
                  title={requireApproval ? "Turn off manual approval (auto-accept new signups)" : "Turn on manual approval for new signups"}
                  className={`relative inline-flex h-7 w-14 shrink-0 items-center rounded-full border transition disabled:opacity-50 ${requireApproval ? "bg-amber-500/30 border-amber-500" : "bg-neutral-800 border-neutral-600"}`}
                >
                  <span className={`inline-block h-5 w-5 transform rounded-full transition ${requireApproval ? "translate-x-8 bg-amber-400" : "translate-x-1 bg-neutral-400"}`} />
                </button>
              </div>
            </div>
          )}

          {/* Founder-only: hard open/close new self-signups (e.g. close after Week 2 so no one joins late). */}
          {iAmFounder && (
            <div className="mb-6 p-4 border border-blood/25 rounded-sm bg-ink-900/40">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <h3 className="font-mono text-sm uppercase tracking-widest text-white flex items-center gap-2 flex-wrap">
                    <span>🚪 Portal Signups</span>
                    <span className={`text-[10px] px-2 py-0.5 rounded-sm border ${signupsOpen ? "border-[#34d399]/40 bg-[#34d399]/10 text-[#34d399]" : "border-blood/40 bg-blood/15 text-blood"}`}>
                      {signupsOpen ? "Open" : "Closed"}
                    </span>
                  </h3>
                  <p className="font-mono text-[11px] text-neutral-500 mt-1 leading-relaxed max-w-xl">
                    {signupsOpen
                      ? "New interns can create a portal account. Close this once registration ends (e.g. after Week 2) so no one joins late."
                      : "New account registrations are blocked — the signup screen shows a “closed” message and the server rejects new signups. Existing interns are unaffected."}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={signupsOpen}
                  disabled={signupsBusy}
                  onClick={() => toggleSignupsOpen(!signupsOpen)}
                  title={signupsOpen ? "Close new signups" : "Open new signups"}
                  className={`relative inline-flex h-7 w-14 shrink-0 items-center rounded-full border transition disabled:opacity-50 ${signupsOpen ? "bg-[#34d399]/30 border-[#34d399]" : "bg-neutral-800 border-neutral-600"}`}
                >
                  <span className={`inline-block h-5 w-5 transform rounded-full transition ${signupsOpen ? "translate-x-8 bg-[#34d399]" : "translate-x-1 bg-neutral-400"}`} />
                </button>
              </div>
            </div>
          )}

          {/* Founder-only: which cohort number new member IDs are stamped with. Set to 2 before Cohort 2 signs up. */}
          {iAmFounder && (
            <div className="mb-6 p-4 border border-blood/25 rounded-sm bg-ink-900/40">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <h3 className="font-mono text-sm uppercase tracking-widest text-white flex items-center gap-2 flex-wrap">
                    <span>🏷️ Current Cohort</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-sm border border-[#38bdf8]/40 bg-[#38bdf8]/10 text-[#38bdf8]">Cohort {currentCohort}</span>
                  </h3>
                  <p className="font-mono text-[11px] text-neutral-500 mt-1 leading-relaxed max-w-xl">
                    New member IDs use this cohort, numbered from 001 per department
                    (e.g. <span className="text-neutral-300">ZDR-{new Date().getFullYear()}-Cohort{currentCohort}-OS-001</span>).
                    Set it to <span className="text-neutral-300">2</span> before Cohort 2 interns sign up.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="number" min="1" max="99"
                    value={cohortInput}
                    onChange={(e) => setCohortInput(e.target.value)}
                    className="w-20 bg-black/40 border border-blood/20 rounded-sm px-3 py-2 text-sm text-neutral-100 font-mono focus:outline-none focus:border-blood"
                  />
                  <button
                    type="button"
                    onClick={saveCurrentCohort}
                    disabled={cohortBusy || String(currentCohort) === cohortInput.trim()}
                    className="font-mono text-[11px] uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-3 py-2 rounded-sm hover:bg-[#38bdf8] hover:text-ink-950 transition disabled:opacity-40 disabled:pointer-events-none"
                  >
                    {cohortBusy ? "…" : "Set"}
                  </button>
                </div>
              </div>
              <div className="mt-4 pt-4 border-t border-blood/10 flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <h4 className="font-mono text-xs uppercase tracking-widest text-neutral-300">📅 Cohort {currentCohort} start date</h4>
                  <p className="font-mono text-[11px] text-neutral-500 mt-1 leading-relaxed max-w-xl">
                    When Week 1 begins. Interns who sign up more than a week after this get a
                    <span className="text-amber-400"> ⏱ Late</span> tag. Leave empty to turn late-tagging off for this cohort.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="date"
                    value={cohortStartInput}
                    onChange={(e) => setCohortStartInput(e.target.value)}
                    className="bg-black/40 border border-blood/20 rounded-sm px-3 py-2 text-sm text-neutral-100 font-mono focus:outline-none focus:border-blood"
                  />
                  <button
                    type="button"
                    onClick={saveCohortStart}
                    disabled={cohortStartBusy || (cohortStarts[String(currentCohort)] || "") === cohortStartInput}
                    className="font-mono text-[11px] uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-3 py-2 rounded-sm hover:bg-[#38bdf8] hover:text-ink-950 transition disabled:opacity-40 disabled:pointer-events-none"
                  >
                    {cohortStartBusy ? "…" : "Save"}
                  </button>
                </div>
              </div>
              <div className="mt-4 pt-4 border-t border-blood/10 flex items-center justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <h4 className="font-mono text-xs uppercase tracking-widest text-neutral-300">🔢 Reset member-ID numbering</h4>
                  <p className="font-mono text-[11px] text-neutral-500 mt-1 leading-relaxed max-w-xl">
                    Restart Cohort {currentCohort}&apos;s per-department counter at 001. Deleting a test account doesn&apos;t free its
                    number, so run this after clearing test signups — the next real intern then becomes
                    <span className="text-neutral-300"> …-001</span>. Existing accounts keep their IDs.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={resetCohortNumbering}
                    disabled={numberingBusy}
                    className="font-mono text-[11px] uppercase tracking-widest border border-amber-500/50 text-amber-300 px-3 py-2 rounded-sm hover:bg-amber-500 hover:text-ink-950 transition disabled:opacity-40 disabled:pointer-events-none"
                  >
                    {numberingBusy ? "…" : "Reset to 001"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {pendingApprovals > 0 && (
            <div className="mb-6 p-4 bg-amber-500/10 border border-amber-500/40 rounded-sm">
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-mono text-sm uppercase tracking-widest text-amber-400 font-bold flex items-center gap-2">
                  <span>⏳ Pending Account Approvals ({members.filter((m) => m.status === "pending" && m.role !== "admin").length})</span>
                </h3>
              </div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {members
                  .filter((m) => m.status === "pending" && m.role !== "admin")
                  .map((m) => (
                    <div key={m.id} className="panel border border-amber-500/30 p-3 rounded-sm flex flex-col justify-between gap-3">
                      <div>
                        <div className="font-mono text-sm text-white font-bold truncate">{m.display_name}</div>
                        <div className="font-mono text-xs text-neutral-400 truncate">{m.email}</div>
                        <button
                          onClick={() => setViewMember(m)}
                          className="mt-1.5 font-mono text-[10px] uppercase tracking-widest text-[#38bdf8] hover:underline inline-flex items-center gap-1"
                        >
                          🔍 View full details
                        </button>
                      </div>
                      <div className="flex items-center gap-2 pt-2 border-t border-neutral-800">
                        <button
                          onClick={() => setStatus(m.id, "approved")}
                          className="flex-1 text-xs uppercase tracking-widest bg-[#34d399]/20 border border-[#34d399] text-[#34d399] py-1.5 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-bold"
                        >
                          Accept
                        </button>
                        <button
                          onClick={() => setStatus(m.id, "rejected")}
                          className="flex-1 text-xs uppercase tracking-widest bg-red-500/20 border border-red-500 text-red-400 py-1.5 rounded-sm hover:bg-red-500 hover:text-white transition"
                        >
                          Reject
                        </button>
                        <button
                          onClick={() => deleteMember(m.id, m.display_name)}
                          className="text-xs uppercase tracking-widest bg-neutral-800 border border-neutral-700 text-neutral-400 px-2.5 py-1.5 rounded-sm hover:border-red-500 hover:text-red-400 transition"
                          title="Delete Account"
                        >
                          🗑️
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* Daily login streaks — who's showing up (PKT day boundary) */}
          {(() => {
            const rows = cohortMembers
              .filter((m) => m.role === "student" && !m.is_alumni && !m.banned)
              .map((m) => ({ m, s: streaks[m.id], onlineNow: online.has(m.id), activeToday: !!streaks[m.id]?.active_today || online.has(m.id) }))
              .sort((a, b) => ((b.onlineNow ? 1 : 0) - (a.onlineNow ? 1 : 0)) || ((b.activeToday ? 1 : 0) - (a.activeToday ? 1 : 0)) || ((b.s?.current_streak || 0) - (a.s?.current_streak || 0)));
            const activeToday = rows.filter((r) => r.activeToday).length;
            const onlineNow = rows.filter((r) => r.onlineNow).length;
            const onStreak = rows.filter((r) => (r.s?.current_streak || 0) >= 2).length;
            return (
              <div className="mb-6 border border-blood/20 rounded-sm bg-ink-900/30 p-4">
                <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
                  <div>
                    <h3 className="font-mono text-sm uppercase tracking-widest text-white flex items-center gap-2">🔥 Daily Login Streaks</h3>
                    <p className="font-mono text-[11px] text-neutral-500 mt-1 max-w-xl leading-relaxed">Who's showing up on the portal each day. A day is a Pakistan (PKT) calendar day; a streak stays alive until a full day is missed.</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10px] uppercase tracking-widest border border-[#38bdf8]/40 text-[#38bdf8] rounded-sm px-2 py-1">{onlineNow} online now</span>
                    <span className="font-mono text-[10px] uppercase tracking-widest border border-[#34d399]/40 text-[#34d399] rounded-sm px-2 py-1">{activeToday} active today</span>
                    <span className="font-mono text-[10px] uppercase tracking-widest border border-amber-500/40 text-amber-400 rounded-sm px-2 py-1">{onStreak} on a streak</span>
                  </div>
                </div>
                {streakError && (
                  <p className="font-mono text-[11px] text-amber-400 border border-amber-500/30 bg-amber-500/5 rounded-sm px-3 py-2 mb-3">
                    Activity history is unavailable: {streakError}. Run migration 069, then refresh.
                  </p>
                )}
                {rows.length === 0 ? (
                  <p className="font-mono text-xs text-neutral-500">No interns yet.</p>
                ) : (
                  <div className="max-h-72 overflow-y-auto divide-y divide-blood/10 border border-blood/10 rounded-sm">
                    {rows.map(({ m, s, onlineNow: isOnline, activeToday: wasActiveToday }) => (
                      <button key={m.id} type="button" onClick={() => openProfile(m.id)} className="w-full text-left px-3 py-2 hover:bg-ink-900/60 transition flex items-center justify-between gap-3">
                        <span className="min-w-0 flex items-start gap-2">
                          <span className={`w-2 h-2 rounded-full shrink-0 mt-1.5 ${isOnline ? "bg-[#38bdf8] animate-pulse" : wasActiveToday ? "bg-[#34d399]" : (s?.current_streak || 0) > 0 ? "bg-amber-400" : "bg-neutral-700"}`} />
                          <span className="min-w-0">
                            <span className="flex items-center gap-2">
                              <span className="font-mono text-sm text-white truncate">{m.display_name || m.full_name || "Intern"}</span>
                              {m.member_id && <span className="font-mono text-[10px] text-neutral-600 truncate hidden sm:inline">{m.member_id}</span>}
                              {isOnline && <span className="font-mono text-[9px] uppercase tracking-widest text-[#38bdf8]">online</span>}
                            </span>
                            <span className="block font-mono text-[10px] text-neutral-500 mt-0.5 truncate">Last sign-in {fmtDT(s?.last_login)} · last active {isOnline ? "now" : fmtDT(s?.last_active_at)}</span>
                          </span>
                        </span>
                        <span className="font-mono text-[11px] shrink-0 flex items-center gap-3">
                          <span className={(s?.current_streak || 0) > 0 ? "text-white" : "text-neutral-600"}>🔥 {s?.current_streak || 0}d</span>
                          <span className="text-neutral-600 hidden sm:inline">longest {s?.longest_streak || 0}</span>
                          <span className="text-neutral-500 w-16 text-right">{streakDaysAgo(s?.last_active)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
            <h2 className="font-mono text-xl text-white">Members ({filteredMembers.length}{filteredMembers.length !== membersInCohortScope.length ? ` / ${membersInCohortScope.length}` : ""})</h2>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={cleanup75Days}
                className="font-mono text-xs uppercase tracking-widest bg-neutral-800 border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-[#38bdf8] hover:text-[#38bdf8] transition font-bold shadow-lg flex items-center gap-1.5"
              >
                <span>🧹 Clean Up 75+ Day Intern Data</span>
              </button>
              <button
                onClick={openPaymentProofReminder}
                className="font-mono text-xs uppercase tracking-widest bg-[#38bdf8]/15 border border-[#38bdf8] text-[#38bdf8] px-4 py-2 rounded-sm hover:bg-[#38bdf8] hover:text-ink-950 transition font-bold shadow-lg shadow-[#38bdf8]/10 flex items-center gap-1.5"
              >
                <span>✉ Email Missing Payment Proof ({unpaidReminderRecipients.length})</span>
              </button>
              <button
                type="button"
                onClick={() => downloadPaymentProofCsv(true)}
                disabled={paymentProofSubmittedInterns.length === 0}
                title="Export the name, email, and phone number of interns who uploaded payment proof"
                className="font-mono text-xs uppercase tracking-widest bg-[#34d399]/10 border border-[#34d399]/60 text-[#34d399] px-4 py-2 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-bold shadow-lg flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span>⬇ Proof Submitted CSV ({paymentProofSubmittedInterns.length})</span>
              </button>
              <button
                type="button"
                onClick={() => downloadPaymentProofCsv(false)}
                disabled={paymentProofMissingInterns.length === 0}
                title="Export the member ID, name, email, and phone number of interns who have not uploaded payment proof"
                className="font-mono text-xs uppercase tracking-widest bg-amber-500/10 border border-amber-500/60 text-amber-300 px-4 py-2 rounded-sm hover:bg-amber-500 hover:text-ink-950 transition font-bold shadow-lg flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span>⬇ Missing Proof CSV ({paymentProofMissingInterns.length})</span>
              </button>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap mb-4">
            <input className={input + " flex-1 min-w-[180px]"} placeholder="Search name, email, or member ID…" value={memberSearch} onChange={(e) => setMemberSearch(e.target.value)} />
            <select className={input} value={memberType} onChange={(e) => setMemberType(e.target.value)}>
              <option value="">All types</option>
              <option value="student">Students</option>
              <option value="admin">Admins</option>
              <option value="founder">Founders</option>
              <option value="alumni">Alumni</option>
            </select>
            <select className={input} value={memberDept} onChange={(e) => setMemberDept(e.target.value)}>
              <option value="">All departments</option>
              {domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <select className={input} value={memberStatus} onChange={(e) => setMemberStatus(e.target.value)}>
              <option value="">Any status</option>
              <option value="approved">Approved</option>
              <option value="pending">Pending</option>
              <option value="rejected">Rejected</option>
              <option value="banned">Banned</option>
            </select>
            <select className={input} value={memberSort} onChange={(e) => setMemberSort(e.target.value)} title="Sort members">
              <option value="">Sort: default</option>
              <option value="name">Sort: name (A–Z)</option>
              <option value="country">Sort: country</option>
              <option value="ram">Sort: RAM tier</option>
            </select>
            {(memberSearch || memberType || memberDept || memberStatus || memberSort) && (
              <button onClick={() => { setMemberSearch(""); setMemberType(""); setMemberDept(""); setMemberStatus(""); setMemberSort(""); }}
                className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">Clear</button>
            )}
          </div>
          <div className="overflow-x-auto border border-blood/20 rounded-sm max-h-[32rem] overflow-y-auto">
            <table className="w-full text-sm font-mono">
              <thead className="panel text-neutral-500 uppercase text-xs tracking-widest sticky top-0 z-10">
                <tr>
                  <th className="text-left px-4 py-3">Name</th>
                  <th className="text-left px-4 py-3">Email</th>
                  <th className="text-left px-4 py-3">Joined</th>
                  <th className="text-left px-4 py-3">Streak</th>
                  <th className="text-left px-4 py-3">Domain</th>
                  <th className="text-left px-4 py-3">RAM</th>
                  <th className="text-left px-4 py-3">Timeout</th>
                  <th className="text-left px-4 py-3">Ban / Mute</th>
                  <th className="text-left px-4 py-3">Fee Payment</th>
                  <th className="text-left px-4 py-3">Approval</th>
                  <th className="text-left px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredMembers.length === 0 ? (
                  <tr><td colSpan={11} className="px-4 py-6 text-center text-neutral-500 text-xs italic">No members match your filters.</td></tr>
                ) : sortedMembers.map((m) => (
                  <tr key={m.id} className="border-t border-blood/10">
                    <td className="px-4 py-3 text-white">
                      {isLateComer(m) && <span className="text-amber-400 text-[10px] font-semibold px-1 py-0.5 rounded-sm bg-amber-500/10 mr-1 align-middle" title="Signed up more than a week after their cohort's start date — likely missed Week 1">⏱ Late</span>}
                      {m.display_name} {m.country && <Flag code={m.country} />} {m.is_alumni && <span className="text-[#38bdf8] ml-1" title="Alumni">🎓</span>} {m.is_founder ? <span className="text-amber-400 text-xs font-semibold" title="Founder">👑 Founder</span> : m.role === "admin" && <span className="text-blood text-xs font-semibold">(admin)</span>}
                      {m.member_id && <div className="text-[10px] text-neutral-500 font-mono tracking-wider mt-0.5">{m.member_id}</div>}
                    </td>
                    <td className="px-4 py-3 text-neutral-400">{m.email}</td>
                    <td className="px-4 py-3 text-neutral-500 whitespace-nowrap text-xs">{fmtLocalAndPKT(m.created_at)}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{m.role === "admin" ? <span className="text-neutral-600 text-xs">—</span> : <StreakBadge s={streaks[m.id]} />}</td>
                    <td className="px-4 py-3">
                      {m.role === "admin" ? (
                        <span className="text-blood uppercase text-xs tracking-widest font-semibold">{m.is_founder ? "Founder" : "Admin"}</span>
                      ) : (
                        <select className={input} value={m.domain_id || ""} onChange={(e) => setDomain(m.id, e.target.value)}>
                          <option value="" disabled>—</option>
                          {domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                        </select>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {m.role === "admin" ? (
                        <span className="text-neutral-600 text-xs">—</span>
                      ) : (
                        <select className={input} value={m.ram || ""} onChange={(e) => setRam(m.id, e.target.value)}>
                          <option value="" disabled>—</option>
                          <option value="8GB">8GB</option>
                          <option value="16GB">16GB</option>
                          <option value="24GB">24GB</option>
                        </select>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {m.role === "admin" ? (
                        <span className="text-neutral-600 text-xs">—</span>
                      ) : (
                        <div className="flex flex-col gap-1">
                          <select className={input} defaultValue="" onChange={(e) => { setTimeout_(m.id, e.target.value); e.target.value = ""; }}>
                            <option value="" disabled>Timeout…</option>
                            <option value="5">5 minutes</option>
                            <option value="10">10 minutes</option>
                            <option value="30">30 minutes</option>
                            <option value="60">1 hour</option>
                            <option value="360">6 hours</option>
                            <option value="1440">24 hours</option>
                            <option value="0">Clear timeout</option>
                          </select>
                          {m.timeout_until && new Date(m.timeout_until) > new Date() && (
                            <span className="text-[10px] text-blood">until {new Date(m.timeout_until).toLocaleString([], { timeStyle: "short", dateStyle: "short" })}</span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {!canModerate(m) ? (
                        <span className="text-neutral-600 text-xs">—</span>
                      ) : m.banned ? (
                        <button onClick={() => setBan(m.id, false)} className="text-xs uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1.5 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-medium">
                          Unban
                        </button>
                      ) : (
                        <button onClick={() => setBan(m.id, true)} className="text-xs uppercase tracking-widest border border-blood text-blood px-3 py-1.5 rounded-sm hover:bg-blood hover:text-ink-950 transition font-medium">
                          Ban
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {m.role === "admin" ? (
                        <span className="text-neutral-600 text-xs">—</span>
                      ) : (
                        <div className="flex items-center gap-2 flex-wrap">
                          {m.payment_proof_url ? (
                            <button
                              type="button"
                              onClick={() => openProof(m.payment_proof_url)}
                              className="inline-flex items-center gap-1 text-[11px] uppercase tracking-wider bg-[#34d399]/20 border border-[#34d399] text-[#34d399] px-2.5 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-bold"
                            >
                              <span>📄 Proof</span>
                              <span className="text-[9px]">↗</span>
                            </button>
                          ) : (
                            <span className="text-[11px] uppercase tracking-wider bg-red-500/10 border border-red-500/30 text-red-400 px-2 py-1 rounded-sm font-semibold">
                              No proof
                            </span>
                          )}
                          {m.payment_confirmed ? (
                            <button
                              onClick={() => toggleFeeConfirm(m.id, false, m.display_name)}
                              title="Fee confirmed — click to revoke"
                              className="text-[11px] uppercase tracking-wider bg-[#34d399] text-ink-950 border border-[#34d399] px-2.5 py-1 rounded-sm font-bold hover:opacity-80 transition"
                            >
                              ✓ Fee confirmed
                            </button>
                          ) : (
                            <button
                              onClick={() => toggleFeeConfirm(m.id, true, m.display_name)}
                              title="Confirm this student's fee payment"
                              className="text-[11px] uppercase tracking-wider border border-neutral-600 text-neutral-300 px-2.5 py-1 rounded-sm hover:border-[#34d399] hover:text-[#34d399] transition font-semibold"
                            >
                              Confirm fee
                            </button>
                          )}
                          {(() => {
                            const active = m.fee_grace_until && new Date(m.fee_grace_until).getTime() > Date.now();
                            return (
                              <button
                                type="button"
                                onClick={() => openGrace(m)}
                                title={active ? `Fee grace until ${fmtPkt(m.fee_grace_until)} — Week 2+ unlocked until then. Click to edit or clear.` : "Grant extra time to pay — unlocks Week 2+ until a date you set"}
                                className={active
                                  ? "text-[11px] uppercase tracking-wider bg-amber-400/20 border border-amber-400 text-amber-300 px-2.5 py-1 rounded-sm font-bold hover:opacity-80 transition"
                                  : "text-[11px] uppercase tracking-wider border border-neutral-600 text-neutral-400 px-2.5 py-1 rounded-sm hover:border-amber-400 hover:text-amber-300 transition font-semibold"}
                              >
                                {active ? `⏳ Grace: ${fmtPkt(m.fee_grace_until)}` : "+ Grace"}
                              </button>
                            );
                          })()}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {m.role === "admin" ? (
                        <span className="text-blood uppercase text-xs tracking-widest font-semibold">Approved</span>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className={`text-xs px-2 py-0.5 rounded-sm uppercase tracking-wider font-semibold ${m.status === "pending" ? "bg-amber-500/20 text-amber-400 border border-amber-500/30 animate-pulse" : m.status === "rejected" ? "bg-red-500/20 text-red-400 border border-red-500/30" : "bg-[#34d399]/20 text-[#34d399] border border-[#34d399]/30"}`}>
                            {m.status || "approved"}
                          </span>
                          {m.status !== "approved" && (
                            <button onClick={() => setStatus(m.id, "approved")} title="Approve member" className="text-[10px] uppercase tracking-widest bg-[#34d399]/20 border border-[#34d399] text-[#34d399] px-2 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-bold">
                              ✓
                            </button>
                          )}
                          {m.status !== "rejected" && (
                            <button onClick={() => setStatus(m.id, "rejected")} title="Reject member" className="text-[10px] uppercase tracking-widest bg-red-500/20 border border-red-500 text-red-400 px-2 py-1 rounded-sm hover:bg-red-500 hover:text-white transition font-bold">
                              ✕
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {m.role !== "admin" ? (
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => openEditMember(m)}
                            title="Edit profile (name, gender)"
                            className="text-xs uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-blood hover:text-blood transition font-medium"
                          >
                            Edit
                          </button>
                          {m.is_alumni ? (
                            <button
                              onClick={() => toggleAlumni(m.id, false, m.display_name)}
                              title="Revoke Alumni Status"
                              className="text-xs uppercase tracking-widest border border-[#38bdf8] bg-[#38bdf8]/20 text-[#38bdf8] px-3 py-1.5 rounded-sm transition font-medium"
                            >
                              🎓 Alumni
                            </button>
                          ) : (
                            <button
                              onClick={() => openGraduate(m)}
                              title="Graduate to Alumni Group"
                              className={`text-xs uppercase tracking-widest border px-3 py-1.5 rounded-sm transition font-medium ${approvedCount(m) >= 6 ? "border-[#34d399] bg-[#34d399]/20 text-[#34d399] animate-pulse" : "border-neutral-600 text-neutral-300 hover:border-[#38bdf8] hover:text-[#38bdf8]"}`}
                            >
                              {approvedCount(m) >= 6 ? "🎓 Ready — Graduate" : "Graduate 🎓"}
                            </button>
                          )}
                          <button
                            onClick={() => toggleBestIntern(m.id, !m.is_best_intern, m.display_name)}
                            title={m.is_best_intern ? "Remove Best Intern" : "Mark as Best Intern (max 3 per dept)"}
                            className={`text-xs uppercase tracking-widest border px-3 py-1.5 rounded-sm transition font-medium ${m.is_best_intern ? "border-amber-500 bg-amber-500/20 text-amber-400" : "border-neutral-600 text-neutral-300 hover:border-amber-500 hover:text-amber-400"}`}
                          >
                            {m.is_best_intern ? "🏆 Best" : "🏆 Best?"}
                          </button>
                          {m.is_alumni && (
                            <>
                              <label className={`text-xs uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-blood hover:text-blood transition font-medium cursor-pointer ${certBusy === m.id + "certificate" ? "opacity-50" : ""}`} title="Upload certificate (PDF)">
                                {m.certificate_key ? "📄 Cert ✓" : "📄 Cert"}
                                <input type="file" accept=".pdf" className="hidden" onChange={(e) => uploadCertificate(m, e.target.files?.[0], "certificate")} />
                              </label>
                              <label className={`text-xs uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-amber-500 hover:text-amber-400 transition font-medium cursor-pointer ${certBusy === m.id + "lor" ? "opacity-50" : ""}`} title="Upload Letter of Recommendation (PDF)">
                                {m.lor_key ? "✉ LOR ✓" : "✉ LOR"}
                                <input type="file" accept=".pdf" className="hidden" onChange={(e) => uploadCertificate(m, e.target.files?.[0], "lor")} />
                              </label>
                              <button
                                onClick={() => openCertModal(m)}
                                title="Issue certificate — verify auto-computed details & publish to the public /verify registry"
                                className="text-xs uppercase tracking-widest border border-[#34d399]/60 text-[#34d399] px-3 py-1.5 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition font-medium"
                              >
                                🎖 Issue
                              </button>
                            </>
                          )}
                          {iAmFounder && (
                            <button
                              onClick={() => openResetPw(m)}
                              title="Reset this intern's password (founder only — no current password needed)"
                              className="text-xs uppercase tracking-widest border border-amber-500/70 text-amber-400 px-3 py-1.5 rounded-sm hover:bg-amber-500 hover:text-ink-950 transition font-medium"
                            >
                              🔑 Reset PW
                            </button>
                          )}
                          <button
                            onClick={() => deleteMember(m.id, m.display_name)}
                            title="Permanently delete account"
                            className="text-xs uppercase tracking-widest border border-red-600/70 text-red-400 px-3 py-1.5 rounded-sm hover:bg-red-600 hover:text-white transition font-medium"
                          >
                            Delete
                          </button>
                        </div>
                      ) : canManageAdmin(m) ? (
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => openEditMember(m)}
                            title="Edit admin profile (name, gender)"
                            className="text-xs uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-blood hover:text-blood transition font-medium"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => deleteMember(m.id, m.display_name)}
                            title="Permanently delete this admin account"
                            className="text-xs uppercase tracking-widest border border-red-600/70 text-red-400 px-3 py-1.5 rounded-sm hover:bg-red-600 hover:text-white transition font-medium"
                          >
                            Delete
                          </button>
                        </div>
                      ) : (
                        <span className="text-neutral-600 text-xs">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>}

        {/* Tasks */}
        {activeTab === "review" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Tasks</h2>
          <p className="mb-4 font-mono text-[11px] text-neutral-400">
            Publishing to <span className="font-bold text-blood">Cohort {publishCohort}</span>
            {cohortActive
              ? " (from the cohort switcher above)."
              : ` — the current cohort. Pick a specific cohort in the header switcher to publish to another.`}
          </p>
          <form onSubmit={createTask} className="grid sm:grid-cols-2 gap-3 max-w-2xl mb-6">
            <select className={input} value={taskForm.domain_id} onChange={(e) => setTaskForm((f) => ({ ...f, domain_id: e.target.value }))}>
              <option value="">All domains</option>
              {domains.filter((d) => !["lobby", "alumni"].includes(d.key)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <input className={input} type="number" min="1" max="52" placeholder="Week #" value={taskForm.week} onChange={(e) => setTaskForm((f) => ({ ...f, week: e.target.value }))} />
            <select className={`${input} sm:col-span-2`} value={taskForm.ram} onChange={(e) => setTaskForm((f) => ({ ...f, ram: e.target.value }))}>
              <option value="">All RAM tiers</option>
              <option value="8GB">8GB RAM only</option>
              <option value="16GB">16GB RAM only</option>
              <option value="24GB">24GB RAM only</option>
            </select>
            <input className={`${input} sm:col-span-2`} placeholder="Task title" value={taskForm.title} onChange={(e) => setTaskForm((f) => ({ ...f, title: e.target.value }))} />
            <label className="font-mono text-[11px] text-neutral-500 flex flex-col gap-1 sm:col-span-2">
              Skills / tools this task builds — comma-separated, feeds the Skill Passport (optional)
              <input className={input} placeholder="e.g. Burp Suite, OWASP, Nmap" value={taskForm.skills} onChange={(e) => setTaskForm((f) => ({ ...f, skills: e.target.value }))} />
            </label>
            <div className="sm:col-span-2 flex items-center gap-3 flex-wrap border border-blood/20 rounded-sm p-3 bg-ink-900/40">
              <label className="cursor-pointer font-mono text-xs uppercase tracking-widest bg-neutral-800 border border-neutral-700 text-blood px-4 py-2 rounded-sm hover:border-blood transition">
                <input type="file" accept=".pdf,.zip,.doc,.docx,image/*" className="hidden" onChange={(e) => setTaskFile(e.target.files?.[0] || null)} />
                {taskFile ? "Change PDF / File" : "📎 Attach Task PDF"}
              </label>
              {taskFile ? (
                <div className="flex items-center gap-2 font-mono text-xs text-neutral-300">
                  <span>📄 {taskFile.name}</span>
                  <button type="button" onClick={() => setTaskFile(null)} className="text-neutral-500 hover:text-blood">✕</button>
                </div>
              ) : (
                <span className="font-mono text-xs text-neutral-500">No PDF attached yet (optional)</span>
              )}
            </div>
            <label className="font-mono text-xs text-neutral-500 flex flex-col gap-1 sm:col-span-1">
              Due date — PKT (optional · blank = 7 days after it goes live)
              <input className={input} type="datetime-local" value={taskForm.due_at} onChange={(e) => setTaskForm((f) => ({ ...f, due_at: e.target.value }))} />
            </label>
            <label className="font-mono text-xs text-neutral-500 flex flex-col gap-1 sm:col-span-2">
              Schedule release — PKT (optional; blank = publish now)
              <input className={input} type="datetime-local" value={taskForm.publish_at} onChange={(e) => setTaskForm((f) => ({ ...f, publish_at: e.target.value }))} />
              <span className="text-[10px] text-neutral-600">Future time → the task stays hidden and no email goes out until then, then it auto-publishes and notifies.</span>
            </label>
            <div className="flex items-end sm:col-span-1 justify-end">
              <button disabled={taskBusy} className="btn-neon font-mono text-xs uppercase tracking-widest px-5 py-2.5 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">
                {taskBusy ? "Creating…" : "Create task"}
              </button>
            </div>
          </form>
          <div className="border-t border-blood/10 pt-5">
            <div className="mb-3 flex items-center justify-between gap-3 flex-wrap">
              <h3 className="font-mono text-sm font-bold uppercase tracking-widest text-neutral-200">
                Published tasks{cohortActive ? <span className="text-neutral-500"> · Cohort {cohortFilter}</span> : <span className="text-neutral-500"> · all cohorts</span>}
              </h3>
              <div className="flex items-center gap-3">
                <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-600">{cohortTasks.length} total</span>
                {iAmFounder && (
                  <button
                    type="button"
                    onClick={resetCohortTasks}
                    disabled={tasksResetBusy || !cohortActive}
                    title={cohortActive ? `Delete all published tasks for Cohort ${cohortFilter}` : 'Select a specific cohort in the header switcher first'}
                    className="font-mono text-[10px] uppercase tracking-widest border border-red-600/70 text-red-400 px-3 py-1.5 rounded-sm hover:bg-red-600 hover:text-white transition disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-red-400"
                  >
                    {tasksResetBusy ? "Resetting…" : (cohortActive ? `Reset tasks for Cohort ${cohortFilter}` : "Reset tasks (pick a cohort)")}
                  </button>
                )}
              </div>
            </div>
            <WeekSelector
              weeks={taskWeeks}
              value={taskListWeek}
              onChange={setTaskListWeek}
              countForWeek={(week) => cohortTasks.filter((task) => Number(task.week) === Number(week)).length}
              itemLabel="task"
              ariaLabel="Choose a week of published tasks"
            />
            {taskWeeks.length === 0 ? (
              <p className="rounded-sm border border-neutral-800 p-4 font-mono text-xs text-neutral-500">No tasks have been published yet.</p>
            ) : (
              <div className="overflow-hidden rounded-sm border border-blood/20 bg-ink-900/20">
                <div className="panel flex items-center justify-between border-b border-blood/20 px-4 py-3">
                  <h4 className="font-mono text-sm font-bold uppercase tracking-widest text-blood">Week {taskListWeek}</h4>
                  <span className="font-mono text-[10px] text-neutral-500">{selectedWeekTasks.length} {selectedWeekTasks.length === 1 ? "task" : "tasks"}</span>
                </div>
                <div className="divide-y divide-blood/10">
                  {selectedWeekTasks.map((t) => (
                    <div key={t.id} className="flex items-center justify-between gap-4 p-3 hover:bg-ink-900/40 transition">
                      <div className="font-mono text-sm text-white flex items-center gap-2 flex-wrap">
                        <div>
                          {t.title}
                          <span className="text-neutral-600"> · {t.domains?.name || "All domains"}</span>
                          <span className="text-[#38bdf8]"> · {t.ram || "All RAM"}</span>
                          {t.publish_at && new Date(t.publish_at).getTime() > Date.now() && (
                            <span className="text-amber-400"> · ⏳ scheduled {fmtLocalAndPKT(t.publish_at)}</span>
                          )}
                        </div>
                        {t.file_path && (
                          <button type="button" onClick={() => downloadFromR2(t.file_path)} className="text-xs panel border border-neutral-700 px-2 py-0.5 rounded text-blood hover:border-blood inline-flex items-center gap-1">
                            <span>📄</span>
                            <span className="max-w-[150px] truncate">{t.file_name || "PDF"}</span>
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <button onClick={() => openSkillsModal(t)} title={Array.isArray(t.skills) && t.skills.length ? t.skills.join(", ") : "No skills tagged yet"} className="font-mono text-xs text-neutral-500 hover:text-[#34d399]">
                          🏷 {Array.isArray(t.skills) && t.skills.length ? `${t.skills.length} skill${t.skills.length === 1 ? "" : "s"}` : "skills"}
                        </button>
                        <button onClick={() => deleteTask(t)} className="font-mono text-xs text-neutral-500 hover:text-blood">delete</button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>}

        {/* Workload dashboard — per-domain submission counts */}
        {activeTab === "review" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Cohort Health</h2>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-4">
            <div className="border border-blood/20 rounded-sm bg-ink-900/30 p-3"><div className="text-2xl text-white font-bold">{cohortHealth.activeStudents}</div><div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">active interns</div></div>
            <div className="border border-amber-500/30 rounded-sm bg-ink-900/30 p-3"><div className="text-2xl text-amber-400 font-bold">{cohortHealth.pending}</div><div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">pending review</div></div>
            <div className="border border-[#34d399]/30 rounded-sm bg-ink-900/30 p-3"><div className="text-2xl text-[#34d399] font-bold">{cohortHealth.approvalRate}%</div><div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">approval rate</div></div>
            <div className="border border-blood/20 rounded-sm bg-ink-900/30 p-3"><div className="text-2xl text-white font-bold">{cohortHealth.avgReviewHours ?? "-"}</div><div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">avg review hrs</div></div>
            <div className="border border-blood/40 rounded-sm bg-ink-900/30 p-3"><div className="text-2xl text-blood font-bold">{cohortHealth.atRisk.length}</div><div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">at risk</div></div>
          </div>
          {cohortHealth.atRisk.length > 0 && (
            <div className="border border-blood/20 rounded-sm overflow-hidden bg-ink-900/20">
              <div className="panel px-4 py-2 border-b border-blood/20 flex items-center justify-between gap-3">
                <span className="font-mono text-[11px] uppercase tracking-widest text-neutral-400">At-risk interns</span>
              </div>
              <div className="divide-y divide-blood/10">
                {cohortHealth.atRisk.map((m) => (
                  <div key={m.id} className="px-4 py-3 hover:bg-ink-900/50 transition flex items-center justify-between gap-3">
                    <button type="button" onClick={() => openProfile(m.id)} className="text-left min-w-0 flex-1">
                      <span className="font-mono text-sm text-white">{m.display_name || m.full_name || "Intern"} <span className="text-neutral-600">- {m.member_id || "no id"}</span></span>
                    </button>
                    <span className="font-mono text-[11px] text-neutral-400 hidden md:inline">overdue {m.overdueMissing} - rejected {m.rejectedCount} - approved {m.approvedCount}/{m.totalTasks}</span>
                    {features.interventions && (
                      <button type="button" onClick={() => openCaseFor(m)} disabled={caseBusy}
                        className="font-mono text-[10px] uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-2.5 py-1 rounded-sm hover:bg-[#38bdf8] hover:text-ink-950 transition disabled:opacity-50 shrink-0">
                        Open case
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>}

        {activeTab === "review" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Workload</h2>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {domains.filter((d) => !["lobby", "alumni"].includes(d.key)).map((d) => {
              const ds = cohortSubs.filter((s) => (s.profiles?.domain_id || s.tasks?.domain_id) === d.id);
              const pending = ds.filter((s) => s.status === "submitted").length;
              const approved = ds.filter((s) => s.status === "approved").length;
              const rejected = ds.filter((s) => s.status === "rejected").length;
              return (
                <div key={d.id} className="border border-blood/20 rounded-sm bg-ink-900/30 p-3">
                  <div className="font-mono text-xs uppercase tracking-widest text-blood truncate mb-2" title={d.name}>{d.name}</div>
                  <div className="flex items-center justify-between font-mono text-xs">
                    <span className="text-amber-400" title="Pending review">{pending}⏳</span>
                    <span className="text-[#34d399]" title="Approved">{approved}✓</span>
                    <span className="text-blood" title="Rejected">{rejected}✗</span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>}

        {/* Top contributors — global message leaderboard (admin-only) */}
        {activeTab === "review" && <section>
          <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
            <h2 className="font-mono text-xl text-white">Similarity Risk Scanner</h2>
            <span className={`font-mono text-[10px] uppercase tracking-widest border rounded-sm px-2.5 py-1 ${similarityFlags.length ? "border-amber-500/50 text-amber-400" : "border-[#34d399]/50 text-[#34d399]"}`}>
              {similarityFlags.length ? `${similarityFlags.length} flag${similarityFlags.length === 1 ? "" : "s"}` : "clear"}
            </span>
          </div>
          <p className="font-mono text-[11px] text-neutral-500 mb-3 max-w-2xl leading-relaxed">
            Heuristic scan of submitted filenames by task. It flags duplicate normalized names across interns and names too generic to audit. Full content similarity still needs server-side document text extraction.
          </p>
          {similarityFlags.length === 0 ? (
            <div className="border border-neutral-800 rounded-sm p-4 text-sm text-neutral-500">No filename-level similarity risks found.</div>
          ) : (
            <div className="space-y-2">
              {similarityFlags.map((flag, i) => (
                <div key={i} className="border border-amber-500/30 rounded-sm bg-amber-500/5 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className={`font-mono text-[10px] uppercase tracking-widest ${flag.severity === "high" ? "text-blood" : "text-amber-400"}`}>{flag.severity} risk</span>
                    <span className="font-mono text-[10px] text-neutral-600">{flag.rows.length} submission{flag.rows.length === 1 ? "" : "s"}</span>
                  </div>
                  <p className="font-mono text-xs text-neutral-400 mt-1">{flag.reason}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {flag.rows.map((s) => (
                      <span key={`${s.id}:${s.file_name}`} className="font-mono text-[11px] border border-neutral-800 rounded-sm px-2 py-1 text-neutral-300">
                        {s.profiles?.display_name || "Student"} - W{s.tasks?.week} - {s.file_name || "file"}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>}

        {activeTab === "review" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Top contributors</h2>
          {visibleLeaderboard.length === 0 ? (
            <p className="font-mono text-xs text-neutral-500">No messages yet.</p>
          ) : (
            <div className="border border-blood/20 rounded-sm overflow-hidden bg-ink-900/20 overflow-x-auto">
              <table className="w-full text-sm font-mono">
                <thead className="bg-ink-900/60 text-neutral-500 uppercase text-xs tracking-widest border-b border-blood/10">
                  <tr>
                    <th className="text-left px-4 py-2.5">#</th>
                    <th className="text-left px-4 py-2.5">Member</th>
                    <th className="text-left px-4 py-2.5">Domain</th>
                    <th className="text-right px-4 py-2.5">Messages</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleLeaderboard.map((row, i) => (
                    <tr key={row.user_id} className="border-t border-blood/10 hover:bg-ink-900/40 transition">
                      <td className="px-4 py-2.5 text-neutral-500">{i + 1}</td>
                      <td className="px-4 py-2.5 text-white">{row.display_name || "—"}</td>
                      <td className="px-4 py-2.5 text-neutral-400">{domains.find((d) => d.id === row.domain_id)?.name || "—"}</td>
                      <td className="px-4 py-2.5 text-right text-blood font-bold">{row.cnt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>}

        {/* Extra-time requests — pending only */}
        {activeTab === "review" && cohortExtReqs.length > 0 && (
          <section>
            <h2 className="font-mono text-xl text-white mb-4">Extra-time requests ({cohortExtReqs.length})</h2>
            <div className="space-y-2">
              {cohortExtReqs.map((r) => (
                <div key={r.id} className="border border-blood/20 rounded-sm bg-ink-900/20 p-3 flex items-center justify-between gap-4 flex-wrap">
                  <div className="min-w-0 font-mono text-sm">
                    <span className="text-white">{r.profiles?.display_name || "Student"}</span>
                    <span className="text-neutral-500"> · W{r.tasks?.week} · {r.tasks?.title}</span>
                    <div className="text-[11px] text-neutral-500 mt-0.5 flex flex-wrap items-center gap-x-2">
                      {r.profiles?.member_id && <span className="text-amber-400/90">{r.profiles.member_id}</span>}
                      <span>{domains.find((d) => d.id === r.profiles?.domain_id)?.name || "No department"}</span>
                      <span>· {r.profiles?.ram || "RAM —"}</span>
                    </div>
                    {r.reason && <div className="text-xs text-neutral-400 mt-1 break-words">“{r.reason}”</div>}
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <button onClick={() => { setGrantUntil(defaultGrantUntil(r.task_id)); setGrantExt({ taskId: r.task_id, userId: r.user_id, name: r.profiles?.display_name || "Student", week: r.tasks?.week, taskTitle: r.tasks?.title }); }} className="text-xs uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition">Grant</button>
                    <button onClick={() => decideExtension(r.id, false, 0)} className="text-xs uppercase tracking-widest border border-blood text-blood px-3 py-1 rounded-sm hover:bg-blood hover:text-ink-950 transition">Deny</button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Submission-change requests — founder-only. A student can't replace a pending/rejected
            submission until a founder approves here; approval unlocks exactly one re-upload. */}
        {activeTab === "review" && iAmFounder && cohortChangeReqs.length > 0 && (
          <section>
            <h2 className="font-mono text-xl text-white mb-1">Submission-change requests ({cohortChangeReqs.length})</h2>
            <p className="font-mono text-[11px] text-neutral-500 mb-4">Approving lets the student upload a new version once; it re-enters review as a fresh submission.</p>
            <div className="space-y-2">
              {cohortChangeReqs.map((r) => (
                <div key={r.id} className="border border-blood/20 rounded-sm bg-ink-900/20 p-3 flex items-center justify-between gap-4 flex-wrap">
                  <div className="min-w-0 font-mono text-sm">
                    <span className="text-white">{r.profiles?.display_name || "Student"}</span>
                    <span className="text-neutral-500"> · W{r.tasks?.week} · {r.tasks?.title}</span>
                    <div className="text-[11px] text-neutral-500 mt-0.5 flex flex-wrap items-center gap-x-2">
                      {r.profiles?.member_id && <span className="text-amber-400/90">{r.profiles.member_id}</span>}
                      <span>{domains.find((d) => d.id === r.profiles?.domain_id)?.name || "No department"}</span>
                      <span>· {r.profiles?.ram || "RAM —"}</span>
                      <span>· {fmtLocalAndPKT(r.created_at)}</span>
                    </div>
                    {r.reason && <div className="text-xs text-neutral-400 mt-1 break-words">“{r.reason}”</div>}
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <button onClick={() => decideChangeRequest(r.id, true)} className="text-xs uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition">Approve</button>
                    <button onClick={() => decideChangeRequest(r.id, false)} className="text-xs uppercase tracking-widest border border-blood text-blood px-3 py-1 rounded-sm hover:bg-blood hover:text-ink-950 transition">Deny</button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {grantExt && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setGrantExt(null)}>
            <div className="w-full max-w-sm border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">Grant extra time</h3>
                <button onClick={() => setGrantExt(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              {grantExt.name && (
                <p className="font-mono text-[11px] text-neutral-400 break-words">
                  <span className="text-white">{grantExt.name}</span>
                  {grantExt.week != null && <span className="text-neutral-500"> · Week {grantExt.week}</span>}
                  {grantExt.taskTitle && <span className="text-neutral-500"> · {grantExt.taskTitle}</span>}
                </p>
              )}
              <label className="block font-mono text-[11px] text-neutral-500">Extension deadline — the date &amp; time this intern has until</label>
              <input type="datetime-local" value={grantUntil} onChange={(e) => setGrantUntil(e.target.value)} className={input + " w-full"} />
              <p className="font-mono text-[10px] text-neutral-600">Uses your local time. The intern can submit up to this moment.</p>
              <div className="flex gap-2 justify-end">
                <button onClick={() => setGrantExt(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button
                  onClick={() => grantExtensionUntil(grantExt.taskId, grantExt.userId, grantUntil)}
                  className="font-mono text-xs uppercase tracking-widest bg-[#34d399] text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition">Grant</button>
              </div>
            </div>
          </div>
        )}

        {/* Weekly Task Report — founder-only. A single flat roster (one row per intern per task),
            not grouped by department: each intern's standing is approved, pending, rejected,
            extension requested, or no submission. */}
        {activeTab === "founder" && iAmFounder && (() => {
          const roster = reportRoster;
          const filtered = reportStatus ? roster.filter((p) => p.status === reportStatus) : roster;
          const counts = roster.reduce((acc, p) => { acc[p.status] = (acc[p.status] || 0) + 1; return acc; }, {});
          // Unique-intern recipient counts for the founder email actions (emails aggregate to one per
          // intern). Extensions only count interns whose request was approved — they have a real deadline.
          const emailCounts = {
            rejected: new Set(roster.filter((p) => p.status === "rejected").map((p) => p.id)).size,
            extension: new Set(roster.filter((p) => p.status === "extension" && p.extStatus === "approved" && p.extendedUntil).map((p) => p.id)).size,
            missing: new Set(roster.filter((p) => p.status === "missing").map((p) => p.id)).size,
          };
          return (
            <section>
              <div className="flex items-center justify-between gap-4 flex-wrap mb-1">
                <h2 className="font-mono text-xl text-white">
                  📊 Weekly Task Report {reportWeek && <span className="text-blood text-sm">· Week {reportWeek}</span>} <span className="text-neutral-500 text-sm">({filtered.length}{filtered.length !== roster.length ? ` / ${roster.length}` : ""})</span>
                </h2>
                <div className="flex items-center gap-2 flex-wrap">
                  <select className={input} value={reportDept} onChange={(e) => setReportDept(e.target.value)}>
                    <option value="">All departments</option>
                    {domains.filter((d) => !["lobby", "alumni"].includes(d.key)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                  <select className={input} value={reportStatus} onChange={(e) => setReportStatus(e.target.value)}>
                    <option value="">Any status</option>
                    {Object.entries(REPORT_STATUS_META).map(([k, m]) => <option key={k} value={k}>{m.label}</option>)}
                  </select>
                  {(reportDept || reportStatus) && (
                    <button onClick={() => { setReportDept(""); setReportStatus(""); }}
                      className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">Clear filters</button>
                  )}
                </div>
              </div>
              <WeekSelector
                weeks={taskWeeks}
                value={reportWeek}
                onChange={setReportWeek}
                countForWeek={(week) => weeklyReport
                  .filter((entry) => Number(entry.task.week) === Number(week))
                  .reduce((total, entry) => total + entry.roster.length, 0)}
                itemLabel="record"
                ariaLabel="Choose a week for the founder task report"
              />
              <p className="font-mono text-[11px] text-neutral-500 mb-3 max-w-2xl leading-relaxed">
                The selected week shows each intern's standing on its tasks: approved, pending review, rejected,
                requested extra time, or no submission at all. Click a name for the full profile. An intern is
                counted for every task in their department and RAM tier (or an “All RAM” task) once they’re
                approved and non-alumni — regardless of when they joined.
              </p>
              <div className="flex items-center gap-2 flex-wrap mb-4 font-mono text-[10px] uppercase tracking-widest">
                {Object.entries(REPORT_STATUS_META).map(([k, m]) => (
                  <button key={k} type="button" onClick={() => setReportStatus(reportStatus === k ? "" : k)}
                    title={`Filter: ${m.label}`}
                    className={`inline-flex items-center gap-1.5 border rounded-sm px-2.5 py-1 transition ${reportStatus === k ? "border-blood bg-ink-900/60" : "border-neutral-800 hover:border-neutral-600"}`}>
                    <span>{m.emoji}</span>
                    <span className={m.tone}>{m.label}</span>
                    <span className={`font-bold ${m.tone}`}>{counts[k] || 0}</span>
                  </button>
                ))}
                <button type="button" onClick={downloadNoSubmissionCsv}
                  disabled={!counts.missing}
                  title="Download Full name, Email and phone (with country code) of everyone currently in the No-submission list"
                  className="ml-auto inline-flex items-center gap-1.5 border border-neutral-700 text-neutral-400 rounded-sm px-2.5 py-1 transition hover:border-neon-cyan hover:text-neon-cyan disabled:opacity-40 disabled:hover:border-neutral-700 disabled:hover:text-neutral-400 disabled:cursor-not-allowed">
                  <span>⬇</span>
                  <span>No-submission CSV</span>
                </button>
              </div>
              {/* Founder email actions — email everyone currently in a category (respects the Week/Department
                  filters above). Emails aggregate to one per intern; the extension email goes only to interns
                  whose request was approved, injecting each task's own granted deadline. */}
              <div className="flex items-center gap-2 flex-wrap mb-4 font-mono text-[10px] uppercase tracking-widest">
                <span className="text-neutral-500 mr-1">✉ Email a group:</span>
                <button type="button" onClick={() => openCategoryEmail("rejected")} disabled={!emailCounts.rejected}
                  title='Email every intern currently in the "Rejected" list (respects the filters above)'
                  className="inline-flex items-center gap-1.5 border border-blood/50 text-blood rounded-sm px-2.5 py-1 transition hover:bg-blood hover:text-ink-950 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-blood disabled:cursor-not-allowed">
                  <span>⛔</span><span>Rejected ({emailCounts.rejected})</span>
                </button>
                <button type="button" onClick={() => openCategoryEmail("extension")} disabled={!emailCounts.extension}
                  title="Email interns with an approved extension — each gets their own new deadline"
                  className="inline-flex items-center gap-1.5 border border-[#38bdf8]/50 text-[#38bdf8] rounded-sm px-2.5 py-1 transition hover:bg-[#38bdf8] hover:text-ink-950 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[#38bdf8] disabled:cursor-not-allowed">
                  <span>🕓</span><span>Extension requested ({emailCounts.extension})</span>
                </button>
                <button type="button" onClick={() => openCategoryEmail("missing")} disabled={!emailCounts.missing}
                  title='Email every intern currently in the "No submission" list (respects the filters above)'
                  className="inline-flex items-center gap-1.5 border border-neutral-500 text-neutral-300 rounded-sm px-2.5 py-1 transition hover:bg-neutral-500 hover:text-ink-950 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-neutral-300 disabled:cursor-not-allowed">
                  <span>❌</span><span>No submission ({emailCounts.missing})</span>
                </button>
              </div>
              {roster.length === 0 ? (
                <p className="font-mono text-xs text-neutral-500 italic">No tasks match this filter yet.</p>
              ) : (
                <div className="overflow-x-auto border border-blood/20 rounded-sm max-h-[32rem] overflow-y-auto">
                  <table className="w-full text-xs font-mono whitespace-nowrap">
                    <thead className="panel text-neutral-500 uppercase tracking-widest sticky top-0">
                      <tr>
                        <th className="text-left px-3 py-2">Intern</th>
                        <th className="text-left px-3 py-2">Member ID</th>
                        <th className="text-left px-3 py-2">Dept</th>
                        <th className="text-left px-3 py-2">Task</th>
                        <th className="text-left px-3 py-2">Status</th>
                        <th className="text-left px-3 py-2">Extension</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.length === 0 ? (
                        <tr><td colSpan={6} className="px-3 py-6 text-center text-neutral-500 text-xs italic">No interns match this filter.</td></tr>
                      ) : filtered.map((p) => {
                        const meta = REPORT_STATUS_META[p.status] || REPORT_STATUS_META.missing;
                        return (
                          <tr key={`${p.task.id}:${p.id}`} className="border-t border-blood/10 hover:bg-ink-900/40 transition">
                            <td className="px-3 py-2">
                              <button type="button" onClick={() => openProfile(p.id)} title="View full profile"
                                className="text-left text-white hover:text-blood transition underline decoration-dotted decoration-neutral-600 underline-offset-2">
                                {p.name}
                              </button>
                            </td>
                            <td className="px-3 py-2 text-neutral-400">{p.memberId || "—"}</td>
                            <td className="px-3 py-2 text-neutral-300">{domains.find((d) => d.id === p.deptId)?.name || "—"}</td>
                            <td className="px-3 py-2 text-neutral-400 max-w-[220px] truncate" title={p.task.title}>{p.task.title}</td>
                            <td className="px-3 py-2">
                              <span className={meta.tone}>{meta.emoji} {meta.label}</span>
                              {p.status === "extension" && (p.extStatus === "approved" || p.extStatus === "rejected") && (
                                <span className="text-neutral-500 ml-1">· {p.extStatus === "approved" ? "granted" : "declined"}</span>
                              )}
                              {p.extStatus === "cancelled" && (
                                <span className="text-neutral-500 italic ml-1" title="Extra-time request auto-voided when the submission was approved">· extension voided</span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex flex-col items-start gap-1">
                                <button type="button"
                                  onClick={() => { setGrantUntil(defaultGrantUntil(p.task.id, p.extendedUntil)); setGrantExt({ taskId: p.task.id, userId: p.id, name: p.name, week: p.week, taskTitle: p.task.title }); }}
                                  title="Grant this intern extra time on this task"
                                  className="font-mono text-[10px] uppercase tracking-widest border border-amber-500/50 text-amber-400 px-2.5 py-1 rounded-sm hover:bg-amber-500/10 hover:border-amber-400 transition">
                                  🕓 {p.extStatus === "approved" && p.extendedUntil ? "Change" : "Extend"}
                                </button>
                                {p.extStatus === "approved" && p.extendedUntil && (
                                  <span className="text-[10px] text-[#34d399] normal-case tracking-normal" title="This intern's deadline for this task is extended to here">
                                    until {fmtLocalAndPKT(p.extendedUntil)}
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          );
        })()}

        {/* SLA review queue */}
        {activeTab === "review" && <section>
          <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
            <h2 className="font-mono text-xl text-white">Review Queue</h2>
            <span className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 rounded-sm px-2.5 py-1">oldest first</span>
          </div>
          {reviewQueue.length === 0 ? (
            <div className="border border-neutral-800 rounded-sm p-4 text-sm text-neutral-500">No pending submissions.</div>
          ) : (
            <div className="space-y-2">
              {reviewQueue.map((s) => (
                <div key={`queue:${s.id}`} className="border border-blood/20 rounded-sm bg-ink-900/25 p-3 flex items-center justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-mono text-sm text-white">{s.profiles?.display_name || "Student"} <span className="text-neutral-600">- W{s.tasks?.week} - {s.tasks?.title}</span></div>
                    <div className="font-mono text-[11px] text-neutral-500 mt-0.5">
                      {domains.find((d) => d.id === (s.profiles?.domain_id || s.tasks?.domain_id))?.name || "No department"} - waiting {s.ageHours}h
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[10px] uppercase tracking-widest border rounded-sm px-2 py-1 ${s.priority === "urgent" ? "border-blood text-blood" : s.priority === "high" ? "border-amber-500 text-amber-400" : "border-neutral-700 text-neutral-400"}`}>{s.priority}</span>
                    <button onClick={() => gradeSub(s, "approved")} className="text-xs uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition">Approve</button>
                    <button onClick={() => gradeSub(s, "rejected")} className="text-xs uppercase tracking-widest border border-blood text-blood px-3 py-1 rounded-sm hover:bg-blood hover:text-ink-950 transition">Reject</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>}

        {/* Submissions */}
        {activeTab === "review" && <section>
          <div className="flex items-center justify-between gap-4 flex-wrap mb-4">
            <h2 className="font-mono text-xl text-white">Submissions {submissionWeek && <span className="text-blood text-sm">· Week {submissionWeek}</span>} <span className="text-neutral-500 text-sm">({filteredSubs.length}{filteredSubs.length !== selectedWeekSubs.length ? ` / ${selectedWeekSubs.length}` : ""})</span></h2>
            {selectedSubs.size > 0 && (
              <button onClick={bulkApprove} className="font-mono text-xs uppercase tracking-widest bg-[#34d399] text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition">
                Approve selected ({selectedSubs.size})
              </button>
            )}
            <input className={input + " min-w-[160px]"} placeholder="Search student or task…" value={subSearch} onChange={(e) => setSubSearch(e.target.value)} />
            <select className={input} value={subStatus} onChange={(e) => setSubStatus(e.target.value)}>
              <option value="">All statuses</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="rejected">Rejected</option>
            </select>
            <select
              className={input}
              value={subDomainFilter}
              onChange={(e) => setSubDomainFilter(e.target.value)}
            >
              <option value="">All Departments (Grouped)</option>
              {domains.filter((d) => !["lobby", "alumni"].includes(d.key)).map((d) => {
                const count = selectedWeekSubs.filter((s) => (s.profiles?.domain_id || s.tasks?.domain_id) === d.id).length;
                return <option key={d.id} value={d.id}>{d.name} ({count})</option>;
              })}
            </select>
          </div>
          <WeekSelector
            weeks={submissionWeeks}
            value={submissionWeek}
            onChange={(week) => { setSubmissionWeek(week); setSelectedSubs(new Set()); }}
            countForWeek={(week) => cohortSubs.filter((sub) => Number(sub.tasks?.week) === Number(week)).length}
            itemLabel="submission"
            ariaLabel="Choose a week of submissions"
          />
          {iAmFounder && (
            <p className="font-mono text-[11px] text-neutral-500 mb-4 leading-relaxed">
              👑 Founder override: you can re-open a graded submission and flip its verdict — the
              opposite button (<span className="text-[#34d399]">→ Approve</span> /{" "}
              <span className="text-blood">→ Reject</span>) stays active on already-decided rows.
            </p>
          )}
          <div className="space-y-6">
            {domains
              .filter((d) => !["lobby", "alumni"].includes(d.key) && (!subDomainFilter || String(d.id) === String(subDomainFilter)))
              .map((d) => {
                const domainSubs = filteredSubs.filter((s) => (s.profiles?.domain_id || s.tasks?.domain_id) === d.id);
                if (domainSubs.length === 0) return null;
                return (
                  <div key={d.id} className="border border-blood/20 rounded-sm overflow-hidden bg-ink-900/20">
                    <div className="panel px-4 py-3 border-b border-blood/20 flex items-center justify-between">
                      <h3 className="font-mono text-sm uppercase tracking-widest text-blood font-bold flex items-center gap-2">
                        <span>▸ {d.name}</span>
                        <span className="text-neutral-500 font-normal">({domainSubs.length})</span>
                      </h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm font-mono">
                        <SubHead />
                        <tbody>
                          {domainSubs.length === 0 ? (
                            <tr><td colSpan={6} className="px-4 py-4 text-neutral-500 text-xs italic">No submissions for {d.name}.</td></tr>
                          ) : domainSubs.map((s) => (
                            <SubRow key={s.id} s={s} selected={selectedSubs.has(s.id)} onToggle={toggleSelect} onGrade={gradeSub} onDownload={downloadSub} onHistory={openHistory} onFeedbackView={setFeedbackView} isFounder={iAmFounder} />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })}

            {/* General / Unassigned Submissions */}
            {(() => {
              const assignedIds = new Set(domains.map((d) => d.id));
              const unassignedSubs = filteredSubs.filter((s) => !assignedIds.has(s.profiles?.domain_id) && !assignedIds.has(s.tasks?.domain_id));
              if (unassignedSubs.length === 0) return null;
              if (subDomainFilter) return null;
              return (
                <div className="border border-blood/20 rounded-sm overflow-hidden bg-ink-900/20">
                  <div className="panel px-4 py-3 border-b border-blood/20 flex items-center justify-between">
                    <h3 className="font-mono text-sm uppercase tracking-widest text-neutral-400 font-bold flex items-center gap-2">
                      <span>▸ General / Unassigned</span>
                      <span className="text-neutral-500 font-normal">({unassignedSubs.length})</span>
                    </h3>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm font-mono">
                      <SubHead />
                      <tbody>
                        {unassignedSubs.map((s) => (
                          <SubRow key={s.id} s={s} selected={selectedSubs.has(s.id)} onToggle={toggleSelect} onGrade={gradeSub} onDownload={downloadSub} onHistory={openHistory} onFeedbackView={setFeedbackView} isFounder={iAmFounder} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
            {filteredSubs.length === 0 && (
              <p className="rounded-sm border border-neutral-800 p-4 font-mono text-xs text-neutral-500">No submissions match this week and the selected filters.</p>
            )}
          </div>
        </section>}

        {/* Version-history dialog — all attempts for one submission */}
        {history && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setHistory(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-3" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">Version history</h3>
                <button onClick={() => setHistory(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-xs text-neutral-400">
                {history.sub.profiles?.display_name || "Student"} · W{history.sub.tasks?.week} · {history.sub.tasks?.title}
              </p>
              {history.files.length === 0 ? (
                <p className="font-mono text-xs text-neutral-500">No versioned attempts recorded (only submissions uploaded after this feature shipped are tracked).</p>
              ) : (
                <ul className="space-y-2 max-h-72 overflow-y-auto">
                  {history.files.map((f, i) => (
                    <li key={f.id} className="flex items-center justify-between gap-3 border border-blood/20 rounded-sm px-3 py-2">
                      <div className="min-w-0">
                        <div className="font-mono text-xs text-neutral-200 truncate">{f.file_name || "file"}</div>
                        <div className="font-mono text-[10px] text-neutral-500">
                          {i === 0 ? "latest · " : ""}{fmtLocalAndPKT(f.uploaded_at)}
                        </div>
                        <div className={`font-mono text-[10px] uppercase tracking-widest mt-1 ${f.status === "approved" ? "text-[#34d399]" : f.status === "rejected" ? "text-blood" : "text-amber-400"}`}>
                          {f.status === "approved" ? "Approved" : f.status === "rejected" ? "Needs changes" : "Awaiting review"}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {(f.graded_at || f.status === "approved" || f.status === "rejected") && (
                          <button
                            onClick={() => setFeedbackView({ ...f, tasks: history.sub.tasks, profiles: history.sub.profiles })}
                            className="font-mono text-[10px] uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-2.5 py-1 rounded-sm hover:border-[#38bdf8] hover:text-white transition"
                          >
                            Feedback
                          </button>
                        )}
                        <button onClick={() => downloadSub(f.file_path, submissionFilename({ name: history.sub.profiles?.display_name || history.sub.profiles?.full_name, memberId: history.sub.profiles?.member_id, week: history.sub.tasks?.week, dupIndex: history.files.length - 1 - i }), { inline: true })} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-300 px-2.5 py-1 rounded-sm hover:border-blood hover:text-blood transition">
                          Preview
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* In-portal marks + feedback viewer. HTML export remains optional, not the primary view. */}
        {feedbackView && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" onClick={() => setFeedbackView(null)}>
            <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="font-mono text-sm uppercase tracking-widest text-white">Marks &amp; mentor feedback</h3>
                  {feedbackView.profiles?.display_name && <p className="font-mono text-xs text-neutral-500 mt-1">{feedbackView.profiles.display_name}</p>}
                </div>
                <button onClick={() => setFeedbackView(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <SubmissionFeedbackCard attempt={feedbackView} task={feedbackView.tasks} />
              <div className="flex items-center justify-end gap-2">
                <button onClick={() => exportFeedbackReport(feedbackView)} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-300 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">
                  Download HTML copy
                </button>
                <button onClick={() => setFeedbackView(null)} className="font-mono text-[10px] uppercase tracking-widest btn-neon px-3 py-2 rounded-sm hover:bg-blood-glow transition">Close</button>
              </div>
            </div>
          </div>
        )}

        {/* Complete per-intern attempt history, grouped Week 1, Week 2, ... */}
        {memberFeedback && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" onClick={() => setMemberFeedback(null)}>
            <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-5" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="font-mono text-sm uppercase tracking-widest text-white">All task feedback &amp; marks</h3>
                  <p className="font-mono text-xs text-neutral-500 mt-1">{memberFeedback.member.display_name || memberFeedback.member.full_name || "Intern"} · every uploaded attempt</p>
                </div>
                <button onClick={() => setMemberFeedback(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              {memberFeedback.loading ? (
                <p className="font-mono text-xs text-neutral-500 animate-pulse">Loading feedback history…</p>
              ) : memberFeedback.error && memberFeedback.attempts.length === 0 ? (
                <p className="font-mono text-xs text-blood">Could not load feedback history: {memberFeedback.error}</p>
              ) : memberFeedback.attempts.length === 0 ? (
                <p className="font-mono text-xs text-neutral-500">No submission attempts yet.</p>
              ) : (
                <div className="space-y-6">
                  {groupAttemptsByWeek(memberFeedback.attempts).map(({ week, items }) => (
                    <section key={week}>
                      <h4 className="font-mono text-xs uppercase tracking-[0.2em] text-blood mb-2 border-b border-blood/20 pb-2">
                        {week === "other" ? "Other task feedback" : `Week ${week} feedback`} <span className="text-neutral-600">({items.length} attempt{items.length === 1 ? "" : "s"})</span>
                      </h4>
                      <div className="space-y-3">
                        {items.map((attempt, index) => (
                          <SubmissionFeedbackCard
                            key={attempt.id || `${attempt.task_id}-${attempt.file_path}-${index}`}
                            attempt={attempt}
                            task={attempt.tasks}
                            attemptLabel={attemptLabelFor(attempt, items)}
                          />
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Graduate + Best Intern prompt */}
        {gradModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setGradModal(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">🎓 Graduate {gradModal.name}</h3>
                <button onClick={() => setGradModal(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="text-xs text-neutral-400">They'll move to the Alumni Group (losing domain/lobby access) and see only their badges, documents, and certificate.</p>
              <label className="flex items-center gap-2 text-sm text-neutral-200 cursor-pointer border border-amber-500/40 bg-amber-500/5 rounded-sm px-3 py-2">
                <input type="checkbox" checked={gradModal.best} onChange={(e) => setGradModal((s) => ({ ...s, best: e.target.checked }))} className="accent-amber-500" />
                <span>🏆 Mark as <b>Best Intern</b> (top performer — max 3 per department)</span>
              </label>
              <div className="flex gap-2 justify-end">
                <button onClick={() => setGradModal(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button onClick={confirmGraduate} disabled={gradBusy} className="font-mono text-xs uppercase tracking-widest bg-[#38bdf8] text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition disabled:opacity-50 font-bold">{gradBusy ? "…" : "Graduate"}</button>
              </div>
            </div>
          </div>
        )}

        {/* 🎖 Issue Certificate — verify auto-computed data, then publish it to the /verify registry */}
        {certModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setCertModal(null)}>
            <div className="w-full max-w-lg max-h-[88vh] overflow-y-auto border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">🎖 Issue Certificate — {certModal.member?.display_name}</h3>
                <button onClick={() => setCertModal(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              {certModal.loading ? (
                <p className="font-mono text-xs text-neutral-400">Loading verified data…</p>
              ) : !certModal.data ? (
                <p className="font-mono text-xs text-blood">Could not load certificate data.</p>
              ) : (
                <>
                  <div className="border border-blood/20 bg-ink-900/40 rounded-sm p-4 space-y-2 font-mono text-xs">
                    <div className="text-[10px] uppercase tracking-widest text-[#34d399]">✓ Verified from graded submissions</div>
                    <div className="flex justify-between gap-3"><span className="text-neutral-500">Name</span><span className="text-white text-right break-all">{certModal.data.name}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-neutral-500">Department</span><span className="text-white text-right">{certModal.data.department}</span></div>
                    <div className="flex justify-between gap-3"><span className="text-neutral-500">Overall</span><span className="text-white text-right">{certModal.data.overall_pct != null ? certModal.data.overall_pct + "%" : "— (not graded)"}</span></div>
                    {certModal.data.is_best_intern && certModal.data.rank != null && (
                      <div className="flex justify-between gap-3"><span className="text-neutral-500">Dept rank</span><span className="text-amber-400 text-right">#{certModal.data.rank}{certModal.data.rank_total ? ` of ${certModal.data.rank_total}` : ""} · Best Intern</span></div>
                    )}
                    {certModal.data.standout?.title && (
                      <div className="flex justify-between gap-3"><span className="text-neutral-500">Standout</span><span className="text-white text-right">{certModal.data.standout.title} ({certModal.data.standout.pct}%)</span></div>
                    )}
                    {Array.isArray(certModal.data.skills) && certModal.data.skills.length > 0 && (
                      <div>
                        <div className="text-neutral-500 mb-1">Top skills (from all 6 tasks, ranked)</div>
                        <div className="flex flex-wrap gap-1">
                          {certModal.data.skills.slice(0, 10).map((s, i) => (
                            <span key={i} className="border border-blood/30 rounded px-1.5 py-0.5 text-neutral-300" title={`${s.pct}% · ${s.level}`}>{s.skill}</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="col-span-2">
                      <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Certificate ID</label>
                      <input className={input + " w-full font-mono tracking-wider"} value={certModal.id} onChange={(e) => setCertModal((s) => ({ ...s, id: e.target.value }))} />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Type</label>
                      <select className={input + " w-full"} value={certModal.type} onChange={(e) => setCertModal((s) => ({ ...s, type: e.target.value }))}>
                        <option>Completion Certificate</option>
                        <option>Best Intern</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Issued</label>
                      <input type="date" className={input + " w-full"} value={certModal.issued} onChange={(e) => setCertModal((s) => ({ ...s, issued: e.target.value }))} />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Cohort</label>
                      <input className={input + " w-full"} value={certModal.data.cohort ?? 1} disabled />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Program period</label>
                      <input className={input + " w-full"} value={certModal.period} onChange={(e) => setCertModal((s) => ({ ...s, period: e.target.value }))} />
                    </div>
                  </div>
                  {certModal.published && (
                    <p className="font-mono text-[11px] text-[#34d399] bg-[#34d399]/10 border border-[#34d399]/30 rounded-sm px-3 py-2">
                      ✓ Published. Verify at{" "}
                      <a className="underline hover:text-white" href={`/verify/${encodeURIComponent(certModal.id)}`} target="_blank" rel="noopener noreferrer">/verify/{certModal.id}</a>
                    </p>
                  )}
                  <div className="flex gap-2 items-center justify-end border-t border-neutral-800 pt-3">
                    <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-600 mr-auto">Studio · opens print-ready (Save as PDF)</span>
                    <button onClick={() => openCertStudio("auto")} className="font-mono text-xs uppercase tracking-widest border border-blood text-blood px-4 py-2 rounded-sm hover:bg-blood hover:text-white transition">🖨 Certificate</button>
                    <button onClick={() => openCertStudio("lor")} className="font-mono text-xs uppercase tracking-widest border border-amber-500 text-amber-400 px-4 py-2 rounded-sm hover:bg-amber-500 hover:text-ink-950 transition">🖨 LOR</button>
                  </div>
                  <div className="flex gap-2 justify-end">
                    <button onClick={() => setCertModal(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Close</button>
                    <button onClick={publishCertificate} disabled={certModal.publishing || !certModal.id.trim()} className="font-mono text-xs uppercase tracking-widest bg-[#34d399] text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition disabled:opacity-50 font-bold">{certModal.publishing ? "…" : certModal.published ? "Re-publish" : "Publish to Verify Registry"}</button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* 🏷 Edit an existing task's skills (feeds the LOR key-skills) */}
        {skillsModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setSkillsModal(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">🏷 Skills — Week {skillsModal.week}</h3>
                <button onClick={() => setSkillsModal(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500">{skillsModal.title}</p>
              <textarea className={input + " w-full h-28 resize-none"} placeholder="Comma-separated skills, e.g. Burp Suite, OWASP, Nmap" value={skillsModal.text} onChange={(e) => setSkillsModal((s) => ({ ...s, text: e.target.value }))} />
              <p className="font-mono text-[10px] text-neutral-600">Shown on the LOR's key-skills list — aggregated across the intern's 6 tasks and ranked by score.</p>
              <div className="flex gap-2 justify-end">
                <button onClick={() => setSkillsModal(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button onClick={saveTaskSkills} disabled={skillsModal.busy} className="font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">{skillsModal.busy ? "…" : "Save"}</button>
              </div>
            </div>
          </div>
        )}

        {/* Edit member profile (admin) — not email/password */}
        {editMember && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setEditMember(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">Edit member profile</h3>
                <button onClick={() => setEditMember(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500">Email &amp; password can’t be changed here.</p>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Display name</label>
                <input className={input + " w-full"} value={editMember.display_name} onChange={(e) => setEditMember((s) => ({ ...s, display_name: e.target.value }))} />
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Full name</label>
                <input className={input + " w-full"} value={editMember.full_name} onChange={(e) => setEditMember((s) => ({ ...s, full_name: e.target.value }))} placeholder="Optional" />
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Gender</label>
                <select className={input + " w-full"} value={editMember.gender} onChange={(e) => setEditMember((s) => ({ ...s, gender: e.target.value }))}>
                  <option value="">Not set</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Country</label>
                <select className={input + " w-full"} value={editMember.country} onChange={(e) => setEditMember((s) => ({ ...s, country: e.target.value }))}>
                  <option value="">Not set</option>
                  {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{c.name} ({c.dial})</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Member ID</label>
                <input className={input + " w-full font-mono tracking-wider"} value={editMember.member_id} onChange={(e) => setEditMember((s) => ({ ...s, member_id: e.target.value }))} placeholder="e.g. ZDR-2026-OS-001 (blank for admins)" />
              </div>
              {/* Founder: re-enroll a RETURNING intern into the current cohort. Opens the dedicated modal
                  (fresh Cohort ID + new department + archive old enrollment) — don't hand-edit the ID above. */}
              {iAmFounder && (() => {
                const full = members.find((x) => x.id === editMember.id);
                if (!full || full.role !== "student") return null;
                return (
                  <div className="border-t border-neutral-800 pt-3">
                    <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Returning intern?</label>
                    <button
                      type="button"
                      onClick={() => { setEditMember(null); setReenroll({ member: full, domainId: String(full.domain_id || ""), busy: false }); }}
                      className="w-full font-mono text-xs uppercase tracking-widest border border-amber-500/50 text-amber-400 px-4 py-2.5 rounded-sm hover:border-amber-400 hover:text-white transition"
                      title="Move this intern into the current cohort: issue a fresh Cohort ID, set their new department, and archive the old enrollment to history."
                    >
                      Re-enroll into Cohort {currentCohort}…
                    </button>
                    <p className="text-[10px] text-neutral-500 mt-1">Issues a new Cohort-{currentCohort} ID &amp; department and archives the current enrollment to history. Use this instead of hand-editing the Member ID above.</p>
                  </div>
                );
              })()}
              <div className="flex gap-2 justify-end">
                <button onClick={() => setEditMember(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button onClick={saveMemberProfile} disabled={editBusy} className="font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">{editBusy ? "…" : "Save"}</button>
              </div>
            </div>
          </div>
        )}

        {/* Grade dialog — canned feedback picker + editable note */}
        {grading && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setGrading(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <h3 className="font-mono text-sm uppercase tracking-widest text-white">
                {grading.status === "approved" ? "Approve submission" : "Reject submission"}
              </h3>
              <p className="font-mono text-xs text-neutral-400">
                {grading.sub.profiles?.display_name || "Student"} · W{grading.sub.tasks?.week} · {grading.sub.tasks?.title}
              </p>
              {(grading.sub.status === "approved" || grading.sub.status === "rejected") && grading.sub.status !== grading.status && (
                <p className="font-mono text-[11px] text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-sm px-3 py-2">
                  ⚠️ Changing verdict: currently <b>{grading.sub.status}</b> → will become <b>{grading.status}</b>. The student will be re-notified.
                </p>
              )}
              <select className={input + " w-full"} value="" onChange={(e) => { if (e.target.value) setFbText(e.target.value); }}>
                <option value="">Insert canned feedback…</option>
                {(grading.status === "approved" ? CANNED_APPROVE : CANNED_REJECT).map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              <textarea
                className={input + " w-full h-28 resize-none"}
                placeholder={grading.status === "approved" ? "Optional feedback…" : "Reason for rejection…"}
                value={fbText}
                onChange={(e) => setFbText(e.target.value)}
              />
              {weekNeedsVideo(grading.sub.tasks?.week) && (
                <div className="border border-blood/20 rounded-sm p-3 space-y-1.5 bg-ink-900/40 font-mono text-xs">
                  <div className="text-[10px] uppercase tracking-widest text-neutral-500">Final task deliverables</div>
                  <div className={grading.sub.file_path ? "text-[#34d399]" : "text-amber-400"}>{grading.sub.file_path ? "✓" : "○"} PDF report</div>
                  <div className={grading.sub.video_url ? "text-[#34d399]" : "text-amber-400"}>
                    {grading.sub.video_url ? "✓" : "○"} Video demonstration
                    {grading.sub.video_url && <> · <a href={grading.sub.video_url} target="_blank" rel="noopener noreferrer" className="text-[#38bdf8] hover:underline break-all">watch</a></>}
                  </div>
                  {grading.status === "approved" && (!grading.sub.file_path || !grading.sub.video_url) && (
                    <div className="text-amber-400">Both deliverables are required before the final task can be approved.</div>
                  )}
                </div>
              )}
              {grading.status === "approved" && (() => {
                const rub = rubricForWeek(grading.sub.tasks?.week);
                const clamp = (v, max) => { const n = Number(v); return v === "" || !Number.isFinite(n) ? 0 : Math.max(0, Math.min(max, n)); };
                const overall = Math.round(rub.axes.reduce((sum, a) => sum + clamp(scores[a.key.replace("score_", "")], a.max), 0) * 100) / 100;
                const anySet = rub.axes.some((a) => scores[a.key.replace("score_", "")] !== "");
                const pct = Math.round((overall / rub.total) * 100);
                const field = (a) => {
                  const key = a.key.replace("score_", "");
                  return (
                    <label key={a.key} className="flex items-center justify-between gap-2 font-mono text-xs text-neutral-300">
                      <span>{a.label} <span className="text-neutral-600">/{a.max}</span></span>
                      <input type="number" min={0} max={a.max} step="0.5" value={scores[key]} placeholder="—"
                        onChange={(e) => setScores((s) => ({ ...s, [key]: e.target.value }))}
                        className={input + " w-20 text-right"} />
                    </label>
                  );
                };
                return (
                  <div className="border border-blood/20 rounded-sm p-3 space-y-2 bg-ink-900/40">
                    <div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Marks (optional · total /{rub.total})</div>
                    {features.grading_accelerators && !rub.isFinal && (
                      <div className="flex flex-wrap gap-1.5">
                        {[["Excellent", [10, 10, 9, 9]], ["Strong", [8, 8, 8, 8]], ["Solid", [7, 7, 6, 7]], ["Borderline", [6, 5, 5, 6]]].map(([lbl, v]) => (
                          <button key={lbl} type="button"
                            onClick={() => setScores((s) => ({ ...s, completeness: String(v[0]), accuracy: String(v[1]), evidence: String(v[2]), report: String(v[3]) }))}
                            className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-300 px-2 py-1 rounded-sm hover:border-[#34d399] hover:text-[#34d399] transition">{lbl}</button>
                        ))}
                        <button type="button" onClick={() => setScores((s) => ({ ...s, completeness: "", accuracy: "", evidence: "", report: "" }))}
                          className="font-mono text-[10px] uppercase tracking-widest border border-neutral-800 text-neutral-500 px-2 py-1 rounded-sm hover:text-blood transition">Clear</button>
                      </div>
                    )}
                    {rub.axes.map((a) => field(a))}
                    <div className="flex items-center justify-between border-t border-blood/10 pt-2 font-mono text-xs">
                      <span className="text-neutral-400 uppercase tracking-widest">Overall</span>
                      <span className="font-bold text-white">
                        {anySet ? overall : "—"}<span className="text-neutral-600"> / {rub.total}</span>
                        {anySet && <span className="text-[#34d399] ml-2">{pct}%</span>}
                      </span>
                    </div>
                  </div>
                );
              })()}
              {err && <p className="font-mono text-xs text-blood bg-blood/10 border border-blood/30 rounded-sm px-3 py-2">{err}</p>}
              <div className="flex gap-2 justify-end">
                <button onClick={() => setGrading(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button onClick={submitGrade}
                  disabled={grading.status === "approved" && weekNeedsVideo(grading.sub.tasks?.week) && (!grading.sub.file_path || !grading.sub.video_url)}
                  title={grading.status === "approved" && weekNeedsVideo(grading.sub.tasks?.week) && (!grading.sub.file_path || !grading.sub.video_url) ? "The final task needs both the PDF report and the video link before it can be approved." : undefined}
                  className={`font-mono text-xs uppercase tracking-widest px-4 py-2 rounded-sm transition disabled:opacity-40 disabled:pointer-events-none ${grading.status === "approved" ? "bg-[#34d399] text-ink-950 hover:opacity-90" : "btn-neon hover:bg-blood-glow"}`}>
                  Confirm {grading.status === "approved" ? "approve" : "reject"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Founder-only: reset an intern's password (no current password needed) */}
        {resetPw && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setResetPw(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">Reset password</h3>
                <button onClick={() => setResetPw(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500 leading-relaxed">
                Set a new password for <span className="text-neutral-200">{resetPw.name}</span>. They can sign in with it immediately and change it afterwards. Founder-only — their current password is not required.
              </p>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">New password</label>
                <PasswordInput className={`${input} w-full`} value={resetPwValue} onChange={(e) => setResetPwValue(e.target.value)} placeholder="Min 12 characters" autoComplete="new-password" />
              </div>
              <div>
                <label className="block text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Confirm password</label>
                <PasswordInput className={`${input} w-full`} value={resetPwConfirm} onChange={(e) => setResetPwConfirm(e.target.value)} placeholder="Re-enter" autoComplete="new-password" />
              </div>
              {resetPwErr && <p className="font-mono text-xs text-blood bg-blood/10 border border-blood/30 rounded-sm px-3 py-2">{resetPwErr}</p>}
              <div className="flex gap-2 justify-end">
                <button onClick={() => setResetPw(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
                <button onClick={submitResetPw} disabled={resetPwBusy} className="font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">
                  {resetPwBusy ? "Resetting…" : "Reset password"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Founder: email all at-risk interns — editable message + selectable recipients (name + progress injected per intern) */}
        {iAmFounder && emailModal && (() => {
          const tpl = CATEGORY_EMAIL[emailCategory] || {};
          return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => !emailSending && setEmailModal(false)}>
            <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-3">
                <h3 className="font-mono text-lg text-white">✉ Email — {tpl.label} interns</h3>
                <button onClick={() => !emailSending && setEmailModal(false)} className="text-neutral-500 hover:text-white text-2xl leading-none">×</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500 leading-relaxed">
                Each intern is greeted by name; the task(s) that put them in this list{emailCategory === "extension" ? " — with each task's own extended deadline —" : ""} are added automatically. You're editing the shared message below.
              </p>
              <div className="border border-blood/40 bg-blood/10 rounded-sm px-3 py-2">
                <span className="font-mono text-[10px] uppercase tracking-widest text-blood">Every email opens with this (not editable):</span>
                <p className="font-mono text-[11px] text-neutral-200 mt-1">{EMAIL_REPLY_NOTICE}</p>
              </div>
              <div>
                <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Subject</label>
                <input className={input + " w-full"} value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} />
              </div>
              <div>
                <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Message</label>
                <textarea rows={7} className={input + " w-full resize-y"} value={emailMessage} onChange={(e) => setEmailMessage(e.target.value)} />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Recipients ({emailSelected.size}/{emailRecipients.length})</label>
                  <div className="flex items-center gap-3">
                    <button type="button" onClick={() => setEmailSelected(new Set(emailRecipients.map((r) => r.id)))} className="font-mono text-[10px] uppercase tracking-widest text-[#38bdf8] hover:underline">Select all</button>
                    <button type="button" onClick={() => setEmailSelected(new Set())} className="font-mono text-[10px] uppercase tracking-widest text-neutral-500 hover:underline">None</button>
                  </div>
                </div>
                <div className="border border-blood/15 rounded-sm max-h-56 overflow-y-auto divide-y divide-blood/10">
                  {emailRecipients.length === 0 ? (
                    <p className="px-3 py-4 font-mono text-xs text-neutral-500 text-center">No interns in this list.</p>
                  ) : emailRecipients.map((r) => (
                    <label key={r.id} className="flex items-center gap-3 px-3 py-2 hover:bg-ink-900/50 cursor-pointer">
                      <input type="checkbox" checked={emailSelected.has(r.id)} onChange={() => toggleEmailRecipient(r.id)} className="accent-blood shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="font-mono text-sm text-white truncate block">{r.name} <span className="text-neutral-600">{r.email || "no email"}</span></span>
                        <span className="font-mono text-[10px] text-neutral-500 block truncate">
                          {emailCategory === "extension"
                            ? r.tasks.map((t) => `Week ${t.week} → ${fmtLocalAndPKT(t.extendedUntil)}`).join(" · ")
                            : r.tasks.map((t) => `Week ${t.week}`).join(" · ")}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button onClick={() => setEmailModal(false)} disabled={emailSending} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-neutral-500 transition disabled:opacity-50">Cancel</button>
                <button onClick={sendCategoryEmails} disabled={emailSending || emailSelected.size === 0} className="font-mono text-xs uppercase tracking-widest bg-blood/20 border border-blood text-blood px-4 py-2 rounded-sm hover:bg-blood hover:text-ink-950 transition font-bold disabled:opacity-50">
                  {emailSending ? "Sending…" : `Send to ${emailSelected.size}`}
                </button>
              </div>
            </div>
          </div>
          );
        })()}

        {/* Payment-proof reminder — selectable audience, preview, and explicit confirmation before sending. */}
        {paymentReminderOpen && (() => {
          const estimatedDeadline = new Date(paymentReminderOpenedAt + paymentReminderHours * 60 * 60 * 1000)
            .toLocaleString("en-PK", { timeZone: "Asia/Karachi", dateStyle: "full", timeStyle: "short" });
          return (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
              onClick={() => !paymentReminderSending && setPaymentReminderOpen(false)}
              role="dialog"
              aria-modal="true"
              aria-labelledby="payment-reminder-title"
            >
              <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto border border-[#38bdf8]/40 bg-ink-950 rounded-sm p-6 space-y-5" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 id="payment-reminder-title" className="font-mono text-lg text-white">Payment-proof reminder</h3>
                    <p className="font-mono text-[11px] text-neutral-500 mt-1">Edit the email below — nothing is sent until you confirm.</p>
                  </div>
                  <button onClick={() => !paymentReminderSending && setPaymentReminderOpen(false)} aria-label="Close" className="text-neutral-500 hover:text-white text-2xl leading-none">×</button>
                </div>

                <div>
                  <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-2">Final grace period</label>
                  <div className="flex gap-2">
                    {[24, 48].map((hours) => (
                      <button
                        key={hours}
                        type="button"
                        onClick={() => setPaymentReminderHours(hours)}
                        className={`font-mono text-xs uppercase tracking-widest border px-4 py-2 rounded-sm transition ${paymentReminderHours === hours ? "border-amber-400 bg-amber-400/15 text-amber-300" : "border-neutral-700 text-neutral-400 hover:border-neutral-500"}`}
                      >
                        {hours} hours{hours === 48 ? " · Recommended" : ""}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-3">
                  <div>
                    <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Subject</label>
                    <input className={input + " w-full"} value={paymentReminderSubject} onChange={(e) => setPaymentReminderSubject(e.target.value)} />
                  </div>
                  <div>
                    <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Message</label>
                    <textarea rows={12} className={input + " w-full resize-y"} value={paymentReminderMessage} onChange={(e) => setPaymentReminderMessage(e.target.value)} />
                    <p className="font-mono text-[10px] text-neutral-500 mt-1 leading-relaxed">
                      Filled in per recipient: <span className="text-amber-300">{"{{first_name}}"}</span>, <span className="text-amber-300">{"{{hours}}"}</span> ({paymentReminderHours}), <span className="text-amber-300">{"{{deadline}}"}</span> (~{estimatedDeadline} PKT). The ZeroDay Reapers layout is added automatically and links are made clickable.
                    </p>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <div>
                      <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Recipients ({selectedPaymentReminderRecipients.length} of {unpaidReminderRecipients.length})</span>
                      <p className="font-mono text-[10px] text-amber-400 mt-1">Payment status is rechecked when Send is clicked.</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => setPaymentReminderExcluded(new Set())} disabled={paymentReminderSending || paymentReminderExcluded.size === 0} className="font-mono text-[10px] uppercase tracking-widest text-[#38bdf8] hover:text-white disabled:text-neutral-700 transition">Include all</button>
                      <span className="text-neutral-700">·</span>
                      <button type="button" onClick={() => setPaymentReminderExcluded(new Set(unpaidReminderRecipients.map((recipient) => recipient.id)))} disabled={paymentReminderSending || paymentReminderExcluded.size === unpaidReminderRecipients.length} className="font-mono text-[10px] uppercase tracking-widest text-amber-400 hover:text-white disabled:text-neutral-700 transition">Exclude all</button>
                    </div>
                  </div>
                  <p className="text-xs text-neutral-400 mb-2">Uncheck anyone who requested a payment extension or reported a problem sending the payment.</p>
                  <div className="border border-[#38bdf8]/15 rounded-sm max-h-52 overflow-y-auto divide-y divide-neutral-800">
                    {unpaidReminderRecipients.map((recipient) => {
                      const excluded = paymentReminderExcluded.has(recipient.id);
                      const recipientName = recipient.display_name || recipient.full_name || "Unnamed member";
                      return (
                        <label key={recipient.id} className={`px-3 py-2 flex items-center gap-3 cursor-pointer transition ${excluded ? "bg-amber-500/5 opacity-60" : "hover:bg-[#38bdf8]/5"}`}>
                          <input
                            type="checkbox"
                            checked={!excluded}
                            onChange={() => togglePaymentReminderRecipient(recipient.id)}
                            disabled={paymentReminderSending}
                            aria-label={`Include ${recipientName} in the payment-proof reminder`}
                            className="accent-[#38bdf8] cursor-pointer disabled:cursor-not-allowed"
                          />
                          <span className="min-w-0 flex-1">
                            <span className={`block text-sm truncate ${excluded ? "text-neutral-500 line-through" : "text-white"}`}>{recipientName}</span>
                            <span className="block font-mono text-[11px] text-neutral-500 truncate">{recipient.email}</span>
                          </span>
                          <span className={`font-mono text-[9px] uppercase tracking-widest shrink-0 ${excluded ? "text-amber-400" : "text-[#34d399]"}`}>{excluded ? "Excluded" : "Included"}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="border border-amber-500/30 bg-amber-500/10 rounded-sm px-3 py-2 text-xs text-amber-200">
                  Confirming sends one private, personalized email only to the {selectedPaymentReminderRecipients.length} selected member{selectedPaymentReminderRecipients.length === 1 ? "" : "s"}. {paymentReminderExcluded.size} member{paymentReminderExcluded.size === 1 ? " is" : "s are"} excluded. Recipient addresses are not exposed to one another.
                </div>

                <div className="flex items-center justify-end gap-2">
                  <button onClick={() => setPaymentReminderOpen(false)} disabled={paymentReminderSending} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-neutral-500 transition disabled:opacity-50">Cancel</button>
                  <button onClick={sendPaymentProofReminder} disabled={paymentReminderSending || selectedPaymentReminderRecipients.length === 0} className="font-mono text-xs uppercase tracking-widest bg-[#38bdf8]/15 border border-[#38bdf8] text-[#38bdf8] px-4 py-2 rounded-sm hover:bg-[#38bdf8] hover:text-ink-950 transition font-bold disabled:opacity-50">
                    {paymentReminderSending ? "Sending…" : `Confirm & send to ${selectedPaymentReminderRecipients.length}`}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Signup details — everything an intern entered when they registered (review before approving) */}
        {viewMember && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setViewMember(null)}>
            <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white flex items-center gap-2">
                  <span>Signup details</span>
                  <span className={`text-[10px] px-2 py-0.5 rounded-sm uppercase tracking-wider font-semibold ${viewMember.status === "pending" ? "bg-amber-500/20 text-amber-400 border border-amber-500/30" : viewMember.status === "rejected" ? "bg-red-500/20 text-red-400 border border-red-500/30" : "bg-[#34d399]/20 text-[#34d399] border border-[#34d399]/30"}`}>
                    {viewMember.status || "approved"}
                  </span>
                </h3>
                <button onClick={() => setViewMember(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500 leading-relaxed">
                Everything this intern entered when they signed up.
              </p>
              {(() => {
                const dept = domains.find((d) => d.id === viewMember.domain_id)?.name || "—";
                const countryName = viewMember.country ? (COUNTRIES.find((c) => c.code === viewMember.country)?.name || viewMember.country) : null;
                const dial = viewMember.dial_code || (viewMember.country ? dialFor(viewMember.country) : "");
                const rows = [
                  ["Full name", viewMember.full_name || "—"],
                  ["Display name", viewMember.display_name || "—"],
                  ["Email", viewMember.email || "—"],
                  ["Department", dept],
                  ["RAM", viewMember.ram || "—"],
                  ["Country", countryName ? <span className="inline-flex items-center gap-1.5"><Flag code={viewMember.country} />{countryName}</span> : "—"],
                  ["Phone", viewMember.phone ? `${dial ? dial + " " : ""}${viewMember.phone}` : "—"],
                  ["Gender", viewMember.gender ? <span className="capitalize">{viewMember.gender}</span> : "—"],
                  ["Member ID", viewMember.member_id || "—"],
                  ["Discord", viewMember.discord_username || "—"],
                  ["LinkedIn", viewMember.linkedin_url
                    ? <a href={viewMember.linkedin_url} target="_blank" rel="noopener noreferrer" className="text-[#38bdf8] hover:underline break-all">{viewMember.linkedin_url}</a>
                    : "—"],
                  ["CV / Resume", viewMember.cv_key
                    ? <button type="button" onClick={() => downloadFromR2(viewMember.cv_key, viewMember.cv_name || "cv.pdf", { inline: true })} className="text-[#34d399] hover:underline">📄 {viewMember.cv_name || "View CV"}</button>
                    : "—"],
                  ["Signed up", fmtLocalAndPKT(viewMember.created_at)],
                  ...(viewMember.role !== "admin" ? [
                    ["Referrals", (() => {
                      if (refBoard === null) return <span className="text-neutral-500">…</span>;
                      const e = refBoard.find((r) => r.referrer_id === viewMember.id);
                      if (!e || !((e.total || 0) + (e.applied || 0))) return <span className="text-neutral-500">None yet</span>;
                      return (
                        <span className="inline-flex items-center gap-2 flex-wrap justify-end">
                          <span className="text-[#34d399] font-bold">{e.total || 0} joined</span>
                          {e.applied > 0 && <span className="text-neutral-400">· {e.applied} applied</span>}
                          {e.approved > 0 && <span className="text-neutral-500">· {e.approved} approved</span>}
                        </span>
                      );
                    })()],
                    ["Login streak", (() => {
                      const s = streaks[viewMember.id];
                      return s
                        ? <span className="inline-flex items-center gap-2 flex-wrap justify-end"><StreakBadge s={s} /><span className="text-neutral-500">longest {s.longest_streak} · {s.total_days} days</span></span>
                        : "No logins recorded yet";
                    })()],
                    ["Last sign-in", fmtDT(streaks[viewMember.id]?.last_login)],
                    ["Last active", fmtDT(streaks[viewMember.id]?.last_active_at)],
                  ] : []),
                ];
                return (
                  <div className="border border-blood/20 rounded-sm divide-y divide-blood/10">
                    {rows.map(([label, val]) => (
                      <div key={label} className="flex items-start justify-between gap-4 px-3 py-2">
                        <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-500 pt-0.5 shrink-0">{label}</span>
                        <span className="font-mono text-xs text-neutral-100 text-right break-all">{val}</span>
                      </div>
                    ))}
                  </div>
                );
              })()}
              {viewMember.role !== "admin" && (
                <button
                  type="button"
                  onClick={() => { const member = viewMember; setViewMember(null); openMemberFeedback(member); }}
                  className="w-full font-mono text-xs uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-4 py-2.5 rounded-sm hover:border-[#38bdf8] hover:text-white transition"
                >
                  View all weekly feedback &amp; marks
                </button>
              )}
              {viewEnrollments.filter((e) => e.status === "archived").length > 0 && (
                <div className="border border-blood/15 rounded-sm divide-y divide-blood/10">
                  <div className="px-3 py-1.5 font-mono text-[10px] uppercase tracking-widest text-neutral-500">Previous cohorts</div>
                  {viewEnrollments.filter((e) => e.status === "archived").sort((a, b) => a.cohort - b.cohort).map((e) => (
                    <div key={e.id} className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="font-mono text-[11px] text-neutral-300">Cohort {e.cohort}</span>
                      <span className="font-mono text-[11px] text-neutral-400 text-right break-all">{domains.find((d) => d.id === e.domain_id)?.name || "—"}{e.member_id ? ` · ${e.member_id}` : ""}</span>
                    </div>
                  ))}
                </div>
              )}
              {iAmFounder && viewMember.role === "student" && (
                <button
                  type="button"
                  onClick={() => { const member = viewMember; setViewMember(null); setReenroll({ member, domainId: String(member.domain_id || ""), busy: false }); }}
                  className="w-full font-mono text-xs uppercase tracking-widest border border-amber-500/50 text-amber-400 px-4 py-2.5 rounded-sm hover:border-amber-400 hover:text-white transition"
                  title="For a returning intern joining a new cohort: issue a fresh Cohort ID, set their new department, and archive their old enrollment to history."
                >
                  Re-enroll into Cohort {currentCohort}…
                </button>
              )}
              {viewMember.role !== "admin" && viewMember.status !== "approved" && (
                <div className="flex gap-2 justify-end pt-1">
                  <button
                    onClick={() => { setStatus(viewMember.id, "rejected"); setViewMember(null); }}
                    className="font-mono text-xs uppercase tracking-widest border border-red-500 text-red-400 px-4 py-2 rounded-sm hover:bg-red-500 hover:text-white transition"
                  >
                    Reject
                  </button>
                  <button
                    onClick={() => { setStatus(viewMember.id, "approved"); setViewMember(null); }}
                    className="font-mono text-xs uppercase tracking-widest bg-[#34d399] text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition font-bold"
                  >
                    Accept
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {graceModal && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => !graceBusy && setGraceModal(null)}>
            <div className="w-full max-w-md border border-amber-500/40 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">⏳ Fee grace — {graceModal.name}</h3>
                <button onClick={() => !graceBusy && setGraceModal(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500 leading-relaxed">
                Give this intern extra time to pay. Week&nbsp;2+ submissions unlock until the date &amp; time below (PKT). They&apos;re still counted as unpaid — the fee stays due — and the gate re-locks afterwards unless you confirm the fee by then.
              </p>
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Date</label>
                  <input type="date" className={input + " w-full"} value={graceModal.date} onChange={(e) => setGraceModal((g) => ({ ...g, date: e.target.value }))} />
                </div>
                <div className="w-28">
                  <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Time (PKT)</label>
                  <input type="time" className={input + " w-full"} value={graceModal.time} onChange={(e) => setGraceModal((g) => ({ ...g, time: e.target.value }))} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                {graceModal.current ? (
                  <button onClick={clearGrace} disabled={graceBusy} className="font-mono text-[11px] uppercase tracking-widest border border-blood/50 text-blood px-3 py-2 rounded-sm hover:bg-blood hover:text-ink-950 transition disabled:opacity-50">Clear grace</button>
                ) : <span />}
                <div className="flex items-center gap-2">
                  <button onClick={() => setGraceModal(null)} disabled={graceBusy} className="font-mono text-[11px] uppercase tracking-widest border border-neutral-700 text-neutral-300 px-3 py-2 rounded-sm hover:border-neutral-500 transition disabled:opacity-50">Cancel</button>
                  <button onClick={saveGrace} disabled={graceBusy || !graceModal.date} className="font-mono text-[11px] uppercase tracking-widest bg-amber-400/20 border border-amber-400 text-amber-300 px-4 py-2 rounded-sm hover:bg-amber-400 hover:text-ink-950 transition font-bold disabled:opacity-50">{graceBusy ? "Saving…" : "Save grace"}</button>
                </div>
              </div>
            </div>
          </div>
        )}

        {reenroll && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => { if (!reenroll.busy) setReenroll(null); }}>
            <div className="w-full max-w-md border border-amber-500/40 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h3 className="font-mono text-sm uppercase tracking-widest text-white">Re-enroll into Cohort {currentCohort}</h3>
                <button onClick={() => { if (!reenroll.busy) setReenroll(null); }} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
              </div>
              <p className="font-mono text-[11px] text-neutral-500 leading-relaxed">
                For a returning intern joining a new cohort. They keep their login. A fresh
                <span className="text-neutral-300"> Cohort-{currentCohort}</span> member ID is issued, their department is set below,
                and their current enrollment (old ID + department) is archived to history — so the new cohort starts clean while
                the old record is preserved.
              </p>
              <div className="font-mono text-[11px] text-neutral-400 border border-blood/20 rounded-sm px-3 py-2 space-y-1">
                <div className="flex justify-between gap-3"><span className="text-neutral-500">Intern</span><span className="text-neutral-100 text-right break-all">{reenroll.member.display_name || reenroll.member.full_name || reenroll.member.email}</span></div>
                <div className="flex justify-between gap-3"><span className="text-neutral-500">Current ID</span><span className="text-neutral-100 text-right break-all">{reenroll.member.member_id || "—"}</span></div>
              </div>
              <label className="block space-y-1">
                <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">New department</span>
                <select
                  value={reenroll.domainId}
                  onChange={(e) => setReenroll((r) => r && { ...r, domainId: e.target.value })}
                  className="w-full bg-ink-900 border border-blood/30 rounded-sm px-3 py-2 font-mono text-xs text-neutral-100 focus:border-blood outline-none"
                >
                  <option value="">Select a department…</option>
                  {domains.map((d) => <option key={d.id} value={String(d.id)}>{d.name}</option>)}
                </select>
              </label>
              <div className="flex gap-2 justify-end pt-1">
                <button onClick={() => setReenroll(null)} disabled={reenroll.busy} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-neutral-500 transition disabled:opacity-50">Cancel</button>
                <button
                  onClick={doReenroll}
                  disabled={reenroll.busy || !reenroll.domainId}
                  className="font-mono text-xs uppercase tracking-widest bg-amber-500 text-ink-950 px-4 py-2 rounded-sm hover:opacity-90 transition font-bold disabled:opacity-50"
                >
                  {reenroll.busy ? "Re-enrolling…" : `Re-enroll into Cohort ${currentCohort}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Founder-only: Hall of Fame — the public Best-Intern wall (/hall-of-fame) */}
        {activeTab === "founder" && iAmFounder && (
          <section className="mb-10">
            <h2 className="font-mono text-xl text-white mb-1 flex items-center gap-3 flex-wrap">
              <span>🏆 Hall of Fame <span className="text-neutral-500 text-sm">({hof.length})</span></span>
              <button onClick={loadHof} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-2.5 py-1 rounded-sm hover:border-neon-cyan hover:text-neon-cyan transition">↻ Refresh</button>
              <a href="/hall-of-fame" target="_blank" rel="noopener noreferrer" className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-2.5 py-1 rounded-sm hover:border-blood hover:text-blood transition">↗ View public wall</a>
            </h2>
            <p className="font-mono text-[11px] text-neutral-500 mb-4 leading-relaxed">
              The public Best-Intern wall at <span className="text-neutral-300">/hall-of-fame</span>. Adding an intern snapshots their
              name, photo, LinkedIn and Skill Passport, so the card stays correct after the per-cohort reset and the 75-day data purge.
              Only add interns who agreed to be shown publicly — no email is published.
            </p>

            <div className="border border-blood/20 rounded-sm p-4 space-y-3 bg-ink-900/40 mb-6">
              <p className="font-mono text-[11px] uppercase tracking-widest text-neutral-400">Add a Best Intern</p>
              <div className="grid sm:grid-cols-2 gap-3">
                <select className={input} value={hofForm.uid} onChange={(e) => pickHofIntern(e.target.value)}>
                  <option value="">Choose a Best Intern…</option>
                  {members.filter((m) => m.is_best_intern).map((m) => (
                    <option key={m.id} value={m.id}>
                      {(m.full_name || m.display_name)} · {domains.find((d) => d.id === m.domain_id)?.name || "—"}
                    </option>
                  ))}
                </select>
                <input className={input} placeholder="Display name (shown on the card)" value={hofForm.name} onChange={(e) => setHofForm((f) => ({ ...f, name: e.target.value }))} />
                <input className={input} placeholder="LinkedIn profile URL" value={hofForm.linkedin} onChange={(e) => setHofForm((f) => ({ ...f, linkedin: e.target.value }))} />
                <input className={input} type="number" min="1" placeholder={`Cohort (default ${currentCohort})`} value={hofForm.cohort} onChange={(e) => setHofForm((f) => ({ ...f, cohort: e.target.value }))} />
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                <label className="inline-flex items-center gap-2 cursor-pointer border border-blood/30 panel text-neutral-200 text-xs px-4 py-2 rounded-sm hover:border-blood transition">
                  <input type="file" accept="image/*" className="hidden" onChange={hofUploadPhoto} disabled={hofForm.photoBusy} />
                  📷 {hofForm.photoBusy ? "Uploading…" : hofForm.photoUrl ? "Replace headshot" : "Upload headshot (optional)"}
                </label>
                {hofForm.photoUrl && <img src={hofForm.photoUrl} alt="" className="h-10 w-10 rounded-full object-cover border border-blood/40" />}
                <span className="font-mono text-[10px] text-neutral-600">Falls back to their profile avatar if none.</span>
                <button onClick={inductIntern} disabled={hofBusy || hofForm.photoBusy || !hofForm.uid}
                  className="ml-auto font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm disabled:opacity-50">
                  {hofBusy ? "…" : "Add to wall →"}
                </button>
              </div>
            </div>

            {hof.length === 0 ? (
              <p className="font-mono text-xs text-neutral-600 mb-10">No inductees yet.</p>
            ) : (
              <div className="space-y-2 mb-10">
                {hof.map((h) => (
                  <div key={h.id} className={`flex items-center gap-3 border rounded-sm p-3 ${h.is_visible ? "border-blood/20" : "border-neutral-800 opacity-60"}`}>
                    <img src={h.photo_url || h.avatar_url || "/logo.svg"} alt="" className="h-10 w-10 rounded-full object-cover border border-blood/30 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-mono text-sm text-white truncate">{h.display_name}</div>
                      <div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">
                        {domains.find((d) => d.id === h.domain_id)?.name || h.domain_name || "—"}{h.cohort ? ` · Cohort ${h.cohort}` : ""}{h.passport ? "" : " · no passport"}
                      </div>
                    </div>
                    <div className="ml-auto flex items-center gap-2 flex-wrap justify-end">
                      {h.linkedin_url && <a href={h.linkedin_url} target="_blank" rel="noopener noreferrer" className="font-mono text-[10px] uppercase tracking-widest text-[#38bdf8] hover:underline">LinkedIn ↗</a>}
                      <button onClick={() => refreshHofPassport(h.id)} title="Re-snapshot the passport from current graded work" className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-2 py-1 rounded-sm hover:border-neon-cyan hover:text-neon-cyan transition">↻ Passport</button>
                      <button onClick={() => toggleHofVisible(h.id, !h.is_visible)} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-2 py-1 rounded-sm hover:border-amber-500 hover:text-amber-400 transition">{h.is_visible ? "Hide" : "Show"}</button>
                      <button onClick={() => removeHof(h.id, h.display_name)} className="font-mono text-[10px] uppercase tracking-widest text-neutral-500 hover:text-blood transition">Remove</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Founder-only: consolidated user records (every signup field saved in the DB) */}
        {activeTab === "founder" && iAmFounder && (
          <section>
            <h2 className="font-mono text-xl text-white mb-1 flex items-center gap-3 flex-wrap">
              <span>👑 User Records <span className="text-neutral-500 text-sm">({filteredRecords.length}{filteredRecords.length !== userRecordsInScope.length ? ` / ${userRecordsInScope.length}` : ""})</span></span>
              <button onClick={loadUserRecords} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-2.5 py-1 rounded-sm hover:border-neon-cyan hover:text-neon-cyan transition">↻ Refresh</button>
              <span className="font-mono text-[10px] uppercase tracking-widest text-[#34d399]/80 flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-[#34d399] animate-pulse" />Live</span>
            </h2>
            <p className="font-mono text-[11px] text-neutral-500 mb-4 leading-relaxed">
              Founder-only. Every field saved at signup, loaded through a founder-checked RPC. Passwords are stored
              one-way hashed by Supabase Auth — only whether a hash exists is shown, never the password.
            </p>
            {userRecords.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap mb-4">
                <input className={input + " flex-1 min-w-[180px]"} placeholder="Search name, email, member ID, Discord…" value={urSearch} onChange={(e) => setUrSearch(e.target.value)} />
                <select className={input} value={urStatus} onChange={(e) => setUrStatus(e.target.value)}>
                  <option value="">Any status</option>
                  <option value="approved">Approved</option>
                  <option value="pending">Pending</option>
                  <option value="rejected">Rejected</option>
                </select>
                <select className={input} value={urDept} onChange={(e) => setUrDept(e.target.value)}>
                  <option value="">All departments</option>
                  {domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
                {(urSearch || urStatus || urDept) && (
                  <button onClick={() => { setUrSearch(""); setUrStatus(""); setUrDept(""); }}
                    className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-400 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">Clear</button>
                )}
              </div>
            )}
            {userRecords.length === 0 ? (
              <p className="font-mono text-xs text-neutral-600">No records yet — run migrations 039 and 059 in Supabase, then reload.</p>
            ) : (
              <div className="overflow-x-auto border border-blood/20 rounded-sm max-h-[32rem] overflow-y-auto">
                <table className="w-full text-xs font-mono whitespace-nowrap">
                  <thead className="panel text-neutral-500 uppercase tracking-widest sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2">Member ID</th>
                      <th className="text-left px-3 py-2">Full name</th>
                      <th className="text-left px-3 py-2">Display</th>
                      <th className="text-left px-3 py-2">Email</th>
                      <th className="text-left px-3 py-2">Gender</th>
                      <th className="text-left px-3 py-2">Dept</th>
                      <th className="text-left px-3 py-2">Country</th>
                      <th className="text-left px-3 py-2">Phone</th>
                      <th className="text-left px-3 py-2">RAM</th>
                      <th className="text-left px-3 py-2">Status</th>
                      <th className="text-left px-3 py-2">Discord</th>
                      <th className="text-left px-3 py-2">Password</th>
                      <th className="text-left px-3 py-2">Email&nbsp;✓</th>
                      <th className="text-left px-3 py-2">Last sign-in</th>
                      <th className="text-left px-3 py-2">Joined</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRecords.length === 0 ? (
                      <tr><td colSpan={15} className="px-3 py-6 text-center text-neutral-500 text-xs italic">No records match your filters.</td></tr>
                    ) : filteredRecords.map((r) => (
                      <tr key={r.id} className="border-t border-blood/10 hover:bg-ink-900/40 transition">
                        <td className="px-3 py-2 text-neutral-300">{r.member_id || "—"}</td>
                        <td className="px-3 py-2 text-white">{r.full_name || "—"}</td>
                        <td className="px-3 py-2 text-neutral-300">{r.display_name || "—"}</td>
                        <td className="px-3 py-2 text-neutral-300">{r.email}</td>
                        <td className="px-3 py-2 text-neutral-400 capitalize">{r.gender || "—"}</td>
                        <td className="px-3 py-2 text-neutral-300">{domains.find((d) => d.id === r.domain_id)?.name || "—"}</td>
                        <td className="px-3 py-2 text-neutral-400">{r.country ? `${r.dial_code || ""} ${r.country}`.trim() : "—"}</td>
                        <td className="px-3 py-2 text-neutral-400">{r.phone || "—"}</td>
                        <td className="px-3 py-2 text-neutral-400">{r.ram || "—"}</td>
                        <td className="px-3 py-2">
                          <span className={r.status === "approved" ? "text-[#34d399]" : r.status === "rejected" ? "text-blood" : "text-amber-400"}>{r.status}</span>
                          {r.is_alumni ? <span className="text-[#38bdf8] ml-1" title="Alumni">🎓</span> : null}
                          {r.is_founder ? <span className="text-amber-400 ml-1" title="Founder">👑</span> : null}
                        </td>
                        <td className="px-3 py-2 text-neutral-400">{r.discord_username || "—"}</td>
                        <td className="px-3 py-2">{r.has_password ? <span className="text-[#34d399]" title="Bcrypt hash stored">✓ hashed</span> : <span className="text-blood">✗ none</span>}</td>
                        <td className="px-3 py-2">{r.email_confirmed_at ? <span className="text-[#34d399]">✓</span> : <span className="text-neutral-600">—</span>}</td>
                        <td className="px-3 py-2 text-neutral-500">{r.last_sign_in_at ? new Date(r.last_sign_in_at).toLocaleDateString() : "—"}</td>
                        <td className="px-3 py-2 text-neutral-500">{r.auth_created_at ? new Date(r.auth_created_at).toLocaleDateString() : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Portal issues reported by users */}
        {activeTab === "moderation" && <section>
          <h2 className="font-mono text-xl text-white mb-4">
            Portal Issues {issues.filter((i) => i.status === "open").length > 0 && <span className="text-blood">({issues.filter((i) => i.status === "open").length} open)</span>}
          </h2>
          {issues.length === 0 ? (
            <p className="font-mono text-xs text-neutral-600">No issues reported.</p>
          ) : (
            <div className="space-y-2">
              {issues.map((it) => (
                <div key={it.id} className={`border rounded-sm p-4 ${it.status === "resolved" ? "border-neutral-800 opacity-60" : "border-neon-cyan/30"}`}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="font-mono text-xs text-neutral-500 break-words">
                        <span className="text-neon-cyan uppercase tracking-widest">{ISSUE_LABELS[it.category] || it.category}</span>
                        {" · "}<span className="text-neutral-300">{it.author_name || "Unknown"}</span>
                        {it.author_email ? <span className="text-neutral-500"> · {it.author_email}</span> : null}
                        {" · "}{new Date(it.created_at).toLocaleString()}
                      </div>
                      <p className="text-sm text-neutral-200 mt-1 break-words whitespace-pre-wrap">{it.body}</p>
                    </div>
                    <div className="flex gap-2 shrink-0">
                      {it.status === "open" ? (
                        <button onClick={() => setIssueStatus(it.id, "resolved")} className="font-mono text-[11px] uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1.5 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition">Mark resolved</button>
                      ) : (
                        <button onClick={() => setIssueStatus(it.id, "open")} className="font-mono text-[11px] uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-amber-400 hover:text-amber-400 transition">Reopen</button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>}

        {/* Reported messages */}
        {activeTab === "moderation" && <section>
          <h2 className="font-mono text-xl text-white mb-4">
            Reports {reports.filter((r) => !r.resolved).length > 0 && <span className="text-blood">({reports.filter((r) => !r.resolved).length} open)</span>}
          </h2>
          {reports.length === 0 ? (
            <p className="font-mono text-xs text-neutral-600">No reports.</p>
          ) : (
            <div className="space-y-2">
              {reports.map((r) => (
                <div key={r.id} className={`border rounded-sm p-4 ${r.resolved ? "border-neutral-800 opacity-60" : "border-blood/30"}`}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="font-mono text-xs text-neutral-500">
                        {r.reason ? `Reason: ${r.reason}` : "No reason given"} · {new Date(r.created_at).toLocaleString()}
                      </div>
                      <p className="text-sm text-neutral-200 mt-1 break-words">
                        {r.messages?.deleted ? <span className="italic text-neutral-600">message removed</span> : (r.messages?.content || "—")}
                      </p>
                    </div>
                    {!r.resolved && (
                      <div className="flex gap-2 shrink-0">
                        {!r.messages?.deleted && (
                          <button onClick={() => deleteReportedMessage(r.message_id, r.id)} className="font-mono text-[11px] uppercase tracking-widest border border-blood text-blood px-3 py-1.5 rounded-sm hover:bg-blood hover:text-ink-950 transition">Delete msg</button>
                        )}
                        <button onClick={() => resolveReport(r.id)} className="font-mono text-[11px] uppercase tracking-widest border border-neutral-600 text-neutral-300 px-3 py-1.5 rounded-sm hover:border-[#34d399] hover:text-[#34d399] transition">Dismiss</button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>}

        {/* Audit log */}
        {activeTab === "moderation" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Audit Log</h2>
          {audit.length === 0 ? (
            <p className="font-mono text-xs text-neutral-600">No admin actions logged yet.</p>
          ) : (
            <div className="overflow-x-auto border border-blood/20 rounded-sm max-h-80 overflow-y-auto">
              <table className="w-full text-sm font-mono">
                <thead className="panel text-neutral-500 uppercase text-xs tracking-widest sticky top-0">
                  <tr>
                    <th className="text-left px-4 py-2">When</th>
                    <th className="text-left px-4 py-2">Admin</th>
                    <th className="text-left px-4 py-2">Action</th>
                    <th className="text-left px-4 py-2">Target</th>
                    <th className="text-left px-4 py-2">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((a) => (
                    <tr key={a.id} className="border-t border-blood/10">
                      <td className="px-4 py-2 text-neutral-500 whitespace-nowrap">{new Date(a.created_at).toLocaleString()}</td>
                      <td className="px-4 py-2 text-neutral-300">{a.actor_name || "—"}</td>
                      <td className="px-4 py-2 text-blood">{a.action}</td>
                      <td className="px-4 py-2 text-neutral-300">{a.target_name || "—"}</td>
                      <td className="px-4 py-2 text-neutral-500">{a.detail || ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>}

        {/* Announcements */}
        {activeTab === "comms" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Announcements</h2>
          <form onSubmit={postAnn} className="space-y-3 max-w-xl mb-6">
            <input className={`${input} w-full`} placeholder="Title" value={ann.title} onChange={(e) => setAnn((a) => ({ ...a, title: e.target.value }))} />
            <textarea className={`${input} w-full`} rows={3} placeholder="Body" value={ann.body} onChange={(e) => setAnn((a) => ({ ...a, body: e.target.value }))} />
            <input className={`${input} w-full`} placeholder="Link (optional) — https://…" value={ann.link} onChange={(e) => setAnn((a) => ({ ...a, link: e.target.value }))} />
            <div className="flex items-center gap-3 flex-wrap">
              <label className="cursor-pointer font-mono text-[11px] uppercase tracking-widest border border-blood/40 text-neutral-300 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">
                <input type="file" className="hidden" onChange={(e) => setAnnFile(e.target.files?.[0] || null)} />
                📎 {annFile ? "Change file" : "Attach file"}
              </label>
              {annFile && (
                <span className="font-mono text-[11px] text-neutral-400 truncate max-w-[220px]">
                  {annFile.name}
                  <button type="button" onClick={() => setAnnFile(null)} className="text-blood ml-1.5" title="Remove attachment">✕</button>
                </span>
              )}
            </div>
            <label className="flex items-center gap-2 font-mono text-xs text-neutral-400 cursor-pointer select-none">
              <input type="checkbox" checked={annEmail} onChange={(e) => setAnnEmail(e.target.checked)} className="accent-blood" />
              Email all students about this announcement
            </label>
            <button disabled={annBusy} className="btn-neon font-mono text-xs uppercase tracking-widest px-5 py-2.5 rounded-sm hover:bg-blood-glow transition disabled:opacity-50">
              {annBusy ? "Posting…" : "Post announcement"}
            </button>
          </form>
          <div className="space-y-3">
            {announcements.map((a) => (
              <div key={a.id} className="flex items-start justify-between gap-4 border border-blood/20 rounded-sm p-4">
                <div className="min-w-0">
                  <div className="font-mono text-white">{a.title}</div>
                  <div className="text-sm text-neutral-400">{a.body}</div>
                  {(a.link_url || a.attachment_key) && (
                    <div className="flex items-center gap-3 mt-1.5 flex-wrap">
                      {a.link_url && <a href={a.link_url} target="_blank" rel="noopener noreferrer" className="text-[11px] text-[#38bdf8] hover:underline truncate max-w-[220px]">🔗 {a.link_url}</a>}
                      {a.attachment_key && <button onClick={() => downloadSub(a.attachment_key)} className="text-[11px] text-neutral-400 hover:text-blood">📎 {a.attachment_name || "attachment"}</button>}
                    </div>
                  )}
                </div>
                <button onClick={() => delAnn(a.id)} className="font-mono text-xs text-neutral-500 hover:text-blood shrink-0">delete</button>
              </div>
            ))}
          </div>
        </section>}

        {/* Live Sessions */}
        {activeTab === "comms" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Live Sessions</h2>
          <form onSubmit={createSession} className="space-y-3 max-w-xl mb-6">
            <input className={`${input} w-full`} placeholder="Session title" value={sessionForm.title} onChange={(e) => setSessionForm((s) => ({ ...s, title: e.target.value }))} />
            <textarea className={`${input} w-full`} rows={2} placeholder="Description (optional)" value={sessionForm.description} onChange={(e) => setSessionForm((s) => ({ ...s, description: e.target.value }))} />
            <div className="flex flex-col sm:flex-row gap-3">
              <label className="font-mono text-xs text-neutral-500 flex flex-col gap-1 flex-1">
                Starts — PKT
                <input type="datetime-local" className={input} value={sessionForm.starts_at} onChange={(e) => setSessionForm((s) => ({ ...s, starts_at: e.target.value }))} />
              </label>
              <select className={`${input} flex-1`} value={sessionForm.domain_id} onChange={(e) => setSessionForm((s) => ({ ...s, domain_id: e.target.value }))}>
                <option value="">All departments</option>
                {domains.filter((d) => !["lobby", "alumni"].includes(d.key)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            <input className={`${input} w-full`} placeholder="Join URL (Zoom / Meet / Discord — optional)" value={sessionForm.join_url} onChange={(e) => setSessionForm((s) => ({ ...s, join_url: e.target.value }))} />
            <button className="btn-neon font-mono text-xs uppercase tracking-widest px-5 py-2.5 rounded-sm hover:bg-blood-glow transition">
              Schedule session
            </button>
          </form>
          <div className="space-y-3">
            {sessions.length === 0 && <p className="font-mono text-xs text-neutral-500">No sessions scheduled.</p>}
            {sessions.map((s) => (
              <div key={s.id} className="flex items-start justify-between gap-4 border border-blood/20 rounded-sm p-4">
                <div className="min-w-0">
                  <div className="font-mono text-white">{s.title}</div>
                  <div className="text-xs text-neutral-500">{fmtLocalAndPKT(s.starts_at)} · {s.domain_id ? (domains.find((d) => d.id === s.domain_id)?.name || "Dept") : "All departments"}</div>
                  <div className="text-[11px] text-neutral-500 mt-1">
                    RSVP {sessionAttendance.filter((a) => a.session_id === s.id && a.status === "going").length} - Attended {sessionAttendance.filter((a) => a.session_id === s.id && a.status === "attended").length}
                  </div>
                  {s.description && <div className="text-sm text-neutral-400 mt-1">{s.description}</div>}
                  {s.join_url && <a href={s.join_url} target="_blank" rel="noopener noreferrer" className="text-xs text-[#38bdf8] hover:underline break-all">{s.join_url}</a>}
                </div>
                <button onClick={() => deleteSession(s.id)} className="font-mono text-xs text-neutral-500 hover:text-blood shrink-0">delete</button>
              </div>
            ))}
          </div>
        </section>}

        {/* Testimonials / Feedback */}
        {activeTab === "comms" && <section>
          <h2 className="font-mono text-xl text-white mb-4">Testimonials &amp; Feedback</h2>
          <div className="space-y-3">
            {feedbacks.length === 0 && <p className="font-mono text-xs text-neutral-500">No feedback submitted yet.</p>}
            {feedbacks.map((f) => (
              <div key={f.id} className="border border-blood/20 rounded-sm p-4 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="font-mono text-sm text-white">{f.profiles?.display_name || "Intern"}</div>
                  <span className={`font-mono text-[11px] uppercase tracking-widest ${f.status === "approved" ? "text-[#34d399]" : f.status === "rejected" ? "text-blood" : "text-amber-400"}`}>{f.status}</span>
                </div>
                <div className="text-xs text-neutral-500">Program: <span className="text-amber-400">{"★".repeat(f.rating_program)}</span> · Portal: <span className="text-amber-400">{"★".repeat(f.rating_portal)}</span></div>
                <p className="text-sm text-neutral-300">“{f.body}”</p>
                <div className="flex gap-2 pt-1">
                  {f.status !== "approved" && <button onClick={() => setFeedbackStatus(f.id, "approved")} className="font-mono text-[11px] uppercase tracking-widest border border-[#34d399] text-[#34d399] px-3 py-1.5 rounded-sm hover:bg-[#34d399] hover:text-ink-950 transition">Approve</button>}
                  {f.status !== "rejected" && <button onClick={() => setFeedbackStatus(f.id, "rejected")} className="font-mono text-[11px] uppercase tracking-widest border border-blood text-blood px-3 py-1.5 rounded-sm hover:bg-blood hover:text-ink-950 transition">Reject</button>}
                </div>
              </div>
            ))}
          </div>
        </section>}
        </main>
      </div>
    </div>
  );
}
