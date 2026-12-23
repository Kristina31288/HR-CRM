-- ============================================================
-- HRdeck SaaS — схема БД (PostgreSQL / Supabase)
-- Универсальная HR CRM для любой компании
-- ============================================================

create extension if not exists "uuid-ossp";

-- ══════════════════════════════════════════════════════════════
-- ТЕНАНТ
-- ══════════════════════════════════════════════════════════════

create table companies (
  id uuid primary key default uuid_generate_v4(),
  name text not null,
  industry text,                          -- отрасль
  plan text not null default 'trial'      -- trial | starter | professional | enterprise
    check (plan in ('trial','starter','professional','enterprise')),
  onboarding_step smallint default 0,     -- 0=не начат, 1=компания создана, 2=данные загружены, 3=готов
  employee_limit int default 50,          -- лимит по тарифу
  logo_url text,
  timezone text default 'Europe/Moscow',
  created_at timestamptz default now()
);

-- ══════════════════════════════════════════════════════════════
-- ПОЛЬЗОВАТЕЛИ СИСТЕМЫ
-- ══════════════════════════════════════════════════════════════

create table users (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  email text unique not null,
  name text not null,
  role text not null check (role in ('hrd','hr_manager','recruiter','line_manager')),
  auth_user_id uuid unique,
  is_owner boolean default false,         -- создатель компании
  last_login_at timestamptz,
  created_at timestamptz default now()
);
create index idx_users_company on users(company_id);
create index idx_users_auth on users(auth_user_id);

-- ══════════════════════════════════════════════════════════════
-- СПРАВОЧНИКИ (универсальные, у каждой компании свои)
-- ══════════════════════════════════════════════════════════════

create table departments (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  sort_order int default 0,
  created_at timestamptz default now(),
  unique(company_id, name)
);

create table locations (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,                     -- "Восточная 5В/1 (РМ)", "Офис", "Склад №3"
  city text,
  address text,
  sort_order int default 0,
  created_at timestamptz default now(),
  unique(company_id, name)
);

create table legal_entities (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,                     -- "ООО ЧГ", "ИП Слуцкий"
  inn text,
  created_at timestamptz default now(),
  unique(company_id, name)
);

create table positions (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  department_id uuid references departments(id),
  created_at timestamptz default now(),
  unique(company_id, name)
);

-- ══════════════════════════════════════════════════════════════
-- СОТРУДНИКИ
-- ══════════════════════════════════════════════════════════════

