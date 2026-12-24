// ============================================================
// HRdeck API — SaaS HR CRM Backend
// ============================================================
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { nanoid } from 'nanoid';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ============================================================
// MIDDLEWARE
// ============================================================

async function authenticate(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Нет токена авторизации' });

  const { data: authUser, error } = await supabase.auth.getUser(token);
  if (error || !authUser?.user) {
    return res.status(401).json({ error: 'Невалидный токен' });
  }

  const { data: user } = await supabase
    .from('users')
    .select('*')
    .eq('auth_user_id', authUser.user.id)
    .single();

  if (!user) return res.status(403).json({ error: 'Пользователь не найден в системе' });
  req.user = user;
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Недостаточно прав' });
    }
    next();
  };
}

const EMPLOYEE_FIELDS = [
  'full_name','position','department_id','department_name',
  'location_id','location_name','legal_entity_id','legal_entity_name',
  'manager_id','hire_date','tenure_start','salary','salary_unofficial',
  'potential','performance','status','fired_date','fired_reason',
  'phone','email','birth_date','notes'
];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) {
    if (obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

// ============================================================
// РЕГИСТРАЦИЯ И ОНБОРДИНГ
// ============================================================

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name, company_name, industry } = req.body;
    if (!email || !password || !name || !company_name) {
      return res.status(400).json({ error: 'Заполните все обязательные поля' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Пароль должен быть не менее 8 символов' });
    }

    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email, password, email_confirm: true,
    });
    if (authErr) {
      if (authErr.message?.includes('already')) {
        return res.status(409).json({ error: 'Пользователь с таким email уже существует' });
      }
      return res.status(500).json({ error: 'Ошибка регистрации: ' + (authErr.message || 'unknown') });
    }

    const companyRow = { name: company_name };
    if (industry) companyRow.industry = industry;
    const { data: company, error: compErr } = await supabase
      .from('companies')
      .insert(companyRow)
      .select()
      .single();
    if (compErr || !company) {
      return res.status(500).json({ error: 'Ошибка создания компании: ' + (compErr?.message || 'нет данных') });
    }

    const userRow = { company_id: company.id, email, name, role: 'hrd' };
    if (authData.user?.id) userRow.auth_user_id = authData.user.id;
    const { data: user, error: userErr } = await supabase
      .from('users')
      .insert(userRow)
      .select()
      .single();
    if (userErr || !user) {
      return res.status(500).json({ error: 'Ошибка создания пользователя: ' + (userErr?.message || 'нет данных') });
    }

    await logAudit(user, 'company.registered', 'company', company.id, { company_name }).catch(() => {});
    res.json({ user: { id: user.id, name, email, role: 'hrd' }, company });
  } catch (e) {
    console.error('Register error:', e);
    res.status(500).json({ error: 'Внутренняя ошибка сервера: ' + e.message });
  }
});

app.patch('/api/onboarding', authenticate, requireRole('hrd'), async (req, res) => {
  const step = Number(req.body.step);
  if (![1, 2, 3].includes(step)) {
    return res.status(400).json({ error: 'Допустимые шаги: 1, 2, 3' });
  }
  const { data, error } = await supabase
    .from('companies')
    .update({ onboarding_step: step })
    .eq('id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка обновления' });
  res.json(data);
});

app.post('/api/import/employees', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { employees } = req.body;
  if (!Array.isArray(employees) || !employees.length) {
    return res.status(400).json({ error: 'Массив employees обязателен' });
  }

  const { data: company } = await supabase
    .from('companies')
    .select('employee_limit')
    .eq('id', req.user.company_id)
    .single();

  const { count } = await supabase
    .from('employees')
    .select('*', { count: 'exact', head: true })
    .eq('company_id', req.user.company_id);

  if (count + employees.length > (company?.employee_limit || 50)) {
    return res.status(400).json({ error: `Превышен лимит сотрудников (${company?.employee_limit || 50})` });
  }

  const rows = employees.map(e => ({
    ...pick(e, EMPLOYEE_FIELDS),
    company_id: req.user.company_id,
  }));

  const { data, error } = await supabase.from('employees').insert(rows).select();
  if (error) return res.status(500).json({ error: 'Ошибка импорта' });

  await supabase
    .from('companies')
    .update({ onboarding_step: 2 })
    .eq('id', req.user.company_id)
    .lt('onboarding_step', 2);

  await logAudit(req.user, 'employees.imported', 'employee', null, { count: data.length });
  res.json({ imported: data.length });
});

