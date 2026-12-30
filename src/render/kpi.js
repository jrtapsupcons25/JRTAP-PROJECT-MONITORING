import { state, isApprover, currentUserId } from '../state.js';
import { setPageTitle, setTopbarActions } from './shell.js';
import { navigate } from '../router.js';
import { esc, fmtDate, toast, openModal, closeModal, todayISO } from '../utils.js';
import { ICONS } from '../icons.js';
import {
  fetchProjects, fetchTeamMembers, fetchWorkers, fetchKpiProjectScores, fetchKpiWorkerScores, fetchKpiActivities,
  saveKpiActivity, fetchKpiWeights, updateKpiWeight, fetchKpiProduction, submitKpiProduction, decideKpiProduction,
  fetchKpiChecks, createKpiCheck,
} from '../data.js';

const TABS = [['overview', 'Projects'], ['people', 'People'], ['production', 'Production'], ['checks', 'Checks'], ['setup', 'Setup']];
const INDICATOR = { schedule: 'Schedule', productivity: 'Productivity', quality: 'Quality', safety: 'Safety', attendance: 'Attendance', reporting: 'Daily logs' };
const CARD = { project: 'Project', supervisor: 'Site supervisor', foreman: 'Foreman', skilled: 'Skilled worker', laborer: 'Laborer' };
const CHECK = { quality: 'Quality inspection', ppe: 'PPE check', toolbox: 'Toolbox meeting' };
const STATUS = { submitted: ['For verification', 'pending'], verified: ['Verified', 'approved'], rejected: ['Rejected', 'rejected'] };
// A score only gets a rating once at least this much of the scorecard has data.
const MIN_COVERAGE = 70;

let month = todayISO().slice(0, 7);