create table employees (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  full_name text not null,
  position text,                          -- должность (текст, для гибкости)
  department_id uuid references departments(id),
  department_name text,                   -- денормализовано для быстрого отображения
  location_id uuid references locations(id),
  location_name text,                     -- денормализовано
  legal_entity_id uuid references legal_entities(id),
  legal_entity_name text,                 -- денормализовано
  manager_id uuid references employees(id),
  hire_date date,
  tenure_start date,                      -- стаж считается с этой даты
  salary numeric(12,2),
  salary_unofficial numeric(12,2),        -- неофиц. часть (видна только HRD)
  potential smallint check (potential between 1 and 5),
  performance smallint check (performance between 1 and 5),
  status text not null default 'active'
    check (status in ('active','probation','fired','maternity','suspended')),
  fired_date date,
  fired_reason text,
  phone text,
  email text,
  birth_date date,
  notes text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index idx_employees_company on employees(company_id);
create index idx_employees_department on employees(department_id);
create index idx_employees_location on employees(location_id);
create index idx_employees_manager on employees(manager_id);
create index idx_employees_status on employees(company_id, status);

-- ══════════════════════════════════════════════════════════════
-- ВАКАНСИИ И РЕКРУТИНГ
-- ══════════════════════════════════════════════════════════════

create table vacancies (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  title text not null,
  department_id uuid references departments(id),
  location_id uuid references locations(id),
  headcount int not null default 1,
  priority text default 'medium'
    check (priority in ('critical','high','medium','standard')),
  recruiter_id uuid references users(id),
  salary_from numeric(12,2),
  salary_to numeric(12,2),
  opened_date date not null default current_date,
  closed_date date,
  status text not null default 'open',
  description text,
  -- ROI рекрутинга
  recruitment_cost numeric(12,2) default 0,  -- затраты на закрытие
  source text,                                -- источник (hh, linkedin, реферал...)
  created_at timestamptz default now()
);
create index idx_vacancies_company on vacancies(company_id);
create index idx_vacancies_recruiter on vacancies(recruiter_id);

create table candidates (
  id uuid primary key default uuid_generate_v4(),
  vacancy_id uuid references vacancies(id) on delete cascade,
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  stage text not null default 'screening'
    check (stage in ('screening','test','interview1','interview2','offer','hired','rejected')),
  source text,
  resume_url text,
  meta text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index idx_candidates_vacancy on candidates(vacancy_id);

-- ══════════════════════════════════════════════════════════════
-- EXIT-ИНТЕРВЬЮ
-- ══════════════════════════════════════════════════════════════

create table exit_interviews (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  employee_id uuid references employees(id),
  interview_date date not null,
  main_reason text,
  nps smallint check (nps between 0 and 10),
  return_willingness text,
  answers jsonb,
  file_url text,
  created_at timestamptz default now()
);

-- ══════════════════════════════════════════════════════════════
-- eNPS ОПРОСЫ
-- ══════════════════════════════════════════════════════════════

create table enps_surveys (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  name text not null,
  token text unique not null,
  audience text,
  created_by uuid references users(id),
  is_active boolean default true,
  created_at timestamptz default now()
);

create table enps_responses (
  id uuid primary key default uuid_generate_v4(),
  survey_id uuid references enps_surveys(id) on delete cascade,
  employee_id uuid references employees(id),
  score smallint not null check (score between 0 and 10),
  drivers jsonb,
  positive_comment text,
  improvement_comment text,
  submitted_at timestamptz default now()
);
create index idx_enps_responses_survey on enps_responses(survey_id);

-- ══════════════════════════════════════════════════════════════
-- ИПР (планы развития)
-- ══════════════════════════════════════════════════════════════

create table development_plans (
  id uuid primary key default uuid_generate_v4(),
  employee_id uuid references employees(id) on delete cascade,
  company_id uuid references companies(id) on delete cascade,
  period text,
  goal text,
  status text default 'active' check (status in ('active','completed','cancelled')),
  created_at timestamptz default now()
);

create table development_plan_steps (
  id uuid primary key default uuid_generate_v4(),
  plan_id uuid references development_plans(id) on delete cascade,
  text text not null,
  status text not null default 'not_started'
    check (status in ('not_started','in_progress','done')),
  sort_order int default 0
);

-- ══════════════════════════════════════════════════════════════
-- ПОМЕСЯЧНЫЕ СНИМКИ + ROI-МЕТРИКИ
-- ══════════════════════════════════════════════════════════════

create table monthly_snapshots (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  month date not null,                           -- 2026-06-01
  headcount_active int not null default 0,
  headcount_plan int default 0,
  hired_this_month int default 0,
  fired_this_month int default 0,
  fot_sum numeric(14,2) default 0,               -- ФОТ
  revenue numeric(14,2) default 0,               -- выручка
  -- ROI-метрики
  hr_department_cost numeric(14,2) default 0,    -- затраты на HR-отдел
  recruitment_total_cost numeric(14,2) default 0,-- совокупные затраты на рекрутинг
  training_cost numeric(14,2) default 0,         -- затраты на обучение
  absence_days int default 0,                    -- дни отсутствия
  total_working_days int default 0,              -- всего рабочих дней
  unique(company_id, month)
);

-- ══════════════════════════════════════════════════════════════
-- АУДИТ
-- ══════════════════════════════════════════════════════════════

create table audit_log (
  id uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete cascade,
  user_id uuid references users(id),
  action text not null,
  entity_type text,
  entity_id uuid,
  details jsonb,
  ip_address text,
  created_at timestamptz default now()
);
create index idx_audit_company on audit_log(company_id);

-- ══════════════════════════════════════════════════════════════
-- ROW LEVEL SECURITY
-- ══════════════════════════════════════════════════════════════

alter table employees enable row level security;
alter table vacancies enable row level security;
alter table candidates enable row level security;
alter table exit_interviews enable row level security;
alter table enps_responses enable row level security;
alter table departments enable row level security;
alter table locations enable row level security;
alter table legal_entities enable row level security;
alter table positions enable row level security;
alter table development_plans enable row level security;
alter table monthly_snapshots enable row level security;
alter table audit_log enable row level security;

-- Общий паттерн: пользователь видит данные только своей компании
create policy company_isolation_employees on employees
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_vacancies on vacancies
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_candidates on candidates
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_exit on exit_interviews
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_departments on departments
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_locations on locations
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_legal_entities on legal_entities
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_positions on positions
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_plans on development_plans
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_snapshots on monthly_snapshots
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

create policy company_isolation_audit on audit_log
  for all using (
    company_id in (select company_id from users where auth_user_id = auth.uid())
  );

-- eNPS ответы — через связь с survey
create policy company_isolation_enps on enps_responses
  for all using (
    survey_id in (
      select id from enps_surveys
      where company_id in (select company_id from users where auth_user_id = auth.uid())
    )
  );