// ============================================================
// КОМПАНИЯ
// ============================================================

app.get('/api/company', authenticate, async (req, res) => {
  const { data, error } = await supabase
    .from('companies')
    .select('*')
    .eq('id', req.user.company_id)
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.patch('/api/company', authenticate, requireRole('hrd'), async (req, res) => {
  const allowed = ['name', 'industry', 'logo_url', 'timezone'];
  const { data, error } = await supabase
    .from('companies')
    .update(pick(req.body, allowed))
    .eq('id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка обновления' });
  res.json(data);
});

// ============================================================
// ПОЛЬЗОВАТЕЛИ / КОМАНДА
// ============================================================

app.get('/api/users', authenticate, requireRole('hrd'), async (req, res) => {
  const { data, error } = await supabase
    .from('users')
    .select('id, name, email, role, is_owner, last_login_at, created_at')
    .eq('company_id', req.user.company_id);
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/users/invite', authenticate, requireRole('hrd'), async (req, res) => {
  const { email, name, role } = req.body;
  if (!email || !name || !role) {
    return res.status(400).json({ error: 'Заполните все поля' });
  }
  if (!['hr_manager', 'recruiter', 'line_manager'].includes(role)) {
    return res.status(400).json({ error: 'Недопустимая роль' });
  }

  const tempPassword = nanoid(12);
  const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
    email, password: tempPassword, email_confirm: true,
  });
  if (authErr) {
    if (authErr.message.includes('already')) {
      return res.status(409).json({ error: 'Email уже зарегистрирован' });
    }
    return res.status(500).json({ error: 'Ошибка создания' });
  }

  const { data: user, error } = await supabase
    .from('users')
    .insert({ company_id: req.user.company_id, email, name, role, auth_user_id: authData.user.id })
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });

  await logAudit(req.user, 'user.invited', 'user', user.id, { email, role });
  res.json({ user, temp_password: tempPassword });
});

// ============================================================
// СПРАВОЧНИКИ — CRUD (departments, locations, legal_entities, positions)
// ============================================================

function crudForTable(tableName, allowedFields) {
  const router = express.Router();

  router.get('/', authenticate, async (req, res) => {
    const { data, error } = await supabase
      .from(tableName)
      .select('*')
      .eq('company_id', req.user.company_id)
      .order('sort_order', { ascending: true });
    if (error) return res.status(500).json({ error: 'Ошибка' });
    res.json(data);
  });

  router.post('/', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
    const { data, error } = await supabase
      .from(tableName)
      .insert({ ...pick(req.body, allowedFields), company_id: req.user.company_id })
      .select()
      .single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'Уже существует' });
      return res.status(500).json({ error: 'Ошибка' });
    }
    res.json(data);
  });

  router.patch('/:id', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
    const { data, error } = await supabase
      .from(tableName)
      .update(pick(req.body, allowedFields))
      .eq('id', req.params.id)
      .eq('company_id', req.user.company_id)
      .select()
      .single();
    if (error) return res.status(500).json({ error: 'Ошибка' });
    res.json(data);
  });

  router.delete('/:id', authenticate, requireRole('hrd'), async (req, res) => {
    const { error } = await supabase
      .from(tableName)
      .delete()
      .eq('id', req.params.id)
      .eq('company_id', req.user.company_id);
    if (error) return res.status(500).json({ error: 'Ошибка удаления' });
    res.json({ success: true });
  });

  return router;
}

app.use('/api/departments', crudForTable('departments', ['name', 'sort_order']));
app.use('/api/locations', crudForTable('locations', ['name', 'city', 'address', 'sort_order']));
app.use('/api/legal-entities', crudForTable('legal_entities', ['name', 'inn']));
app.use('/api/positions', crudForTable('positions', ['name', 'department_id']));

// ============================================================
// СОТРУДНИКИ
// ============================================================