const monthStart = () => `${month}-01`;
function nextMonthStart() {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
const num = (n) => Number(n).toLocaleString('en-PH', { maximumFractionDigits: 2 });

function rate(score) {
  if (score === null || score === undefined) return ['No data', 'kpi-none'];
  if (score >= 95) return ['Excellent', 'kpi-good'];
  if (score >= 85) return ['Good', 'kpi-good'];
  if (score >= 75) return ['Needs improvement', 'kpi-warn'];
  return ['Poor', 'kpi-bad'];
}
function overall(result) {
  if (result.score === null) return ['No data', 'kpi-none'];
  return result.coverage < MIN_COVERAGE ? ['Incomplete', 'kpi-none'] : rate(result.score);
}

export async function renderKpi({ tab }) {
  if (!TABS.some((t) => t[0] === tab) || (tab === 'setup' && !isApprover())) tab = 'overview';
  setPageTitle('Performance', 'KPI PRO');
  setTopbarActions(`<input type="month" class="filter-search" style="width:160px" id="kpi-month" aria-label="Month" value="${month}" max="${todayISO().slice(0, 7)}">`);
  document.getElementById('kpi-month').addEventListener('change', (e) => {
    if (/^\d{4}-\d{2}$/.test(e.target.value)) {
      month = e.target.value;
      renderKpi({ tab });
    }
  });
  const content = document.getElementById('content');
  content.innerHTML = `
    <div class="kpi-tabs">${TABS.filter((t) => t[0] !== 'setup' || isApprover())
      .map(([id, name]) => `<button data-kpi-tab="${id}" class="${id === tab ? 'active' : ''}">${name}</button>`).join('')}</div>
    <div id="kpi-body"><div class="loading-row">Loading…</div></div>`;
  content.querySelectorAll('[data-kpi-tab]').forEach((b) => b.addEventListener('click', () => navigate(`kpi/${b.dataset.kpiTab}`)));
  const body = document.getElementById('kpi-body');
  await { overview: paintOverview, people: paintPeople, production: paintProduction, checks: paintChecks, setup: paintSetup }[tab](body);
}

function rowsHTML(result) {
  return result.items.map((i) => {
    const none = i.score === null;
    return `<div class="kpi-row"><span>${INDICATOR[i.indicator]}</span>
      <span class="kpi-bar"><i class="${rate(i.score)[1]}" style="width:${none ? 0 : i.score}%"></i></span>
      <span class="num">${none ? '—' : `${num(i.actual)}%`}</span></div>`;
  }).join('');
}

async function paintOverview(body) {
  const rows = await fetchKpiProjectScores(monthStart());
  const shown = rows.filter((r) => r.result.score !== null || r.status === 'active');
  body.innerHTML = shown.length
    ? `<div class="kpi-cards">${shown.map((r) => {
        const [name, cls] = overall(r.result);
        return `<div class="card card-pad"><div class="kpi-top"><div><h3>${esc(r.project_name)}</h3>
            <span class="pill ${cls}" style="margin-top:6px">${name}</span></div>
            <div><div class="kpi-score">${r.result.score === null ? '—' : r.result.score}</div></div></div>
          ${rowsHTML(r.result)}
          <div class="hint">${num(r.result.coverage)}% of this scorecard has data${r.result.coverage < MIN_COVERAGE ? `. It needs ${MIN_COVERAGE}% for a rating.` : '.'}</div></div>`;
      }).join('')}</div>`
    : `<div class="card empty">${ICONS.empty}<div class="lead">No KPI data for this month</div>Pick another month above, or start logging attendance and production.</div>`;
}

async function paintPeople(body) {
  const rows = await fetchKpiWorkerScores(monthStart());
  const rated = (r) => r.result.coverage >= MIN_COVERAGE && r.result.score !== null;
  rows.sort((a, b) => rated(b) - rated(a) || (b.result.score ?? -1) - (a.result.score ?? -1) || a.worker_name.localeCompare(b.worker_name));
  if (!rows.length) {
    body.innerHTML = `<div class="card empty">${ICONS.empty}<div class="lead">No scorecards for this month</div>People appear here once they have attendance or verified production.</div>`;
    return;
  }
  body.innerHTML = `<div class="table-wrap card kpi-stack"><table><thead><tr><th>Name</th><th>Score</th><th>Rating</th><th>Data</th><th>Project</th><th></th></tr></thead><tbody>
    ${rows.map((r, i) => {
      const [name, cls] = overall(r.result);
      return `<tr><td>${esc(r.worker_name)}<div class="hint">${esc(r.job_position || CARD[r.scorecard])}</div></td>
        <td class="num">${r.result.score ?? '—'}</td><td><span class="pill ${cls}">${name}</span></td>
        <td class="num">${num(r.result.coverage)}%</td><td>${esc(r.project_name)}</td>
        <td><button class="btn sm" data-card="${i}">Scorecard</button></td></tr>`;
    }).join('')}</tbody></table></div>
    <div class="hint">"Data" is how much of the scorecard could be measured. Below ${MIN_COVERAGE}% it stays Incomplete, so nobody is rated on attendance alone.</div>`;
  body.querySelectorAll('[data-card]').forEach((b) => b.addEventListener('click', () => {
    const r = rows[b.dataset.card];
    const [name, cls] = overall(r.result);
    openModal(`<div class="modal-overlay"><div class="modal"><div class="modal-head"><h2>${esc(r.worker_name)}</h2><button class="btn ghost" data-close-modal aria-label="Close">${ICONS.close}</button></div>
      <div class="modal-body"><div class="kpi-top"><div>${CARD[r.scorecard]} scorecard<div class="hint">${esc(r.project_name)}</div><span class="pill ${cls}" style="margin-top:6px">${name}</span></div>
        <div class="kpi-score">${r.result.score ?? '—'}</div></div>
      <div class="table-wrap"><table><thead><tr><th>KPI</th><th>Weight</th><th>Target</th><th>Actual</th><th>Score</th></tr></thead><tbody>
      ${r.result.items.map((i) => `<tr><td>${INDICATOR[i.indicator]}</td><td class="num">${num(i.weight)}</td><td class="num">${num(i.target)}%</td><td class="num">${i.actual === null ? 'No data' : `${num(i.actual)}%`}</td><td class="num">${i.score ?? '—'}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="hint">${['supervisor', 'foreman'].includes(r.scorecard) ? 'Scored on the results of the whole site.' : 'Safety is the result of the whole site; the rest is personal.'}</div></div></div></div>`);
  }));
}

async function paintProduction(body) {
  const [rows, activities, projects, members, workers] = await Promise.all([
    fetchKpiProduction(monthStart(), nextMonthStart()), fetchKpiActivities(), fetchProjects(), fetchTeamMembers(), fetchWorkers()]);
  state.projects = projects;
  const project = (id) => projects.find((p) => p.id === id)?.name || `#${id}`;
  const member = (id) => members.find((m) => m.id === id)?.full_name || '—';
  const act = (id) => activities.find((a) => a.id === id) || {};
  rows.sort((a, b) => (b.status === 'submitted') - (a.status === 'submitted'));
  const ready = activities.filter((a) => a.active && a.target_per_worker);
  body.innerHTML = `
    ${ready.length ? '' : `<div class="banner">Production can be logged once at least one activity has a daily target. ${isApprover() ? '<a href="#kpi/setup">Set targets</a>' : 'Ask the Owner or Admin to set it.'}</div>`}
    <div class="section-head"><h2>Work output</h2><button class="btn primary" id="kpi-new" ${ready.length && projects.length ? '' : 'disabled'}>${ICONS.plus}Log output</button></div>
    ${rows.length ? `<div class="table-wrap card kpi-stack"><table><thead><tr><th>Date</th><th>Work</th><th>Output</th><th>vs target</th><th>Status</th><th></th></tr></thead><tbody>
      ${rows.map((r) => {
        const crew = r.kpi_production_crew.length;
        const target = (r.target_per_worker * crew * r.hours) / 8;
        const qty = r.accepted_quantity ?? r.quantity;
        const [label, cls] = STATUS[r.status];
        const mine = r.submitted_by === currentUserId();
        return `<tr><td>${fmtDate(r.work_date)}</td><td>${esc(act(r.activity_id).name || '')}<div class="hint">${esc(project(r.project_id))} · ${crew} worker${crew === 1 ? '' : 's'} · ${num(r.hours)} h · by ${esc(member(r.submitted_by))}</div>${r.notes ? `<div class="hint">${esc(r.notes)}</div>` : ''}</td>
          <td class="num">${num(qty)} ${esc(act(r.activity_id).unit || '')}${r.status === 'verified' && Number(qty) !== Number(r.quantity) ? `<div class="hint">of ${num(r.quantity)} submitted</div>` : ''}</td>
          <td class="num">${target ? `${Math.round((qty / target) * 100)}%` : '—'}</td>
          <td><span class="pill ${cls}">${label}</span>${r.decision_comment ? `<div class="hint">${esc(r.decision_comment)}</div>` : ''}</td>
          <td>${!isApprover() ? '' : r.status === 'submitted' ? (mine ? '<span class="hint">Someone else must verify</span>' : `<button class="btn sm" data-verify="${r.id}">Verify</button>`) : `<button class="btn sm ghost" data-reopen="${r.id}">Reopen</button>`}</td></tr>`;
      }).join('')}</tbody></table></div>`
      : `<div class="card empty">${ICONS.empty}<div class="lead">No output logged this month</div>Site staff log what was finished; the office verifies it before it counts.</div>`}`;
  document.getElementById('kpi-new').addEventListener('click', () => openOutputModal(ready, projects, workers));
  body.querySelectorAll('[data-verify]').forEach((b) => b.addEventListener('click', () => {
    const r = rows.find((x) => String(x.id) === b.dataset.verify);
    openVerifyModal(r, act(r.activity_id), project(r.project_id));
  }));
  body.querySelectorAll('[data-reopen]').forEach((b) => b.addEventListener('click', async () => {
    const reason = prompt('Why are you reopening this record? The reason is kept in the history.');
    if (!reason || !reason.trim()) return;
    await save(() => decideKpiProduction({ p_id: Number(b.dataset.reopen), p_decision: 'reopened', p_comment: reason }), 'Record reopened', 'production');
  }));
}

async function save(fn, message, tab, button) {
  if (button) button.disabled = true;
  try {
    await fn();
    closeModal();
    toast(message, 'ok');
    await renderKpi({ tab });
  } catch (err) {
    toast(err.message || 'Could not save. Please try again.', 'error');
    if (button) button.disabled = false;
  }
}

const projectOptions = (projects) => projects.filter((p) => p.status !== 'completed').map((p) => `<option value="${p.id}" ${p.status === 'active' ? 'selected' : ''}>${esc(p.name)}</option>`).join('');

function modal(title, fields, submit, extra = '') {
  openModal(`<div class="modal-overlay"><div class="modal"><div class="modal-head"><h2>${title}</h2><button class="btn ghost" data-close-modal aria-label="Close">${ICONS.close}</button></div>
    <form id="kpi-form"><div class="modal-body">${fields}</div><div class="modal-foot">${extra || '<button type="button" class="btn" data-close-modal>Cancel</button>'}<button type="submit" class="btn primary">${submit}</button></div></form></div></div>`);
  return document.getElementById('kpi-form');
}

function openOutputModal(activities, projects, workers) {
  const form = modal('Log work output', `
    <div class="field"><label for="k-project">Project</label><select id="k-project">${projectOptions(projects)}</select></div>
    <div class="field"><label for="k-activity">Activity</label><select id="k-activity">${activities.map((a) => `<option value="${a.id}">${esc(a.name)} (${esc(a.unit)})</option>`).join('')}</select></div>
    <div class="field-row c3">
      <div class="field"><label for="k-date">Date</label><input type="date" id="k-date" required max="${todayISO()}" value="${todayISO()}"></div>
      <div class="field"><label for="k-qty">Finished quantity</label><input type="number" id="k-qty" required min="0" step="any" inputmode="decimal"></div>
      <div class="field"><label for="k-hours">Hours each</label><input type="number" id="k-hours" required min="0.5" max="16" step="0.5" value="8" inputmode="decimal"></div></div>
    <div class="field"><label>Who did the work</label><div class="kpi-crew" id="k-crew"></div><div class="hint" id="k-target"></div></div>
    <div class="field"><label for="k-notes">Notes</label><textarea id="k-notes" maxlength="1000"></textarea></div>`, 'Submit for verification');
  const el = (id) => document.getElementById(id);
  const chosen = () => [...form.querySelectorAll('#k-crew input:checked')].map((i) => Number(i.value));
  const showTarget = () => {
    const a = activities.find((x) => String(x.id) === el('k-activity').value);
    const n = chosen().length;
    el('k-target').textContent = n ? `Target for ${n} worker${n === 1 ? '' : 's'}: ${num((a.target_per_worker * n * (Number(el('k-hours').value) || 0)) / 8)} ${a.unit}` : 'Select everyone who worked on it.';
  };
  const showCrew = () => {
    const crew = workers.filter((w) => String(w.project_id) === el('k-project').value && w.active);
    el('k-crew').innerHTML = crew.length
      ? crew.map((w) => `<label><input type="checkbox" value="${w.id}">${esc(w.full_name)}</label>`).join('')
      : '<div class="hint" style="padding:12px">No workers on this project\'s roster yet.</div>';
    showTarget();
  };
  el('k-project').addEventListener('change', showCrew);
  form.addEventListener('input', showTarget);
  showCrew();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!chosen().length) return toast('Select at least one worker.', 'error');
    save(() => submitKpiProduction({
      p_project_id: Number(el('k-project').value), p_activity_id: Number(el('k-activity').value), p_work_date: el('k-date').value,
      p_hours: Number(el('k-hours').value), p_quantity: Number(el('k-qty').value), p_worker_ids: chosen(), p_notes: el('k-notes').value,
    }), 'Submitted for verification', 'production', e.submitter);
  });
}

function openVerifyModal(r, activity, projectName) {
  const form = modal('Verify output', `
    <div class="info-panel" style="margin-bottom:14px"><b>${esc(activity.name)}</b> · ${esc(projectName)}<br>${fmtDate(r.work_date)} · ${num(r.quantity)} ${esc(activity.unit)} submitted${r.notes ? `<br>${esc(r.notes)}` : ''}</div>
    <div class="field"><label for="v-qty">Accepted quantity</label><input type="number" id="v-qty" min="0" max="${r.quantity}" step="any" required value="${r.quantity}"><div class="hint">Lower this if part of the work needs redoing. The difference lowers the quality score.</div></div>
    <div class="field"><label for="v-note">Comment</label><textarea id="v-note" maxlength="500"></textarea></div>`, 'Verify', '<button type="button" class="btn bad" id="v-reject">Reject</button>');
  const decide = (decision, message, btn) => save(() => decideKpiProduction({
    p_id: r.id, p_decision: decision, p_comment: document.getElementById('v-note').value,
    p_accepted_quantity: decision === 'verified' ? Number(document.getElementById('v-qty').value) : null,
  }), message, 'production', btn);
  form.addEventListener('submit', (e) => { e.preventDefault(); decide('verified', 'Output verified', e.submitter); });
  document.getElementById('v-reject').addEventListener('click', (e) => decide('rejected', 'Output rejected', e.currentTarget));
}

async function paintChecks(body) {
  const [rows, projects, members] = await Promise.all([fetchKpiChecks(monthStart(), nextMonthStart()), fetchProjects(), fetchTeamMembers()]);
  body.innerHTML = `<div class="section-head"><h2>Checks this month</h2><button class="btn primary" id="kpi-check" ${projects.length ? '' : 'disabled'}>${ICONS.plus}Log check</button></div>
    ${rows.length ? `<div class="table-wrap card kpi-stack"><table><thead><tr><th>Date</th><th>Check</th><th>Result</th><th>Project</th></tr></thead><tbody>${rows.map((r) => `<tr>
      <td>${fmtDate(r.check_date)}</td><td>${CHECK[r.kind]}<div class="hint">by ${esc(members.find((m) => m.id === r.logged_by)?.full_name || '—')}</div>${r.notes ? `<div class="hint">${esc(r.notes)}</div>` : ''}</td>
      <td class="num">${r.passed} of ${r.checked}<div class="hint">${Math.round((r.passed / r.checked) * 100)}%</div></td><td>${esc(projects.find((p) => p.id === r.project_id)?.name || '')}</td></tr>`).join('')}</tbody></table></div>`
      : `<div class="card empty">${ICONS.empty}<div class="lead">No checks logged this month</div>Log quality inspections, PPE checks and toolbox meetings here.</div>`}`;
  document.getElementById('kpi-check').addEventListener('click', () => {
    const form = modal('Log a check', `
      <div class="field"><label for="c-project">Project</label><select id="c-project">${projectOptions(projects)}</select></div>
      <div class="field-row c2"><div class="field"><label for="c-kind">Type</label><select id="c-kind">${Object.entries(CHECK).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
      <div class="field"><label for="c-date">Date</label><input type="date" id="c-date" required max="${todayISO()}" value="${todayISO()}"></div></div>
      <div class="field-row c2"><div class="field"><label for="c-checked" id="c-l1"></label><input type="number" id="c-checked" min="1" step="1" required inputmode="numeric"></div>
      <div class="field"><label for="c-passed" id="c-l2"></label><input type="number" id="c-passed" min="0" step="1" required inputmode="numeric"></div></div>
      <div class="field"><label for="c-notes">Notes</label><textarea id="c-notes" maxlength="1000"></textarea></div>`, 'Save check');
    const el = (id) => document.getElementById(id);
    const labels = () => {
      [el('c-l1').textContent, el('c-l2').textContent] = { quality: ['Items inspected', 'Passed first time'], ppe: ['Workers checked', 'Complete PPE'], toolbox: ['Should attend', 'Attended'] }[el('c-kind').value];
    };
    el('c-kind').addEventListener('change', labels);
    labels();
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const checked = Number(el('c-checked').value), passed = Number(el('c-passed').value);
      if (passed > checked) return toast(`"${el('c-l2').textContent}" cannot be more than "${el('c-l1').textContent}".`, 'error');
      save(() => createKpiCheck({ project_id: Number(el('c-project').value), kind: el('c-kind').value, check_date: el('c-date').value, checked, passed, notes: el('c-notes').value.trim() || null, logged_by: currentUserId() }), 'Check saved', 'checks', e.submitter);
    });
  });
}

