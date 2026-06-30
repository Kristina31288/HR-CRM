// ============================================================
// HRdeck API — единый слой данных для CRM, Recruiter и Manager Portal
// ============================================================
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { nanoid } from 'nanoid';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY // серверный ключ — обходит RLS для административных операций
);

// ------------------------------------------------------------
// Middleware: определяем пользователя и его роль из токена Supabase Auth
// ------------------------------------------------------------
async function authenticate(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Нет токена авторизации' });

  // service_role клиент не валидирует пользовательский JWT через простой getUser(token) —
  // нужно явно передать токен в заголовках запроса для корректной проверки подписи
  const { data: authUser, error } = await supabase.auth.getUser(token);
  if (error || !authUser?.user) {
    console.error('Auth error:', error?.message || 'no user found for token');
    return res.status(401).json({ error: 'Невалидный токен: ' + (error?.message || 'пользователь не найден') });
  }

  const { data: user, error: userErr } = await supabase
    .from('users')
    .select('*')
    .eq('auth_user_id', authUser.user.id)
    .single();

  if (userErr || !user) {
    console.error('User lookup error:', userErr?.message);
    return res.status(403).json({ error: 'Пользователь не найден в системе (auth_user_id не связан)' });
  }
  req.user = user;
  next();
}

// Ограничение по роли — например, только HRD может видеть ФОТ
function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Недостаточно прав' });
    }
    next();
  };
}

// ============================================================
// СОТРУДНИКИ
// ============================================================
app.get('/api/employees', authenticate, async (req, res) => {
  let query = supabase.from('employees').select('*').eq('company_id', req.user.company_id);

  // Линейный руководитель видит только свою команду
  if (req.user.role === 'line_manager') {
    query = query.eq('manager_id', req.user.id);
  }
  // Рекрутер вообще не должен видеть полный список сотрудников
  if (req.user.role === 'recruiter') {
    return res.status(403).json({ error: 'Недостаточно прав' });
  }

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/employees', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('employees')
    .insert({ ...req.body, company_id: req.user.company_id })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });

  await logAudit(req.user, 'employee.created', 'employee', data.id, { name: data.name });
  res.json(data);
});

app.patch('/api/employees/:id', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('employees')
    .update({ ...req.body, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Увольнение — отдельный эндпоинт, потому что запускает побочные эффекты (уведомление об exit-интервью)
app.post('/api/employees/:id/fire', authenticate, requireRole('hrd', 'hr_manager', 'line_manager'), async (req, res) => {
  const { reason } = req.body;
  const { data, error } = await supabase
    .from('employees')
    .update({ status: 'fired', fired_date: new Date().toISOString().split('T')[0], fired_reason: reason })
    .eq('id', req.params.id)
    .eq('company_id', req.user.company_id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });

  await logAudit(req.user, 'employee.fired', 'employee', data.id, { reason });
  res.json(data);
});

// ============================================================
// ВАКАНСИИ И ВОРОНКА (используется и CRM, и standalone Recruiter)
// ============================================================
app.get('/api/vacancies', authenticate, async (req, res) => {
  let query = supabase.from('vacancies').select('*, candidates(*)').eq('company_id', req.user.company_id);
  if (req.user.role === 'recruiter') {
    query = query.eq('recruiter_id', req.user.id); // рекрутер видит только свои вакансии
  }
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/vacancies', authenticate, requireRole('hrd', 'hr_manager', 'recruiter'), async (req, res) => {
  const { data, error } = await supabase
    .from('vacancies')
    .insert({ ...req.body, company_id: req.user.company_id, recruiter_id: req.body.recruiter_id || req.user.id })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.patch('/api/vacancies/:id', authenticate, async (req, res) => {
  const { data, error } = await supabase
    .from('vacancies')
    .update(req.body)
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Кандидаты — перетаскивание карточки в канбане
app.patch('/api/candidates/:id/stage', authenticate, async (req, res) => {
  const { stage } = req.body;
  const { data, error } = await supabase
    .from('candidates')
    .update({ stage, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/candidates', authenticate, async (req, res) => {
  const { data, error } = await supabase.from('candidates').insert(req.body).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ============================================================
// EXIT-ИНТЕРВЬЮ
// ============================================================
app.post('/api/exit-interviews', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('exit_interviews')
    .insert({ ...req.body, company_id: req.user.company_id })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.get('/api/exit-interviews', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('exit_interviews')
    .select('*, employees(name, role)')
    .eq('company_id', req.user.company_id);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ============================================================
// eNPS — создание ссылки-опроса + публичная отправка ответа (без авторизации)
// ============================================================
app.post('/api/enps/surveys', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const token = nanoid(8);
  const { data, error } = await supabase
    .from('enps_surveys')
    .insert({ ...req.body, company_id: req.user.company_id, token, created_by: req.user.id })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ...data, public_url: `https://hrdeck.app/s/${token}` });
});

// Публичный эндпоинт — сотрудник заполняет форму без логина по ссылке
app.get('/api/public/survey/:token', async (req, res) => {
  const { data, error } = await supabase
    .from('enps_surveys')
    .select('id, name, company_id')
    .eq('token', req.params.token)
    .single();
  if (error || !data) return res.status(404).json({ error: 'Опрос не найден' });
  res.json(data);
});

app.post('/api/public/survey/:token/respond', async (req, res) => {
  const { data: survey } = await supabase
    .from('enps_surveys')
    .select('id')
    .eq('token', req.params.token)
    .single();
  if (!survey) return res.status(404).json({ error: 'Опрос не найден' });

  const { score, drivers, positive_comment, improvement_comment } = req.body;
  const { error } = await supabase.from('enps_responses').insert({
    survey_id: survey.id,
    score, drivers, positive_comment, improvement_comment,
    // employee_id умышленно не передаётся с клиента — анонимность обеспечивается на уровне API
  });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

app.get('/api/enps/responses', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('enps_responses')
    .select('*, enps_surveys!inner(company_id)')
    .eq('enps_surveys.company_id', req.user.company_id);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ============================================================
// ИПР
// ============================================================
app.post('/api/development-plans', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { steps, ...planData } = req.body;
  const { data: plan, error } = await supabase.from('development_plans').insert(planData).select().single();
  if (error) return res.status(500).json({ error: error.message });

  if (steps?.length) {
    await supabase.from('development_plan_steps').insert(
      steps.map((s, i) => ({ plan_id: plan.id, text: s.text, status: s.status, sort_order: i }))
    );
  }
  res.json(plan);
});

// ============================================================
// ПОМЕСЯЧНЫЕ МЕТРИКИ — ключевой эндпоинт для корректного расчёта текучести
// ============================================================
app.get('/api/metrics/monthly', authenticate, async (req, res) => {
  const { data, error } = await supabase
    .from('monthly_snapshots')
    .select('*')
    .eq('company_id', req.user.company_id)
    .order('month', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/metrics/monthly', authenticate, requireRole('hrd', 'hr_manager'), async (req, res) => {
  const { data, error } = await supabase
    .from('monthly_snapshots')
    .upsert({ ...req.body, company_id: req.user.company_id }, { onConflict: 'company_id,month' })
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ============================================================
// АУДИТ
// ============================================================
async function logAudit(user, action, entityType, entityId, details) {
  await supabase.from('audit_log').insert({
    company_id: user.company_id,
    user_id: user.id,
    action, entity_type: entityType, entity_id: entityId, details,
  });
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`HRdeck API запущен на порту ${PORT}`));