app.get('/api/employees', authenticate, async (req, res) => {
  let query = supabase.from('employees').select('*').eq('company_id', req.user.company_id);
  if (req.user.role === 'line_manager') {
    query = query.eq('manager_id', req.user.id);
  }
  if (req.user.role === 'recruiter') {
    return res.status(403).json({ error: 'Недостаточно прав' });
  }
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/employees', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const row = pick(req.body, EMPLOYEE_FIELDS);
  row.company_id = req.user.company_id;
  const { data, error } = await supabase.from('employees').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  await logAudit(req.user, 'employee.created', 'employee', data.id, { name: data.full_name });
  res.json(data);
});

app.patch('/api/employees/:id', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const updates = pick(req.body, EMPLOYEE_FIELDS);
  updates.updated_at = new Date().toISOString();
  const { data, error } = await supabase
    .from('employees')
    .update(updates)
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/employees/:id/fire', authenticate, requireRole('hrd', 'hr_manager', 'line_manager'), async (req, res) => {
  const { reason } = req.body;
  const { data, error } = await supabase
    .from('employees')
    .update({ status: 'fired', fired_date: new Date().toISOString().split('T')[0], fired_reason: reason })
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  await logAudit(req.user, 'employee.fired', 'employee', data.id, { reason });
  res.json(data);
});

// ============================================================
// ВАКАНСИИ
// ============================================================

