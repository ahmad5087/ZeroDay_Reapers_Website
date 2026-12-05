"use client";

import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { uploadToR2, downloadFromR2 } from "@/lib/r2client";
import { emailSelf } from "@/lib/notify";
import { fmtLocalAndPKT, submissionFilename, rubricForWeek, weekNeedsVideo } from "../_lib";
import { getTrack } from "./roadmaps";
import { SubmissionFeedbackCard } from "./SubmissionFeedback";
import { cohortOf, cohortStartMs } from "@/lib/cohort";

const STATUS_STYLE = {
  submitted: "border-amber-500/50 text-amber-400",
  approved: "border-[#34d399]/50 text-[#34d399]",
  rejected: "border-blood/50 text-blood",
};

// Marks are numeric (allow 9.5); render without trailing zeros ("9.50" -> "9.5", "—" when unset).
const fmtMark = (v) => (v == null ? "—" : String(Number(v)));

// Cohort-relative schedule. Tasks are shared across cohorts and their stored due_at is the FIRST cohort's
// date, so for any later cohort we derive the timeline from that cohort's start date instead: Week 1 opens
// at the start date, each week is a 7-day window, and a week's task only appears once the previous week has
// ended. Used only when the reader's cohort has a start date set (app_settings.cohort_starts, migration 115);
// otherwise the stored due_at and the old prerequisite gating are kept.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const weekOpensAt = (start, week) => new Date(cohortStartMs(start) + (Number(week) - 1) * WEEK_MS);
const weekDueAt = (start, week) => new Date(cohortStartMs(start) + Number(week) * WEEK_MS);

function fileExt(name = "") {
  return (name.split(".").pop() || "").toLowerCase();
}

// PDF only. Filename convention is no longer the intern's concern — the file is auto-named from their
// identity + week on upload (see submissionFilename), so there are no naming warnings here.
function analyzeSubmissionFile(file) {
  const blockers = [];
  const warnings = [];
  const ext = fileExt(file?.name);
  const max = 25 * 1024 * 1024;

  if (!file) blockers.push("Choose a PDF file first.");
  if (file && ext !== "pdf") blockers.push("Only PDF submissions are accepted.");
  if (file?.size === 0) blockers.push("The selected file is empty.");
  if (file?.size > max) blockers.push("Submission is larger than 25MB. Compress it before uploading.");
  if (file && file.size < 20 * 1024) warnings.push("The file is very small. Make sure it includes evidence, screenshots, and explanation.");

  return { blockers, warnings };
}