async function paintSetup(body) {
  const [activities, weights] = await Promise.all([fetchKpiActivities(), fetchKpiWeights()]);
  const owner = state.profile.role === 'owner';
  body.innerHTML = `
    <div class="section"><div class="section-head"><h2>Activities and daily targets</h2><button class="btn" id="a-new">${ICONS.plus}Add activity</button></div>
      <div class="hint" style="margin-bottom:10px">The target is what one worker should finish in an 8-hour day. New targets apply only to output logged afterwards.</div>
      <div class="table-wrap card kpi-stack"><table><thead><tr><th>Activity</th><th>Unit</th><th>Target / worker / day</th><th></th></tr></thead><tbody>
      ${activities.map((a) => `<tr><td>${esc(a.name)}${a.active ? '' : ' <span class="pill kpi-none">Hidden</span>'}</td><td>${esc(a.unit)}</td><td class="num">${a.target_per_worker ? num(a.target_per_worker) : '<span class="pill kpi-warn">Not set</span>'}</td><td><button class="btn sm" data-act="${a.id}">Edit</button></td></tr>`).join('')}</tbody></table></div></div>
    <div class="section"><div class="section-head"><h2>Scorecard weights</h2></div>
      <div class="hint" style="margin-bottom:10px">From the KPI PRO V1.0 design. Weights don't need to add up to 100; each score is computed from its share.${owner ? ' Changing them also changes past months.' : ' Only the Owner can change these.'}</div>
      <div class="kpi-cards kpi-setup">${Object.keys(CARD).map((c) => `<div class="card card-pad"><h3 style="margin-bottom:8px">${CARD[c]}</h3><table><thead><tr><th>KPI</th><th>Weight</th><th>Target %</th></tr></thead><tbody>
        ${weights.filter((w) => w.scorecard === c).map((w) => `<tr><td>${INDICATOR[w.indicator]}</td>${['weight', 'target'].map((f) => `<td><input type="number" min="${f === 'target' ? 1 : 0}" max="100" step="any" value="${w[f]}" aria-label="${INDICATOR[w.indicator]} ${f}" data-w="${c}|${w.indicator}|${f}" ${owner ? '' : 'disabled'}></td>`).join('')}</tr>`).join('')}</tbody></table></div>`).join('')}</div></div>`;
  const edit = (a) => {
    const form = modal(a ? 'Edit activity' : 'Add activity', `
      <div class="field"><label for="a-name">Activity</label><input type="text" id="a-name" required minlength="2" maxlength="80" value="${esc(a?.name || '')}"></div>
      <div class="field-row c2"><div class="field"><label for="a-unit">Unit</label><input type="text" id="a-unit" required maxlength="20" value="${esc(a?.unit || '')}" placeholder="pcs, sqm, kg"></div>
      <div class="field"><label for="a-target">Target / worker / day</label><input type="number" id="a-target" min="0.01" step="any" value="${a?.target_per_worker ?? ''}" inputmode="decimal"></div></div>
      ${a ? `<label style="text-transform:none"><input type="checkbox" id="a-active" ${a.active ? 'checked' : ''}> Available for logging</label>` : ''}`, 'Save');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const t = document.getElementById('a-target').value;
      save(() => saveKpiActivity(a?.id, { name: document.getElementById('a-name').value.trim(), unit: document.getElementById('a-unit').value.trim(), target_per_worker: t === '' ? null : Number(t), active: a ? document.getElementById('a-active').checked : true }), 'Activity saved', 'setup', e.submitter);
    });
  };
  document.getElementById('a-new').addEventListener('click', () => edit(null));
  body.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => edit(activities.find((a) => String(a.id) === b.dataset.act))));
  body.querySelectorAll('[data-w]').forEach((input) => input.addEventListener('change', async () => {
    const [card, indicator, field] = input.dataset.w.split('|');
    if (input.value === '' || !input.checkValidity()) { input.reportValidity(); return; }
    try {
      await updateKpiWeight(card, indicator, { [field]: Number(input.value) });
      toast('Saved', 'ok');
    } catch (err) {
      toast(err.message, 'error');
      input.value = input.defaultValue;
    }
  }));
}