app.get('/api/vacancies', authenticate, async (req, res) => {
  let query = supabase.from('vacancies').select('*, candidates(*)').eq('company_id', req.user.company_id);
  if (req.user.role === 'recruiter') {
    query = query.eq('recruiter_id', req.user.id);
  }
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/vacancies', authenticate, requireRole('hrd', 'hr_manager', 'recruiter'), async (req, res) => {
  const allowed = ['title','department_id','location_id','headcount','priority',
    'salary_from','salary_to','description','recruitment_cost','source','status'];
  const row = pick(req.body, allowed);
  row.company_id = req.user.company_id;
  row.recruiter_id = req.body.recruiter_id || req.user.id;
  const { data, error } = await supabase.from('vacancies').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.patch('/api/vacancies/:id', authenticate, requireRole('hrd', 'hr_manager', 'recruiter'), async (req, res) => {
  const allowed = ['title','department_id','location_id','headcount','priority',
    'salary_from','salary_to','closed_date','status','description','recruitment_cost','source'];
  const { data, error } = await supabase
    .from('vacancies')
    .update(pick(req.body, allowed))
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

// ============================================================
// КАНДИДАТЫ
// ============================================================

app.post('/api/candidates', authenticate, requireRole('hrd', 'hr_manager', 'recruiter'), async (req, res) => {
  const allowed = ['vacancy_id', 'name', 'stage', 'source', 'resume_url', 'meta'];
  const row = pick(req.body, allowed);
  row.company_id = req.user.company_id;
  const { data, error } = await supabase.from('candidates').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.patch('/api/candidates/:id/stage', authenticate, requireRole('hrd', 'hr_manager', 'recruiter'), async (req, res) => {
  const { stage } = req.body;
  const validStages = ['screening', 'test', 'interview1', 'interview2', 'offer', 'hired', 'rejected'];
  if (!validStages.includes(stage)) {
    return res.status(400).json({ error: 'Недопустимый этап' });
  }
  const { data, error } = await supabase
    .from('candidates')
    .update({ stage, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

// ============================================================
// EXIT-ИНТЕРВЬЮ
// ============================================================

app.post('/api/exit-interviews', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const allowed = ['employee_id', 'interview_date', 'main_reason', 'nps', 'return_willingness', 'answers', 'file_url'];
  const row = pick(req.body, allowed);
  row.company_id = req.user.company_id;
  const { data, error } = await supabase.from('exit_interviews').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.get('/api/exit-interviews', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('exit_interviews')
    .select('*, employees(full_name, position)')
    .eq('company_id', req.user.company_id);
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

// ============================================================
// eNPS
// ============================================================

app.post('/api/enps/surveys', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const token = nanoid(8);
  const allowed = ['name', 'audience'];
  const row = pick(req.body, allowed);
  row.company_id = req.user.company_id;
  row.token = token;
  row.created_by = req.user.id;
  const { data, error } = await supabase.from('enps_surveys').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json({ ...data, public_url: `${req.protocol}://${req.get('host')}/s/${token}` });
});

app.get('/api/public/survey/:token', async (req, res) => {
  const { data } = await supabase
    .from('enps_surveys')
    .select('id, name')
    .eq('token', req.params.token)
    .eq('is_active', true)
    .single();
  if (!data) return res.status(404).json({ error: 'Опрос не найден' });
  res.json(data);
});

app.post('/api/public/survey/:token/respond', async (req, res) => {
  const { data: survey } = await supabase
    .from('enps_surveys')
    .select('id')
    .eq('token', req.params.token)
    .eq('is_active', true)
    .single();
  if (!survey) return res.status(404).json({ error: 'Опрос не найден' });

  const { score, drivers, positive_comment, improvement_comment } = req.body;
  if (typeof score !== 'number' || score < 0 || score > 10) {
    return res.status(400).json({ error: 'Оценка должна быть от 0 до 10' });
  }
  const { error } = await supabase.from('enps_responses').insert({
    survey_id: survey.id, score, drivers, positive_comment, improvement_comment,
  });
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json({ success: true });
});

app.get('/api/enps/responses', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('enps_responses')
    .select('*, enps_surveys!inner(company_id)')
    .eq('enps_surveys.company_id', req.user.company_id);
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

// ============================================================
// ИПР
// ============================================================

app.get('/api/development-plans', authenticate, async (req, res) => {
  let query = supabase
    .from('development_plans')
    .select('*, development_plan_steps(*), employees(full_name)')
    .eq('company_id', req.user.company_id)
    .order('created_at', { ascending: false });
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/development-plans', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { steps, ...planData } = req.body;
  const allowed = ['employee_id', 'period', 'goal', 'status'];
  const row = pick(planData, allowed);
  row.company_id = req.user.company_id;
  const { data: plan, error } = await supabase.from('development_plans').insert(row).select().single();
  if (error) return res.status(500).json({ error: 'Ошибка' });

  if (steps?.length) {
    await supabase.from('development_plan_steps').insert(
      steps.map((s, i) => ({ plan_id: plan.id, text: s.text, status: s.status || 'not_started', sort_order: i }))
    );
  }
  res.json(plan);
});

// ============================================================
// ПОМЕСЯЧНЫЕ СНИМКИ
// ============================================================

app.get('/api/metrics/monthly', authenticate, async (req, res) => {
  const { data, error } = await supabase
    .from('monthly_snapshots')
    .select('*')
    .eq('company_id', req.user.company_id)
    .order('month', { ascending: true });
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

app.post('/api/metrics/monthly', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const allowed = ['month','headcount_active','headcount_plan','hired_this_month','fired_this_month',
    'fot_sum','revenue','hr_department_cost','recruitment_total_cost','training_cost',
    'absence_days','total_working_days'];
  const row = pick(req.body, allowed);
  row.company_id = req.user.company_id;
  const { data, error } = await supabase
    .from('monthly_snapshots')
    .upsert(row, { onConflict: 'company_id,month' })
    .select()
    .single();
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

// ============================================================
// ROI & HR-МЕТРИКИ — вычисляемые на лету
// ============================================================

app.get('/api/metrics/dashboard', authenticate, async (req, res) => {
  const companyId = req.user.company_id;

  const [employees, vacancies, snapshots, enpsData] = await Promise.all([
    supabase.from('employees').select('*').eq('company_id', companyId),
    supabase.from('vacancies').select('*').eq('company_id', companyId),
    supabase.from('monthly_snapshots').select('*').eq('company_id', companyId).order('month', { ascending: false }).limit(12),
    supabase.from('enps_responses').select('score, enps_surveys!inner(company_id)').eq('enps_surveys.company_id', companyId),
  ]);

  const staff = employees.data || [];
  const vacs = vacancies.data || [];
  const months = snapshots.data || [];
  const enps = enpsData.data || [];
  const active = staff.filter(e => e.status === 'active');
  const now = new Date();

  // --- Текучесть ---
  const firedLast12 = staff.filter(e => {
    if (!e.fired_date) return false;
    const d = new Date(e.fired_date);
    return d >= new Date(now.getFullYear() - 1, now.getMonth(), 1);
  });
  const avgHeadcount = months.length
    ? months.reduce((s, m) => s + (m.headcount_active || 0), 0) / months.length
    : active.length || 1;
  const turnoverRate = avgHeadcount ? (firedLast12.length / avgHeadcount * 100) : 0;

  // --- Cost per Hire ---
  const closedVacs = vacs.filter(v => v.closed_date);
  const totalRecruitCost = closedVacs.reduce((s, v) => s + Number(v.recruitment_cost || 0), 0);
  const hiredCount = closedVacs.reduce((s, v) => s + (v.headcount || 1), 0);
  const costPerHire = hiredCount ? totalRecruitCost / hiredCount : 0;

  // --- Time to Fill ---
  const fillDays = closedVacs.map(v => {
    const opened = new Date(v.opened_date);
    const closed = new Date(v.closed_date);
    return Math.round((closed - opened) / 86400000);
  });
  const avgTimeToFill = fillDays.length ? Math.round(fillDays.reduce((a, b) => a + b, 0) / fillDays.length) : 0;

  // --- Revenue per Employee ---
  const lastMonth = months[0];
  const revenuePerEmployee = lastMonth && active.length
    ? Math.round(Number(lastMonth.revenue || 0) / active.length)
    : 0;

  // --- HR ROI ---
  const totalHrCost = months.reduce((s, m) =>
    s + Number(m.hr_department_cost || 0) + Number(m.recruitment_total_cost || 0) + Number(m.training_cost || 0), 0);
  const totalRevenue = months.reduce((s, m) => s + Number(m.revenue || 0), 0);
  const hrRoi = totalHrCost ? Math.round((totalRevenue - totalHrCost) / totalHrCost * 100) : 0;

  // --- Absenteeism ---
  const totalAbsence = months.reduce((s, m) => s + (m.absence_days || 0), 0);
  const totalWorkDays = months.reduce((s, m) => s + (m.total_working_days || 0), 0);
  const absenteeismRate = totalWorkDays ? (totalAbsence / totalWorkDays * 100) : 0;

  // --- eNPS ---
  const promoters = enps.filter(r => r.score >= 9).length;
  const detractors = enps.filter(r => r.score <= 6).length;
  const enpsScore = enps.length ? Math.round((promoters - detractors) / enps.length * 100) : null;

  // --- Satisfaction Index (среднее eNPS score) ---
  const avgSatisfaction = enps.length
    ? Math.round(enps.reduce((s, r) => s + r.score, 0) / enps.length * 10) / 10
    : null;

  res.json({
    headcount: {
      active: active.length,
      probation: staff.filter(e => e.status === 'probation').length,
      maternity: staff.filter(e => e.status === 'maternity').length,
      fired: staff.filter(e => e.status === 'fired').length,
      total: staff.length,
    },
    turnover: {
      rate: Math.round(turnoverRate * 10) / 10,
      fired_last_12_months: firedLast12.length,
      avg_headcount: Math.round(avgHeadcount),
    },
    recruitment: {
      open_vacancies: vacs.filter(v => v.status === 'open').length,
      cost_per_hire: Math.round(costPerHire),
      avg_time_to_fill_days: avgTimeToFill,
      total_recruitment_cost: Math.round(totalRecruitCost),
    },
    roi: {
      hr_roi_percent: hrRoi,
      total_hr_cost: Math.round(totalHrCost),
      total_revenue: Math.round(totalRevenue),
      revenue_per_employee: revenuePerEmployee,
    },
    absenteeism: {
      rate: Math.round(absenteeismRate * 10) / 10,
      total_absence_days: totalAbsence,
      total_working_days: totalWorkDays,
    },
    satisfaction: {
      enps_score: enpsScore,
      avg_score: avgSatisfaction,
      total_responses: enps.length,
      promoters,
      detractors,
      passives: enps.length - promoters - detractors,
    },
    monthly_trend: months.slice(0, 12).reverse(),
  });
});

// ============================================================
// АУДИТ
// ============================================================

app.get('/api/audit', authenticate, requireRole('hrd'), async (req, res) => {
  const { data, error } = await supabase
    .from('audit_log')
    .select('*, users(name)')
    .eq('company_id', req.user.company_id)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return res.status(500).json({ error: 'Ошибка' });
  res.json(data);
});

async function logAudit(user, action, entityType, entityId, details) {
  await supabase.from('audit_log').insert({
    company_id: user.company_id,
    user_id: user.id,
    action, entity_type: entityType, entity_id: entityId, details,
  });
}

// ============================================================
// HEALTH
// ============================================================

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: '2.0.0', timestamp: new Date().toISOString() });
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(join(__dirname, 'hrdeck-full.html')));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`HRdeck API v2.0 на порту ${PORT}`));