function Roadmap({ steps, trackName, tasks, subs, exts, cohortStart }) {
  const now = Date.now();
  const scheduled = !!cohortStart;
  const byWeek = new Map();
  tasks.forEach((t) => {
    const week = Number(t.week);
    if (!byWeek.has(week)) byWeek.set(week, []);
    byWeek.get(week).push(t);
  });
  return (
    <section className="mb-6 border border-blood/20 rounded-sm bg-ink-900/35 p-4">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
        <div>
          <h2 className="font-mono text-sm uppercase tracking-widest text-white">Learning path</h2>
          <p className="font-mono text-[11px] text-neutral-500 mt-1">Your weekly mission track, tied to your published tasks and submissions.</p>
        </div>
        <span className="font-mono text-[10px] uppercase tracking-widest border border-blood/40 text-blood rounded-sm px-2 py-1">{trackName}</span>
      </div>
      <div className="grid md:grid-cols-3 xl:grid-cols-6 gap-2">
        {steps.map((step) => {
          const weekTasks = byWeek.get(step.week) || [];
          const opened = !scheduled || now >= weekOpensAt(cohortStart, step.week).getTime();
          const approved = weekTasks.some((t) => subs[t.id]?.status === "approved");
          const submitted = weekTasks.some((t) => subs[t.id]?.status === "submitted");
          const rejected = weekTasks.some((t) => subs[t.id]?.status === "rejected");
          const nextDue = scheduled
            ? weekDueAt(cohortStart, step.week)
            : weekTasks
                .map((t) => exts[t.id]?.status === "approved" && exts[t.id]?.extended_until ? exts[t.id].extended_until : t.due_at)
                .filter(Boolean)
                .sort((a, b) => new Date(a) - new Date(b))[0];
          const overdue = opened && nextDue && new Date(nextDue).getTime() < now && !approved;
          const tone = !opened ? "border-neutral-800 text-neutral-600"
            : approved ? "border-[#34d399]/50 text-[#34d399]"
            : rejected || overdue ? "border-blood/50 text-blood"
            : submitted ? "border-amber-500/50 text-amber-400"
            : weekTasks.length ? "border-[#38bdf8]/50 text-[#38bdf8]"
            : "border-neutral-800 text-neutral-500";
          const status = !opened ? "upcoming"
            : approved ? "approved"
            : rejected ? "needs changes"
            : overdue ? "overdue"
            : submitted ? "in review"
            : weekTasks.length ? "open" : "locked";
          return (
            <div key={step.week} className={`border rounded-sm p-3 bg-black/20 ${tone}`}>
              <div className="font-mono text-[10px] uppercase tracking-widest">Week {step.week}</div>
              <div className="font-mono text-sm text-white mt-1">{step.label}</div>
              <p className="text-[11px] text-neutral-500 leading-relaxed mt-1">{step.focus}</p>
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="font-mono text-[10px] uppercase tracking-widest">{status}</span>
                <span className="font-mono text-[10px] text-neutral-600">
                  {!opened && scheduled ? `opens ${weekOpensAt(cohortStart, step.week).toLocaleDateString()}` : `${weekTasks.length} task${weekTasks.length === 1 ? "" : "s"}`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PreflightChecklist() {
  return (
    <div className="mt-3 grid sm:grid-cols-3 gap-2 font-mono text-[10px] uppercase tracking-widest">
      <span className="border border-neutral-800 rounded-sm px-2.5 py-1.5 text-neutral-400">PDF only</span>
      <span className="border border-neutral-800 rounded-sm px-2.5 py-1.5 text-neutral-400">Max 25MB</span>
      <span className="border border-neutral-800 rounded-sm px-2.5 py-1.5 text-neutral-400">Auto-named on upload</span>
    </div>
  );
}

export default function TasksScreen({ me, onBack }) {
  const isAdmin = me?.role === "admin";
  const [tasks, setTasks] = useState([]);
  const [subs, setSubs] = useState({}); // task_id -> submission
  const [busy, setBusy] = useState(null); // task_id being uploaded
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [loading, setLoading] = useState(true);
  const [versions, setVersions] = useState(null); // { taskId, files } — version-history modal
  const [feedbackView, setFeedbackView] = useState(null); // { task, attempt } — in-portal viewer
  const [exts, setExts] = useState({}); // task_id -> latest extension request
  const [extModal, setExtModal] = useState(null); // { taskId } — extra-time request modal (no browser popup)
  const [extReason, setExtReason] = useState("");
  const [videoDrafts, setVideoDrafts] = useState({}); // task_id -> in-progress video link text (final task)
  const [videoBusy, setVideoBusy] = useState(null); // task_id whose video link is being saved
  const [cohortStart, setCohortStart] = useState(null); // my cohort's start date (ISO string) or null

  async function load() {
    const { data: t } = await supabase.from("tasks").select("*").order("week", { ascending: true });
    const { data: s } = await supabase.from("submissions").select("*").eq("user_id", me.id);
    // My cohort's start date drives the task timeline (migration 115). app_settings is readable by any
    // authenticated user; cohort_starts is a { "<cohort>": "YYYY-MM-DD" } map. null → keep stored due_at.
    const { data: settings } = await supabase.from("app_settings").select("cohort_starts").eq("id", true).maybeSingle();
    const starts = settings?.cohort_starts || {};
    const myC = cohortOf(me);
    setCohortStart(myC && starts[myC] ? starts[myC] : null);
    const map = {};
    const vmap = {};
    (s || []).forEach((row) => { map[row.task_id] = row; if (row.video_url) vmap[row.task_id] = row.video_url; });
    setVideoDrafts((prev) => ({ ...vmap, ...prev }));
    // Latest extension request per task (newest first → first seen wins).
    const { data: ext } = await supabase.from("task_extension_requests")
      .select("*").eq("user_id", me.id).order("created_at", { ascending: false });
    const emap = {};
    (ext || []).forEach((r) => { if (!(r.task_id in emap)) emap[r.task_id] = r; });
    setTasks(t || []);
    setSubs(map);
    setExts(emap);
    setLoading(false);
  }
  useEffect(() => { if (!isAdmin) load(); }, []);

  // Admins don't submit tasks — they manage them in the Admin Panel.
  if (isAdmin) {
    return (
      <div className="min-h-screen flex flex-col bg-black text-white p-6 items-center justify-center font-mono">
        <div className="max-w-md text-center p-6 border border-blood/30 bg-ink-950/80 rounded-sm space-y-4">
          <h2 className="text-base font-bold tracking-widest text-white">ADMIN TASK MANAGEMENT</h2>
          <p className="text-xs text-neutral-400 leading-relaxed">
            As an Admin, you do not submit tasks. Task creation and review of all student uploads are handled directly inside your <span className="text-blood font-bold">Admin Panel</span> under the <span className="text-white font-bold">TASKS</span> and <span className="text-white font-bold">SUBMISSIONS</span> tabs.
          </p>
          <button onClick={onBack} className="w-full btn-neon font-bold px-4 py-2.5 text-xs uppercase tracking-widest rounded-sm hover:bg-blood-glow transition shadow-md">
            ← Return to Portal / Admin Panel
          </button>
        </div>
      </div>
    );
  }

  async function upload(taskId, file) {
    if (!file) return;
    const task = tasks.find((t) => t.id === taskId);
    const preflight = analyzeSubmissionFile(file);
    if (preflight.blockers.length) {
      setOk("");
      setErr(`Preflight failed: ${preflight.blockers.join(" ")}`);
      return;
    }
    setErr("");
    const warnNote = preflight.warnings.length ? ` Note: ${preflight.warnings.join(" ")}` : "";
    setOk(preflight.warnings.length ? `Preflight warning:${warnNote}` : "Preflight passed. Uploading...");
    setBusy(taskId);
    try {
      const { key } = await uploadToR2(file, { kind: "task", taskId });
      // Auto-name from the intern's identity + week (the uploaded filename is ignored), so admins/founders
      // always download a consistent "<Name> <MemberID> Week N.pdf".
      const savedName = submissionFilename({ name: me.display_name || me.full_name, memberId: me.member_id, week: task?.week });
      const { data: subRow, error } = await supabase.from("submissions").upsert(
        { task_id: taskId, user_id: me.id, file_path: key, file_name: savedName, submitted_at: new Date().toISOString() },
        { onConflict: "task_id,user_id" }
      ).select("id").single();
      if (error) throw new Error(error.message);
      // Record this attempt in the version history (no-op until 018 migration is applied).
      await supabase.from("submission_files").insert({
        submission_id: subRow?.id, task_id: taskId, user_id: me.id, file_path: key, file_name: savedName,
      });
      load();
      // Keep any preflight warnings on the success line instead of letting them flash past; only
      // auto-dismiss the clean success message.
      setOk(`Submission uploaded successfully ✓${warnNote}`);
      if (!warnNote) setTimeout(() => setOk(""), 4000);
      emailSelf("Submission received — ZeroDay Reapers", "<p>We received your submission — it's now pending mentor review. — ZeroDay Reapers</p>");
      supabase.rpc("log_my_activity", { p_type: "submission_created", p_meta: { task_id: taskId, week: tasks.find((t) => t.id === taskId)?.week } });
    } catch (e) {
      // Server-side gates: protect_submission (067) locks an approved submission; enforce_fee_before_week2
      // (132) blocks Week 2+ until the internship fee is admin-confirmed.
      setErr(/SUBMISSION_APPROVED_LOCKED/.test(e.message)
        ? "This week's submission has been approved — it's locked and can no longer be changed."
        : /FEE_REQUIRED/.test(e.message)
        ? "Your internship fee must be confirmed by an admin before Week 2 unlocks. If you've already uploaded your proof, it's awaiting review."
        : e.message);
    } finally {
      setBusy(null);
    }
  }

  // Final task (Week 6) takes a video demonstration link alongside the PDF report. Saved onto the same
  // submission row, so uploading the PDF and saving the link are independent and order-free; either one
  // re-queues the submission for review (protect_submission), and an approved submission stays locked.
  async function saveVideoLink(taskId) {
    const url = (videoDrafts[taskId] || "").trim();
    if (!/^https?:\/\/\S+/i.test(url)) {
      setOk("");
      setErr("Enter a valid video link starting with http:// or https:// (e.g. your YouTube or Drive URL).");
      return;
    }
    setErr("");
    setVideoBusy(taskId);
    try {
      const { error } = await supabase.from("submissions").upsert(
        { task_id: taskId, user_id: me.id, video_url: url, submitted_at: new Date().toISOString() },
        { onConflict: "task_id,user_id" }
      );
      if (error) throw new Error(error.message);
      await load();
      setOk("Video link saved ✓");
      setTimeout(() => setOk(""), 4000);
      supabase.rpc("log_my_activity", { p_type: "submission_created", p_meta: { task_id: taskId, week: tasks.find((t) => t.id === taskId)?.week, video: true } });
    } catch (e) {
      setErr(/SUBMISSION_APPROVED_LOCKED/.test(e.message)
        ? "This week's submission has been approved — it's locked and can no longer be changed."
        : /FEE_REQUIRED/.test(e.message)
        ? "Your internship fee must be confirmed by an admin before Week 2 unlocks. If you've already uploaded your proof, it's awaiting review."
        : e.message);
    } finally {
      setVideoBusy(null);
    }
  }

  async function download(key, name, opts) {
    try { await downloadFromR2(key, name, opts); } catch (e) { setErr(e.message); }
  }
  // Canonical download name for one of MY submissions (dupIndex disambiguates version-history attempts).
  function myFileName(week, dupIndex) {
    return submissionFilename({ name: me.display_name || me.full_name, memberId: me.member_id, week, dupIndex });
  }

  async function openVersions(taskId) {
    const { data } = await supabase.from("submission_files")
      .select("*").eq("task_id", taskId).eq("user_id", me.id)
      .order("uploaded_at", { ascending: false });
    setVersions({ taskId, files: data || [] });
  }

  function requestExtension(taskId) {
    setErr("");
    setExtReason("");
    setExtModal({ taskId });
  }
  async function submitExtension() {
    if (!extModal) return;
    setErr("");
    const { error } = await supabase.from("task_extension_requests")
      .insert({ task_id: extModal.taskId, user_id: me.id, reason: extReason.trim() || null });
    setExtModal(null);
    if (error) return setErr(
      /SUBMISSION_APPROVED_LOCKED/.test(error.message)
        ? "This week's submission has been approved — it's locked, so extra-time requests are closed."
        : error.message
    );
    load();
  }

  // Program progress: 6 approved submissions completes the internship (→ Alumni).
  const GOAL = 6;
  const track = getTrack(me);
  // Count only THIS cohort's approved work. `tasks` is RLS-scoped to the intern's current cohort
  // (migration 120 tasks_read / my_cohort()), so after a re-enroll their previous-cohort submissions —
  // still present in `subs`, keyed by task_ids that aren't in the current roadmap — don't inflate the
  // new cohort's progress. A brand-new cohort therefore starts at 0/6.
  const currentTaskIds = new Set(tasks.map((t) => t.id));
  const approvedCount = Object.values(subs).filter((s) => s?.status === "approved" && currentTaskIds.has(s.task_id)).length;
  const pct = Math.min(100, Math.round((approvedCount / GOAL) * 100));
  const remaining = Math.max(0, GOAL - approvedCount);

  // Cohort-relative release: when my cohort has a start date, a week's task is only shown once that week
  // has opened (start + (week-1)*7d). Future weeks are hidden until they open. With no start date set we
  // fall back to showing everything (the pre-115 behaviour).
  const scheduled = !!cohortStart;
  const nowMs = Date.now();
  const openedTasks = scheduled
    ? tasks.filter((t) => nowMs >= weekOpensAt(cohortStart, t.week).getTime())
    : tasks;
  const nextUnlockWeek = scheduled
    ? [...new Set(tasks.filter((t) => nowMs < weekOpensAt(cohortStart, t.week).getTime()).map((t) => Number(t.week)))].sort((a, b) => a - b)[0] ?? null
    : null;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 bg-black/60 backdrop-blur-xl border-b border-blood/25">
        <div className="w-full flex items-center justify-between px-4 sm:px-6 py-3">
          <span className="font-mono text-sm tracking-widest text-white text-glow">MY TASKS</span>
          <button onClick={onBack} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-3 py-2 rounded-sm hover:border-blood hover:text-blood transition">
            ← Back to chat
          </button>
        </div>
      </header>

      <div className="w-full px-4 sm:px-6 lg:px-8 py-8">
        {err && <p className="font-mono text-sm text-blood mb-4">{err}</p>}
        {ok && <p className="font-mono text-sm text-[#34d399] mb-4">{ok}</p>}
        {loading ? (
          <p className="font-mono text-xs text-neutral-500 animate-pulse">Loading tasks…</p>
        ) : tasks.length === 0 ? (
          <p className="font-mono text-sm text-neutral-500">No tasks published yet — the Reapers are sharpening the blades. Check back soon.</p>
        ) : (
          <>
            <div className="mb-6 border border-blood/20 rounded-sm p-4 bg-ink-900/40">
              <div className="flex items-center justify-between font-mono text-xs uppercase tracking-widest mb-2">
                <span className="text-neutral-400">Internship progress</span>
                <span className="text-blood">{approvedCount}/{GOAL} approved</span>
              </div>
              <div className="h-2 w-full bg-ink-800 rounded-sm overflow-hidden border border-blood/20">
                <div className="h-full bg-blood transition-all duration-500" style={{ width: `${pct}%` }} />
              </div>
              {approvedCount >= GOAL ? (
                <p className="mt-2 font-mono text-[11px] text-[#34d399]">All {GOAL} tasks approved — you're eligible to graduate to Alumni. 🎓</p>
              ) : (
                <p className="mt-2 font-mono text-[11px] text-neutral-500">{remaining} more approved {remaining === 1 ? "task" : "tasks"} to complete the program.</p>
              )}
            </div>
            <Roadmap steps={track.steps} trackName={track.name} tasks={tasks} subs={subs} exts={exts} cohortStart={cohortStart} />
            {scheduled && openedTasks.length === 0 && (
              <p className="font-mono text-sm text-neutral-400 border border-blood/20 rounded-sm p-4 bg-ink-900/40">
                Your cohort starts {fmtLocalAndPKT(weekOpensAt(cohortStart, 1).toISOString())}. Week 1 unlocks then — nothing is due yet. 🗡️
              </p>
            )}
            <div className="space-y-4">
            {openedTasks.map((t) => {
              const sub = subs[t.id];
              const ext = exts[t.id];
              const grantedUntil = ext?.status === "approved" && ext.extended_until ? ext.extended_until : null;
              // For a scheduled cohort the deadline is derived from the cohort start, not the shared stored
              // due_at; an approved extension (extended_until) still wins when it is later.
              const scheduledDue = scheduled ? weekDueAt(cohortStart, t.week).toISOString() : t.due_at;
              const effectiveDue = grantedUntil || scheduledDue;
              const overdue = effectiveDue && new Date(effectiveDue) < new Date() && (!sub || sub.status !== "approved");
              const earlierTasks = tasks.filter((prev) => Number(prev.week) < Number(t.week));
              // Gate later weeks only when an earlier week is untouched or was rejected. A week that's
              // already submitted (awaiting review) or approved unlocks the next one, so students can keep
              // working while a mentor reviews rather than stalling on review turnaround / deadline windows.
              const prereqLocked = earlierTasks.some((prev) => {
                const st = subs[prev.id]?.status;
                return st !== "approved" && st !== "submitted";
              });
              // Approved is final: once a mentor approves the week, it's locked for the intern — no new
              // version and no extra-time request (server-enforced in protect_submission, 067). A pending
              // or rejected ("needs changes") submission stays freely re-uploadable.
              const approvedLocked = sub?.status === "approved";
              // Once the deadline passes, uploads lock. A pending extension request is NOT enough — a
              // founder must APPROVE it, which pushes effectiveDue out via extended_until and re-opens
              // uploads until that granted window also lapses.
              const deadlinePassed = effectiveDue && new Date(effectiveDue) < new Date();
              const submitLocked = deadlinePassed;
              // Prereqs only gate STARTING a new week; a week you've already submitted stays editable.
              // When the cohort runs on a time-based release, weeks drip in one at a time, so that ordering
              // already replaces the prereq gate — don't double-lock an opened week behind earlier ones.
              const prereqBlocked = !scheduled && prereqLocked && !sub;
              // Internship-fee hard gate: Week 1 is free, but from Week 2 onward an intern's fee must be
              // ADMIN-CONFIRMED before they can upload (also enforced server-side, migration 132).
              // An admin-granted grace window (migration 133) unlocks Week 2+ until fee_grace_until even
              // though the fee isn't confirmed — the intern simply has extra time to pay.
              const feeGraceActive = !!me?.fee_grace_until && nowMs < new Date(me.fee_grace_until).getTime();
              const feeRequired = Number(t.week) >= 2 && !me?.payment_confirmed && !feeGraceActive;
              // Proof uploaded but not yet confirmed — show a "waiting for review" state, not "pay now".
              const feeAwaitingConfirm = feeRequired && !!me?.payment_proof_url;
              const canUpload = !approvedLocked && !submitLocked && !prereqBlocked && !feeRequired;
              // Final task (Week 6) takes TWO deliverables — the PDF report and a video demo link — and
              // both are required before it counts as submitted. The rubric (axes + total) also differs.
              const needsVideo = weekNeedsVideo(t.week);
              const hasPdf = !!sub?.file_path;
              const hasVideo = !!(sub?.video_url && String(sub.video_url).trim());
              const finalIncomplete = needsVideo && sub && !(hasPdf && hasVideo);
              const rubric = rubricForWeek(t.week);
              return (
                <article key={t.id} className="border border-blood/20 rounded-sm p-5 bg-ink-900/40">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <div className="font-mono text-xs uppercase tracking-widest text-blood mb-1">Week {t.week}</div>
                      <h3 className="font-mono text-lg text-white">{t.title}</h3>
                    </div>
                    <div className="flex items-center gap-2">
                      {t.ram && (
                        <span className="font-mono text-[10px] uppercase tracking-widest px-2 py-1 rounded-sm border border-cyan-500/40 text-cyan-300" title="Recommended system RAM for this task">
                          {t.ram}
                        </span>
                      )}
                      {sub && (
                        <span className={`font-mono text-[10px] uppercase tracking-widest px-2 py-1 rounded-sm border ${STATUS_STYLE[sub.status] || ""}`}>
                          {sub.status}
                        </span>
                      )}
                      {finalIncomplete && sub.status !== "approved" && (
                        <span className="font-mono text-[10px] uppercase tracking-widest px-2 py-1 rounded-sm border border-amber-500/50 text-amber-400" title="The final task needs both the PDF report and the video link.">
                          incomplete
                        </span>
                      )}
                    </div>
                  </div>

                  {t.file_path && (
                    <div className="mt-3">
                      <button
                        type="button"
                        onClick={() => downloadFromR2(t.file_path)}
                        className="inline-flex items-center gap-2 font-mono text-xs uppercase tracking-widest panel border border-blood/40 text-blood px-3.5 py-2 rounded-sm hover:border-blood hover:bg-ink-800 transition shadow-sm"
                      >
                        <span>📄</span>
                        <span>Download Task PDF ({t.file_name || "Instructions"})</span>
                      </button>
                    </div>
                  )}

                  {t.description && <p className="mt-3 text-sm text-neutral-400 whitespace-pre-wrap leading-relaxed">{t.description}</p>}
                  <PreflightChecklist />

                  {scheduled ? (
                    <p className="mt-2 font-mono text-xs text-neutral-500">Opened {fmtLocalAndPKT(weekOpensAt(cohortStart, t.week).toISOString())}</p>
                  ) : t.created_at && (
                    <p className="mt-2 font-mono text-xs text-neutral-500">Posted {fmtLocalAndPKT(t.created_at)}</p>
                  )}
                  {effectiveDue && (
                    <p className={`mt-1 font-mono text-xs ${overdue ? "text-blood" : "text-neutral-500"}`}>
                      Due {fmtLocalAndPKT(effectiveDue)}
                      {grantedUntil ? " (extended)" : ""}{overdue ? " · overdue" : ""}
                    </p>
                  )}
                  {ext && (
                    <p className="mt-1 font-mono text-xs">
                      {ext.status === "pending" && <span className="text-amber-400">⏳ Extra time requested — pending review</span>}
                      {ext.status === "approved" && <span className="text-[#34d399]">✓ Extension granted{ext.extended_until ? ` until ${fmtLocalAndPKT(ext.extended_until)}` : ""}</span>}
                      {ext.status === "rejected" && <span className="text-blood">✗ Extra-time request declined</span>}
                    </p>
                  )}

                  {sub?.feedback && (
                    <div className="mt-3 border-l-2 border-blood/40 pl-3">
                      <div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Mentor feedback</div>
                      <p className="text-sm text-neutral-300">{sub.feedback}</p>
                    </div>
                  )}

                  {sub && sub.score_overall != null && (
                    <div className="mt-3 border border-blood/20 rounded-sm p-3 bg-ink-900/40">
                      <div className="flex items-center justify-between mb-2">
                        <span className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Marks</span>
                        <span className="font-mono text-sm font-bold text-white">
                          {fmtMark(sub.score_overall)}<span className="text-neutral-600"> / {rubric.total}</span>
                          <span className="text-[#34d399] ml-2">{Math.round((Number(sub.score_overall) / rubric.total) * 100)}%</span>
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs text-neutral-400">
                        {rubric.axes.map((a) => (
                          <span key={a.key} className="flex justify-between gap-2"><span>{a.label}</span><span className="text-neutral-200">{fmtMark(sub[a.key])}/{a.max}</span></span>
                        ))}
                      </div>
                    </div>
                  )}

                  {sub?.graded_at && (
                    <button onClick={() => setFeedbackView({ task: t, attempt: sub })} className="mt-3 font-mono text-xs uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-3 py-2 rounded-sm hover:border-[#38bdf8] hover:text-white transition">
                      View feedback &amp; marks
                    </button>
                  )}

                  {needsVideo && (
                    <div className="mt-4 border border-blood/20 rounded-sm p-3 bg-ink-900/40 space-y-3">
                      <div className="font-mono text-[10px] uppercase tracking-widest text-neutral-500">Final task — two deliverables required</div>
                      <div className="grid gap-1.5 font-mono text-xs">
                        <span className={hasPdf ? "text-[#34d399]" : "text-neutral-400"}>{hasPdf ? "✓" : "○"} 1. PDF report {hasPdf ? "uploaded" : "— upload below"}</span>
                        <span className={hasVideo ? "text-[#34d399]" : "text-neutral-400"}>{hasVideo ? "✓" : "○"} 2. Video demonstration link {hasVideo ? "saved" : "— add below"}</span>
                      </div>
                      <div>
                        <label className="block font-mono text-[10px] uppercase tracking-widest text-neutral-500 mb-1">Video demonstration link</label>
                        <div className="flex items-center gap-2 flex-wrap">
                          <input
                            type="url"
                            inputMode="url"
                            placeholder="https://… (YouTube, Drive, Loom…)"
                            value={videoDrafts[t.id] ?? ""}
                            onChange={(e) => setVideoDrafts((d) => ({ ...d, [t.id]: e.target.value }))}
                            disabled={!canUpload || videoBusy === t.id}
                            className="flex-1 min-w-[220px] panel border border-blood/30 focus:border-blood outline-none rounded-sm px-3 py-2 text-sm text-neutral-100 disabled:opacity-50"
                          />
                          {canUpload && (
                            <button
                              type="button"
                              onClick={() => saveVideoLink(t.id)}
                              disabled={videoBusy === t.id}
                              className="font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition disabled:opacity-50"
                            >
                              {videoBusy === t.id ? "Saving…" : hasVideo ? "Update link" : "Save link"}
                            </button>
                          )}
                        </div>
                        {hasVideo && (
                          <a href={sub.video_url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block font-mono text-[11px] text-[#38bdf8] hover:underline break-all">
                            ▶ {sub.video_url}
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="mt-4 flex items-center gap-3 flex-wrap">
                    {feeGraceActive && Number(t.week) >= 2 && !me?.payment_confirmed && (
                      <span className="w-full font-mono text-[11px] text-amber-300 bg-amber-400/10 border-l-2 border-amber-400 px-3 py-1.5 rounded-r-sm" title="An admin extended your fee deadline. Pay before this time or Week 2+ re-locks.">
                        ⏳ Fee deadline extended — you have until {fmtLocalAndPKT(me.fee_grace_until)} to pay. Week 2+ stays unlocked until then.
                      </span>
                    )}
                    {canUpload ? (
                      <label className="cursor-pointer font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition">
                        <input type="file" accept=".pdf,application/pdf" className="hidden"
                          onChange={(e) => upload(t.id, e.target.files?.[0])} disabled={busy === t.id} />
                        {busy === t.id ? "Uploading…" : needsVideo ? (hasPdf ? "Replace PDF report" : "Upload PDF report") : !sub ? "Upload submission" : "Replace submission"}
                      </label>
                    ) : approvedLocked ? (
                      <span title="Approved by a mentor — this week is locked: no new versions or extra-time requests." className="font-mono text-xs uppercase tracking-widest border border-[#34d399]/50 text-[#34d399] px-4 py-2 rounded-sm">
                        ✓ Approved — submission locked
                      </span>
                    ) : feeRequired ? (
                      <span title={feeAwaitingConfirm
                        ? "Your fee proof is uploaded and awaiting admin confirmation — Week 2 onward unlocks once it's approved."
                        : "Submit your internship fee (PKR 1,000 for Pakistan / $5 USD international) and upload the proof on your Profile. Week 2 onward unlocks once an admin confirms it. Week 1 is free."} className="font-mono text-xs uppercase tracking-widest border border-amber-500/50 text-amber-400 px-4 py-2 rounded-sm">
                        {feeAwaitingConfirm ? "🔒 Fee pending confirmation" : "🔒 Fee not submitted"}
                      </span>
                    ) : prereqBlocked ? (
                      <span className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-400 px-4 py-2 rounded-sm" title="Submit your earlier weeks first.">
                        Locked - submit earlier weeks first
                      </span>
                    ) : submitLocked ? (
                      <span className="font-mono text-xs uppercase tracking-widest border border-blood/50 text-blood px-4 py-2 rounded-sm" title="The deadline for this task has passed. Request extra time to re-open your submission.">
                        🔒 Deadline passed — submissions closed
                      </span>
                    ) : null}
                    {canUpload && <span className="font-mono text-[10px] text-neutral-600">{sub ? "Re-upload freely until it's approved · PDF only" : "PDF only · auto-named on upload"}</span>}
                    {sub?.file_path && (
                      <button onClick={() => download(sub.file_path, myFileName(t.week), { inline: true })} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">
                        View my file
                      </button>
                    )}
                    {sub?.file_name && <span className="font-mono text-xs text-neutral-600 truncate max-w-[200px]">{sub.file_name}</span>}
                    {sub && (
                      <button onClick={() => openVersions(t.id)} className="font-mono text-xs uppercase tracking-widest text-neutral-500 hover:text-blood transition">
                        Version history
                      </button>
                    )}
                    {(!sub || sub.status !== "approved") && (!ext || ext.status === "rejected") && (
                      <button onClick={() => requestExtension(t.id)} className="font-mono text-xs uppercase tracking-widest border border-amber-500/50 text-amber-400 px-4 py-2 rounded-sm hover:bg-amber-500/10 hover:border-amber-400 transition">
                        {ext?.status === "rejected" ? "⏳ Request time again" : "⏳ Request extra time"}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
            </div>
            {scheduled && nextUnlockWeek != null && openedTasks.length > 0 && (
              <p className="mt-4 font-mono text-xs text-neutral-500 border border-neutral-800 rounded-sm px-3 py-2 inline-block">
                🔒 Week {nextUnlockWeek} unlocks {fmtLocalAndPKT(weekOpensAt(cohortStart, nextUnlockWeek).toISOString())}
              </p>
            )}
          </>
        )}
      </div>

      {versions && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setVersions(null)}>
          <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-mono text-sm uppercase tracking-widest text-white">Version history</h3>
              <button onClick={() => setVersions(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
            </div>
            {versions.files.length === 0 ? (
              <p className="font-mono text-xs text-neutral-500">No previous versions recorded.</p>
            ) : (
              <ul className="space-y-2 max-h-72 overflow-y-auto">
                {versions.files.map((f, i) => (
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
                          onClick={() => setFeedbackView({ task: tasks.find((t) => t.id === versions.taskId), attempt: f })}
                          className="font-mono text-[10px] uppercase tracking-widest border border-[#38bdf8]/50 text-[#38bdf8] px-2.5 py-1 rounded-sm hover:border-[#38bdf8] hover:text-white transition"
                        >
                          Feedback
                        </button>
                      )}
                      <button onClick={() => download(f.file_path, myFileName(tasks.find((t) => t.id === versions.taskId)?.week, versions.files.length - 1 - i), { inline: true })} className="font-mono text-[10px] uppercase tracking-widest border border-neutral-700 text-neutral-300 px-2.5 py-1 rounded-sm hover:border-blood hover:text-blood transition">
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

      {feedbackView && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" onClick={() => setFeedbackView(null)}>
          <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-mono text-sm uppercase tracking-widest text-white">Your feedback &amp; marks</h3>
              <button onClick={() => setFeedbackView(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
            </div>
            <SubmissionFeedbackCard attempt={feedbackView.attempt} task={feedbackView.task} />
            <div className="flex justify-end">
              <button onClick={() => setFeedbackView(null)} className="font-mono text-[10px] uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition">Close</button>
            </div>
          </div>
        </div>
      )}

      {extModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={() => setExtModal(null)}>
          <div className="w-full max-w-md border border-blood/30 bg-ink-950 rounded-sm p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-mono text-sm uppercase tracking-widest text-white">Request extra time</h3>
              <button onClick={() => setExtModal(null)} className="font-mono text-xs text-neutral-500 hover:text-blood">✕</button>
            </div>
            <p className="font-mono text-[11px] text-neutral-500">Briefly, why do you need more time? (optional)</p>
            <textarea
              value={extReason}
              onChange={(e) => setExtReason(e.target.value)}
              rows={4}
              maxLength={500}
              placeholder="e.g. lab access was down / exams this week…"
              className="w-full panel border border-blood/30 focus:border-blood outline-none rounded-sm px-3 py-2 text-sm text-neutral-100 resize-none"
            />
            <div className="flex gap-2 justify-end">
              <button onClick={() => setExtModal(null)} className="font-mono text-xs uppercase tracking-widest border border-neutral-700 text-neutral-300 px-4 py-2 rounded-sm hover:border-blood hover:text-blood transition">Cancel</button>
              <button onClick={submitExtension} className="font-mono text-xs uppercase tracking-widest btn-neon px-4 py-2 rounded-sm hover:bg-blood-glow transition">Send request</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
